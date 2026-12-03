begin;

alter table public.app_notifications drop constraint app_notifications_kind_check;
alter table public.app_notifications add constraint app_notifications_kind_check
  check (kind in ('selection_published','selection_changed','carpool_removed','carpool_updated','caci_updated','session_announced'));

create unique index audit_session_announcement_once on public.audit_events(session_id)
  where event_type='session_announced' and session_id is not null;

create function public.get_session_announcement_status(p_session_id uuid)
returns table(can_announce boolean, recipient_count integer)
language plpgsql stable security definer set search_path='' as $$
begin
  if not public.is_admin() then
    raise exception using errcode='42501',message='Droits administrateur requis.';
  end if;

  return query
    select a.id is null, (a.payload->>'recipient_count')::integer
    from public.sessions s
    left join public.audit_events a on a.session_id=s.id and a.event_type='session_announced'
    where s.id=p_session_id
      and exists (select 1 from public.app_notification_settings where singleton and enabled)
      and (a.id is not null or (s.status='open' and not public.session_has_ended(s.date,s.end_time)));
end;
$$;

create function public.announce_session(p_session_id uuid)
returns integer
language plpgsql security definer set search_path='' as $$
declare
  target public.sessions%rowtype;
  actor uuid;
  recipient uuid;
  recipient_count integer;
  notification_message text;
begin
  if not public.is_admin() then
    raise exception using errcode='42501',message='Droits administrateur requis.';
  end if;

  -- The session lock serializes announcements with each other, updates and deletion.
  select * into target from public.sessions where id=p_session_id for update;
  if not found then
    raise exception using errcode='22023',message='Séance introuvable.';
  end if;
  if not public.is_admin() then
    raise exception using errcode='42501',message='Droits administrateur requis.';
  end if;
  actor := public.current_member_id();

  select (payload->>'recipient_count')::integer into recipient_count
  from public.audit_events where session_id=p_session_id and event_type='session_announced';
  if found then
    return recipient_count;
  end if;

  if target.status<>'open' or public.session_has_ended(target.date,target.end_time) then
    raise exception using errcode='22023',message='Cette séance ne peut plus être annoncée.';
  end if;
  -- Keep activation unchanged through fan-out and its audit.
  perform 1 from public.app_notification_settings where singleton and enabled for share;
  if not found then
    raise exception using errcode='55000',message='Les notifications iFosse sont désactivées.';
  end if;

  notification_message := target.title || ' — le '
    || to_char(target.date+target.start_time,'DD/MM/YYYY "à" HH24:MI') || '.';
  for recipient in select id from public.members loop
    perform public.enqueue_app_notification(recipient,'session_announced',p_session_id,p_session_id,
      'Nouvelle séance de fosse',notification_message);
  end loop;

  select count(*)::integer into recipient_count from public.app_notifications
    where session_id=p_session_id and kind='session_announced' and source_id=p_session_id;
  insert into public.audit_events(actor_member_id,session_id,event_type,payload)
    values(actor,p_session_id,'session_announced',jsonb_build_object('recipient_count',recipient_count));
  return recipient_count;
end;
$$;

revoke all on function public.get_session_announcement_status(uuid),public.announce_session(uuid)
  from public,anon,authenticated,service_role;
grant execute on function public.get_session_announcement_status(uuid),public.announce_session(uuid)
  to authenticated;

-- Older clients validate the list of supported kinds. Keep their pages and
-- unread counts consistent until they load a client that supports announcements.
drop function public.get_my_notifications(timestamptz,uuid);
create function public.get_my_notifications(
  p_before_time timestamptz default null,p_before_id uuid default null,
  p_include_session_announcements boolean default false
) returns jsonb language plpgsql stable security definer set search_path='' as $$
declare actor uuid := public.current_member_id(); result jsonb; active boolean;
begin
  if actor is null then raise exception using errcode='42501',message='Adhérent actif requis.'; end if;
  if (p_before_time is null)<>(p_before_id is null) then raise exception using errcode='22023',message='Curseur incomplet.'; end if;
  select enabled into active from public.app_notification_settings where singleton;
  if not coalesce(active,false) then return jsonb_build_object('enabled',false,'unread_count',0,'items','[]'::jsonb,'has_more',false); end if;
  with page as (select * from public.app_notifications where member_id=actor
      and (p_include_session_announcements is true or kind<>'session_announced')
      and (p_before_time is null or (created_at,id)<(p_before_time,p_before_id)) order by created_at desc,id desc limit 21),
    visible as (select * from page order by created_at desc,id desc limit 20)
  select jsonb_build_object('enabled',true,'unread_count',(select count(*) from public.app_notifications where member_id=actor and read_at is null
      and (p_include_session_announcements is true or kind<>'session_announced')),
    'items',coalesce((select jsonb_agg(jsonb_build_object('id',id,'kind',kind,'session_id',session_id,'title',title,'message',message,'created_at',created_at,'read_at',read_at) order by created_at desc,id desc) from visible),'[]'::jsonb),
    'has_more',(select count(*)>20 from page)) into result;
  return result;
end;
$$;
revoke all on function public.get_my_notifications(timestamptz,uuid,boolean) from public,anon,authenticated,service_role;
grant execute on function public.get_my_notifications(timestamptz,uuid,boolean) to authenticated;

commit;
