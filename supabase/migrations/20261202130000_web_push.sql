begin;

create function public.valid_web_push_endpoint(p_endpoint text) returns boolean
language sql immutable set search_path='' as $$
  select coalesce(
    char_length(split_part(p_endpoint,'/',3))<=253
    and char_length(split_part(reverse(p_endpoint),'/',1)) between 1 and 2048
    and p_endpoint ~ '^https://(fcm[.]googleapis[.]com/(fcm/send|wp)/|updates[.]push[.]services[.]mozilla[.]com/wpush/v[12]/|([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?[.])+push[.]apple[.]com/)[A-Za-z0-9._~+%:=_-]+$'
    and split_part(reverse(p_endpoint),'/',1) !~* '^([.]|e2%){1,2}$',
    false
  )
$$;

create table public.app_web_push_settings (
  singleton boolean primary key default true check(singleton),
  enabled boolean not null default false,
  public_key text check(public_key ~ '^B[A-Za-z0-9_-]{86}$'),
  app_origin text check(app_origin ~ '^https://[a-z0-9.-]+$' or app_origin ~ '^http://(localhost|127[.]0[.]0[.]1):[0-9]{1,5}$'),
  check(not enabled or (public_key is not null and app_origin is not null))
);
insert into public.app_web_push_settings(singleton) values(true);

create table public.web_push_subscriptions (
  id uuid primary key default gen_random_uuid(),
  member_id uuid not null references public.members(id) on delete cascade,
  auth_user_id uuid not null references auth.users(id) on delete cascade,
  endpoint text not null unique check(public.valid_web_push_endpoint(endpoint)),
  p256dh text not null check(p256dh ~ '^B[A-Za-z0-9_-]{86}$'),
  auth_secret text not null check(auth_secret ~ '^[A-Za-z0-9_-]{22}$'),
  public_key text not null,
  app_origin text not null,
  created_at timestamptz not null default clock_timestamp()
);
create index web_push_subscriptions_member on public.web_push_subscriptions(member_id);

create table public.web_push_deliveries (
  id uuid primary key default gen_random_uuid(),
  notice_id uuid not null references public.app_notifications(id) on delete cascade,
  subscription_id uuid not null references public.web_push_subscriptions(id) on delete cascade,
  status text not null default 'pending' check(status in ('pending','processing','sent','failed','uncertain','skipped')),
  attempt_count integer not null default 0 check(attempt_count between 0 and 5),
  created_at timestamptz not null default clock_timestamp(),
  available_at timestamptz not null default clock_timestamp(),
  lease_token uuid,
  lease_until timestamptz,
  check((status='processing' and lease_token is not null and lease_until is not null)
     or (status<>'processing' and lease_token is null and lease_until is null)),
  unique(notice_id,subscription_id)
);
create index web_push_deliveries_subscription on public.web_push_deliveries(subscription_id);
create index web_push_deliveries_ready on public.web_push_deliveries(available_at,id) where status='pending';

alter table public.app_web_push_settings enable row level security;
alter table public.web_push_subscriptions enable row level security;
alter table public.web_push_deliveries enable row level security;
revoke all on public.app_web_push_settings,public.web_push_subscriptions,public.web_push_deliveries
  from public,anon,authenticated,service_role;

create function public.get_web_push_config(p_endpoint text default null)
returns table(enabled boolean,public_key text,subscribed boolean,app_origin text)
language plpgsql stable security definer set search_path='' as $$
declare actor uuid:=public.current_member_id();
begin
  if actor is null then raise exception using errcode='42501',message='Adhérent actif requis.'; end if;
  return query
    select p.enabled and coalesce(a.enabled,false),p.public_key,
      exists(select 1 from public.web_push_subscriptions s where s.member_id=actor
        and s.auth_user_id=auth.uid() and s.endpoint=p_endpoint
        and s.public_key=p.public_key and s.app_origin=p.app_origin),
      p.app_origin
    from public.app_web_push_settings p left join public.app_notification_settings a on a.singleton
    where p.singleton;
end;
$$;

create function public.save_web_push_subscription(
  p_endpoint text,p_p256dh text,p_auth text,p_public_key text,p_expected_member_id uuid
) returns void language plpgsql security definer set search_path='' as $$
declare linked_user uuid:=auth.uid(); config public.app_web_push_settings; existing public.web_push_subscriptions;
begin
  -- The member lock serializes the per-account limit and suspension or relinking.
  perform 1 from public.members m join auth.users u on u.id=m.auth_user_id
    where m.id=p_expected_member_id and m.auth_user_id=linked_user and m.disabled_at is null
      and u.deleted_at is null and (u.banned_until is null or u.banned_until<=now())
    for update of m;
  if not found then raise exception using errcode='42501',message='Adhérent actif requis.'; end if;

  select * into config from public.app_web_push_settings where singleton and enabled for share;
  if not found or p_public_key is distinct from config.public_key
      or not exists(select 1 from public.app_notification_settings where singleton and enabled) then
    raise exception using errcode='55000',message='Les notifications push sont désactivées ou la configuration a changé.';
  end if;
  if (nullif(current_setting('request.headers',true),'')::jsonb->>'origin') is distinct from config.app_origin then
    raise exception using errcode='42501',message='Origine de connexion inattendue.';
  end if;
  if not public.valid_web_push_endpoint(p_endpoint) or p_p256dh is null or p_p256dh !~ '^B[A-Za-z0-9_-]{86}$'
      or p_auth is null or p_auth !~ '^[A-Za-z0-9_-]{22}$' then
    raise exception using errcode='22023',message='Abonnement de notifications invalide.';
  end if;

  select * into existing from public.web_push_subscriptions where endpoint=p_endpoint for update;
  if found then
    if existing.member_id<>p_expected_member_id or existing.auth_user_id<>linked_user then
      raise exception using errcode='23505',message='Abonnement déjà utilisé.';
    end if;
    if existing.p256dh=p_p256dh and existing.auth_secret=p_auth and existing.public_key=p_public_key
        and existing.app_origin=config.app_origin then return; end if;
    delete from public.web_push_subscriptions where id=existing.id;
  end if;

  delete from public.web_push_subscriptions
    where member_id=p_expected_member_id and (public_key<>p_public_key or app_origin<>config.app_origin);
  if (select count(*) from public.web_push_subscriptions s where s.member_id=p_expected_member_id)>=10 then
    raise exception using errcode='22023',message='Dix appareils sont déjà inscrits à vos notifications.';
  end if;
  insert into public.web_push_subscriptions(member_id,auth_user_id,endpoint,p256dh,auth_secret,public_key,app_origin)
    values(p_expected_member_id,linked_user,p_endpoint,p_p256dh,p_auth,p_public_key,config.app_origin);
exception when unique_violation then
  raise exception using errcode='23505',message='Abonnement déjà utilisé.';
end;
$$;

create function public.remove_web_push_subscription(p_endpoint text) returns void
language plpgsql security definer set search_path='' as $$
declare linked_user uuid:=auth.uid(); actor uuid;
begin
  select m.id into actor from public.members m
    where m.auth_user_id=linked_user and m.disabled_at is null for update;
  if not found then raise exception using errcode='42501',message='Adhérent actif requis.'; end if;
  delete from public.web_push_subscriptions
    where member_id=actor and auth_user_id=linked_user and endpoint=p_endpoint;
end;
$$;

create function public.revoke_member_web_push() returns trigger
language plpgsql security definer set search_path='' as $$
begin
  if new.auth_user_id is distinct from old.auth_user_id or new.disabled_at is not null then
    delete from public.web_push_subscriptions where member_id=new.id;
  end if;
  return new;
end;
$$;
create trigger member_web_push_revoked after update of auth_user_id,disabled_at on public.members
  for each row execute function public.revoke_member_web_push();

create function public.queue_session_web_push() returns trigger
language plpgsql security definer set search_path='' as $$
begin
  insert into public.web_push_deliveries(notice_id,subscription_id)
    select new.id,s.id from public.web_push_subscriptions s
    join public.app_web_push_settings p on p.singleton and p.enabled
      and s.public_key=p.public_key and s.app_origin=p.app_origin
    where s.member_id=new.member_id
    on conflict(notice_id,subscription_id) do nothing;
  return new;
exception when others then
  -- A queue failure may drop this push. The recipient still gets the inbox entry.
  raise warning 'Web push enqueue failed (SQLSTATE %)',sqlstate;
  return new;
end;
$$;
create trigger session_web_push_queued after insert on public.app_notifications
  for each row when(new.kind='session_announced') execute function public.queue_session_web_push();

create function public.web_push_delivery_expires_at(p_notice_id uuid,p_subscription_id uuid) returns timestamptz
language sql stable security definer set search_path='' as $$
  select least(n.created_at+interval '1 hour',(s.date+s.end_time) at time zone 'Europe/Paris')
  from public.app_notifications n join public.sessions s on s.id=n.session_id
  join public.web_push_subscriptions d on d.id=p_subscription_id and d.member_id=n.member_id
  join public.members m on m.id=d.member_id and m.auth_user_id=d.auth_user_id and m.disabled_at is null
  join auth.users u on u.id=m.auth_user_id and u.deleted_at is null and (u.banned_until is null or u.banned_until<=now())
  join public.app_web_push_settings p on p.singleton and p.enabled
    and p.public_key=d.public_key and p.app_origin=d.app_origin
  join public.app_notification_settings a on a.singleton and a.enabled
  where n.id=p_notice_id and n.kind='session_announced' and s.status='open'
$$;

create function public.claim_web_push_deliveries(
  p_vapid_public_key text,p_app_origin text,p_limit integer default 10
) returns table(id uuid,lease_token uuid,endpoint text,p256dh text,auth text,session_id uuid,notice_id uuid,expires_at timestamptz)
language plpgsql security definer set search_path='' as $$
declare config public.app_web_push_settings;
begin
  select * into config from public.app_web_push_settings where singleton and enabled for share;
  if not found or not exists(select 1 from public.app_notification_settings where singleton and enabled) then return; end if;
  if config.public_key is distinct from p_vapid_public_key or config.app_origin is distinct from p_app_origin then
    raise exception using errcode='55000',message='Configuration Web Push incohérente.';
  end if;

  update public.web_push_deliveries d set status='uncertain',lease_token=null,lease_until=null
    where d.status='processing' and d.lease_until<=now();
  delete from public.web_push_deliveries d where d.created_at<now()-interval '30 days';
  update public.web_push_deliveries d set status='skipped' where d.status='pending'
    and coalesce(public.web_push_delivery_expires_at(d.notice_id,d.subscription_id)<=now(),true);

  return query
    with ready as (
      select d.id from public.web_push_deliveries d
      where d.status='pending' and d.available_at<=now()
        and public.web_push_delivery_expires_at(d.notice_id,d.subscription_id)>now()
      order by d.available_at,d.id limit greatest(0,least(coalesce(p_limit,10),10))
      for update skip locked
    ), claimed as (
      update public.web_push_deliveries d
      set status='processing',attempt_count=d.attempt_count+1,lease_token=gen_random_uuid(),
        lease_until=now()+interval '2 minutes'
      from ready where d.id=ready.id
      returning d.id,d.lease_token,d.notice_id,d.subscription_id
    )
    select c.id,c.lease_token,s.endpoint,s.p256dh,s.auth_secret,n.session_id,c.notice_id,
      public.web_push_delivery_expires_at(c.notice_id,c.subscription_id)
    from claimed c join public.web_push_subscriptions s on s.id=c.subscription_id
    join public.app_notifications n on n.id=c.notice_id;
end;
$$;

create function public.check_web_push_delivery(p_id uuid,p_lease_token uuid) returns boolean
language sql stable security definer set search_path='' as $$
  select exists(
    select 1 from public.web_push_deliveries d where d.id=p_id and d.lease_token=p_lease_token
      and d.status='processing' and d.lease_until>now()
      and public.web_push_delivery_expires_at(d.notice_id,d.subscription_id)>now()
  )
$$;

create function public.complete_web_push_delivery(p_id uuid,p_lease_token uuid,p_outcome text) returns boolean
language plpgsql security definer set search_path='' as $$
declare subscription uuid;
begin
  if p_outcome is null or p_outcome not in ('sent','retry','gone','failed','uncertain') then
    raise exception using errcode='22023',message='Résultat Web Push invalide.';
  end if;
  if p_outcome='gone' then
    -- Lock the parent first, as opt-out does before cascading to deliveries.
    select id into subscription from public.web_push_subscriptions
      where id=(select d.subscription_id from public.web_push_deliveries d
        where d.id=p_id and d.lease_token=p_lease_token and d.status='processing' and d.lease_until>now())
      for update;
    if not found then return false; end if;
  end if;
  update public.web_push_deliveries d set
    status=case when p_outcome='retry' and d.attempt_count<5 then 'pending'
      when p_outcome in ('gone','retry') then 'failed' else p_outcome end,
    available_at=case when p_outcome='retry' and d.attempt_count<5
      then now()+make_interval(mins=>(1<<(d.attempt_count-1))) else d.available_at end,
    lease_token=null,lease_until=null
    where d.id=p_id and d.lease_token=p_lease_token and d.status='processing' and d.lease_until>now();
  if not found then return false; end if;
  if p_outcome='gone' then delete from public.web_push_subscriptions where id=subscription; end if;
  return true;
end;
$$;

revoke all on function public.valid_web_push_endpoint(text),public.get_web_push_config(text),
  public.save_web_push_subscription(text,text,text,text,uuid),public.remove_web_push_subscription(text),
  public.revoke_member_web_push(),public.queue_session_web_push(),public.web_push_delivery_expires_at(uuid,uuid),
  public.claim_web_push_deliveries(text,text,integer),public.check_web_push_delivery(uuid,uuid),
  public.complete_web_push_delivery(uuid,uuid,text) from public,anon,authenticated,service_role;
grant execute on function public.get_web_push_config(text),public.save_web_push_subscription(text,text,text,text,uuid),
  public.remove_web_push_subscription(text) to authenticated;
grant execute on function public.claim_web_push_deliveries(text,text,integer),public.check_web_push_delivery(uuid,uuid),
  public.complete_web_push_delivery(uuid,uuid,text) to service_role;

commit;
