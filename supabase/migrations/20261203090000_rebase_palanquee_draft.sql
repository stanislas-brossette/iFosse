begin;
-- Both callers have checked the administrator, session status and row lock.
-- Prune against the effective selection even if its publication ID is unchanged
-- (a withdrawal takes effect before another selection is published).
create function public.rebase_palanquee_draft(p_session_id uuid) returns void
language plpgsql security definer set search_path='' as $$
begin
  delete from public.palanquee_draft d where d.session_id=p_session_id
    and not exists(select 1 from public.current_selected_ids(p_session_id) e where e.member_id=d.member_id);
  update public.palanquee_drafts d set selection_publication_id=latest.id
    from (select id from public.selection_publications where session_id=p_session_id order by version desc limit 1) latest
    where d.session_id=p_session_id and d.selection_publication_id<>latest.id;
end;
$$;
revoke all on function public.rebase_palanquee_draft(uuid) from public,anon,authenticated,service_role;

create or replace function public.set_draft_palanquee(p_session_id uuid,p_member_id uuid,p_group_number integer default null,p_is_leader boolean default false) returns void language plpgsql security definer set search_path='' as $$
declare v_status public.session_status;
begin
  if not public.is_admin() then raise exception using errcode='42501',message='Droits administrateur requis.'; end if;
  select status into v_status from public.sessions where id=p_session_id for update;
  if not found then raise exception using errcode='22023',message='Séance introuvable.'; end if;
  if v_status='closed' then raise exception using errcode='22023',message='Rouvrez le bilan avant de modifier les palanquées.'; end if;
  perform public.ensure_palanquee_draft(p_session_id);
  perform public.rebase_palanquee_draft(p_session_id);
  if p_group_number is null then delete from public.palanquee_draft where session_id=p_session_id and member_id=p_member_id; return; end if;
  insert into public.palanquee_draft(session_id,member_id,group_number,is_leader,updated_by) values(p_session_id,p_member_id,p_group_number,p_is_leader,public.current_member_id())
  on conflict(session_id,member_id) do update set group_number=excluded.group_number,is_leader=excluded.is_leader,updated_by=excluded.updated_by,updated_at=now();
end;
$$;

create or replace function public.publish_palanquees(p_session_id uuid) returns uuid language plpgsql security definer set search_path='' as $$
declare v_status public.session_status; v_source uuid; v_id uuid; v_version integer;
begin
  if not public.is_admin() then raise exception using errcode='42501',message='Droits administrateur requis.'; end if;
  select status into v_status from public.sessions where id=p_session_id for update;
  if not found then raise exception using errcode='22023',message='Séance introuvable.'; end if;
  if v_status='closed' then raise exception using errcode='22023',message='Rouvrez le bilan avant de modifier les palanquées.'; end if;
  perform public.ensure_palanquee_draft(p_session_id);
  perform public.rebase_palanquee_draft(p_session_id);
  select selection_publication_id into v_source from public.palanquee_drafts where session_id=p_session_id;
  select coalesce(max(version),0)+1 into v_version from public.palanquee_publications where session_id=p_session_id;
  insert into public.palanquee_publications(session_id,version,published_by,selection_publication_id) values(p_session_id,v_version,public.current_member_id(),v_source) returning id into v_id;
  insert into public.palanquee_publication_members(publication_id,member_id,group_number,is_leader) select v_id,member_id,group_number,is_leader from public.palanquee_draft where session_id=p_session_id;
  insert into public.audit_events(actor_member_id,session_id,event_type,payload) values(public.current_member_id(),p_session_id,'palanquees_published',jsonb_build_object('version',v_version,'selection_publication_id',v_source));
  delete from public.palanquee_drafts where session_id=p_session_id;
  return v_id;
end;
$$;
commit;
