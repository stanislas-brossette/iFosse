begin;

create function public.lock_open_transport_session(p_session_id uuid) returns void
language plpgsql security definer set search_path='' as $$
declare v_status public.session_status;
begin
  select status into v_status from public.sessions where id=p_session_id for update;
  if not found or v_status='closed' then
    raise exception using errcode='22023',message='Séance ouverte requise.';
  end if;
end;
$$;

create or replace function public.lock_transport_session(p_session_id uuid) returns uuid
language plpgsql security definer set search_path='' as $$
declare v_actor uuid:=public.current_member_id();
begin
  if v_actor is null then raise exception using errcode='42501',message='Adhérent actif requis.'; end if;
  perform public.lock_open_transport_session(p_session_id);
  if not public.transport_eligible(p_session_id,v_actor) then
    raise exception using errcode='22023',message='Répondez Oui et vérifiez votre sélection avant d’organiser votre trajet.';
  end if;
  return v_actor;
end;
$$;

-- The existing passenger trigger enforces eligibility, session and capacity for both callers.
create function public.save_car_passenger_seat(p_session_id uuid,p_member_id uuid,p_car_offer_id uuid) returns void
language plpgsql security definer set search_path='' as $$
begin
  insert into public.car_passengers(session_id,member_id,car_offer_id)
    values(p_session_id,p_member_id,p_car_offer_id)
    on conflict(session_id,member_id) do update set car_offer_id=excluded.car_offer_id,
      joined_at=case when public.car_passengers.car_offer_id=excluded.car_offer_id then public.car_passengers.joined_at else now() end;
  update public.session_participations set transport_mode='needs'
    where session_id=p_session_id and member_id=p_member_id;
end;
$$;

create or replace function public.join_car(p_session_id uuid,p_car_offer_id uuid) returns void
language plpgsql security definer set search_path='' as $$
begin
  perform public.save_car_passenger_seat(p_session_id,public.lock_transport_session(p_session_id),p_car_offer_id);
end;
$$;

create function public.assign_car_passenger(
  p_session_id uuid,p_member_id uuid,p_car_offer_id uuid,
  p_expected_mode public.transport_state,p_expected_car_offer_id uuid default null
) returns void language plpgsql security definer set search_path='' as $$
declare v_previous_mode public.transport_state; v_previous_car uuid;
begin
  if not public.is_admin() then raise exception using errcode='42501',message='Droits administrateur requis.'; end if;
  perform public.lock_open_transport_session(p_session_id);
  if not public.is_admin() then raise exception using errcode='42501',message='Droits administrateur requis.'; end if;

  select mode,car_offer_id into v_previous_mode,v_previous_car
    from public.get_session_transport(p_session_id) where member_id=p_member_id;
  if v_previous_mode='passenger' and v_previous_car=p_car_offer_id then return; end if;
  if v_previous_mode is distinct from p_expected_mode or v_previous_car is distinct from p_expected_car_offer_id then
    raise sqlstate 'PGRST' using
      message=jsonb_build_object('code','40001','message','CAR_PASSENGER_ASSIGNMENT_STALE','details',null,'hint',null)::text,
      detail='{"status":409,"headers":{}}';
  end if;

  perform public.save_car_passenger_seat(p_session_id,p_member_id,p_car_offer_id);
  insert into public.audit_events(actor_member_id,session_id,target_member_id,event_type,payload)
    values(public.current_member_id(),p_session_id,p_member_id,'admin_car_passenger_assigned',
      jsonb_build_object('previous_mode',v_previous_mode,'previous_car_offer_id',v_previous_car,'car_offer_id',p_car_offer_id));
end;
$$;

revoke all on function public.lock_open_transport_session(uuid),public.save_car_passenger_seat(uuid,uuid,uuid),
  public.assign_car_passenger(uuid,uuid,uuid,public.transport_state,uuid) from public,anon,authenticated,service_role;
grant execute on function public.assign_car_passenger(uuid,uuid,uuid,public.transport_state,uuid) to authenticated;

commit;
