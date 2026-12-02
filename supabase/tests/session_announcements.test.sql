begin;
create extension if not exists pgtap with schema extensions;
set local search_path=public,extensions;
select no_plan();

insert into auth.users(id,email,email_confirmed_at) values
('a8200000-0000-4000-8000-000000000001','announcement.admin@example.test',now()),
('a8200000-0000-4000-8000-000000000002','announcement.member@example.test',now()),
('a8200000-0000-4000-8000-000000000003','announcement.disabled@example.test',now()),
('a8200000-0000-4000-8000-000000000004','announcement.banned@example.test',now());
select public.provision_member(id,'Fictif','Annonce') from auth.users where email like 'announcement.%';
update public.members set role='admin' where email='announcement.admin@example.test';
update public.members set disabled_at=now() where email='announcement.disabled@example.test';
update auth.users set banned_until=now()+interval '1 day' where email='announcement.banned@example.test';
insert into public.members(first_name,last_name,email) values ('Fictif','Annonce','announcement.unlinked@example.test');
create temp table announcement_fixture(label text primary key, session_id uuid);
grant select,insert on announcement_fixture to authenticated;

update public.app_notification_settings set enabled=false;
set local role authenticated;
select set_config('request.jwt.claim.sub','a8200000-0000-4000-8000-000000000001',true);
insert into announcement_fixture values
('upcoming',public.save_session('2099-12-02','21:00','22:00','Annonce fictive','','','',20,false,false,false)),
('past',public.save_session('2025-12-02','21:00','22:00','Historique fictif','','','',20,true,false,false));
select is((select count(*) from public.get_session_announcement_status(
  (select session_id from announcement_fixture where label='upcoming'))),0::bigint,'Disabled inbox hides the action');
select throws_ok($$select public.announce_session((select session_id from announcement_fixture where label='upcoming'))$$,
  '55000',null,'Disabled inbox rejects explicit announcement');
select is((select count(*) from public.sessions where id in (select session_id from announcement_fixture)),2::bigint,
  'Disabled notification does not affect creation');

reset role;
update public.app_notification_settings set enabled=true;
set local role authenticated;
select is((select can_announce from public.get_session_announcement_status(
  (select session_id from announcement_fixture where label='upcoming'))),true,
  'Admin can announce an upcoming session before opening registrations');
select throws_ok($$select public.announce_session((select session_id from announcement_fixture where label='past'))$$,
  '22023',null,'Ended sessions cannot be announced');
insert into announcement_fixture values
('quiet',public.save_session('2099-12-03','21:00','22:00','Fosse sans annonce','','','',20,true,false,false));
reset role;
select is((select count(*) from public.app_notifications where session_id in (select session_id from announcement_fixture)),
  0::bigint,'Creation does not automatically announce the session, even with inbox enabled');

set local role authenticated;
select set_config('request.jwt.claim.sub','a8200000-0000-4000-8000-000000000002',true);
select throws_ok($$select public.announce_session((select session_id from announcement_fixture where label='upcoming'))$$,
  '42501',null,'Member cannot announce a session');
select throws_ok($$select * from public.get_session_announcement_status((select session_id from announcement_fixture where label='upcoming'))$$,
  '42501',null,'Announcement status is organizer-only');
reset role;
set local role anon;
select throws_ok($$select public.announce_session(gen_random_uuid())$$,
  '42501',null,'Anonymous role cannot execute announcement');
reset role;

create function pg_temp.break_session_announcement() returns trigger language plpgsql
as $$begin raise exception 'Injected announcement failure'; end;$$;
create trigger test_announcement_failure before insert on public.app_notifications
for each row when (new.kind='session_announced') execute function pg_temp.break_session_announcement();
set local role authenticated;
select set_config('request.jwt.claim.sub','a8200000-0000-4000-8000-000000000001',true);
select throws_ok($$select public.announce_session((select session_id from announcement_fixture where label='upcoming'))$$,
  'P0001','Injected announcement failure','An inbox error reaches the caller');
select is((select can_announce from public.get_session_announcement_status(
  (select session_id from announcement_fixture where label='upcoming'))),true,
  'Failure leaves the session available for retry');
reset role;
drop trigger test_announcement_failure on public.app_notifications;
select is((select count(*) from public.app_notifications where session_id in (select session_id from announcement_fixture)),
  0::bigint,'A failed announcement is not partially sent');

create temp table announcement_result(recipient_count integer);
grant select,insert on announcement_result to authenticated;
set local role authenticated;
insert into announcement_result select public.announce_session(
  (select session_id from announcement_fixture where label='upcoming'));
select is((select can_announce from public.get_session_announcement_status(
  (select session_id from announcement_fixture where label='upcoming'))),false,'A successful announcement disables the action');
select is((select recipient_count from public.get_session_announcement_status(
  (select session_id from announcement_fixture where label='upcoming'))),
  (select recipient_count from announcement_result),'Status retains the original recipient count');
reset role;

select is((select count(*)::integer from public.app_notifications
    where session_id=(select session_id from announcement_fixture where label='upcoming') and kind='session_announced'),
  (select recipient_count from announcement_result),'Returned count reflects actual inbox rows');
select results_eq($$select m.email from public.app_notifications n join public.members m on m.id=n.member_id
  where n.session_id=(select session_id from announcement_fixture where label='upcoming')
  and n.kind='session_announced' and m.email like 'announcement.%'$$,
  $$values ('announcement.member@example.test'::text)$$,'Only the active linked non-actor among the fixture receives the notice');

set local role authenticated;
select set_config('request.jwt.claim.sub','a8200000-0000-4000-8000-000000000002',true);
select is((public.get_my_notifications()->>'unread_count')::int,0,'Older clients omit announcements from their unread count');
select is(jsonb_array_length(public.get_my_notifications()->'items'),0,'Older clients never receive the new kind');
select is((public.get_my_notifications(p_include_session_announcements=>true)->>'unread_count')::int,1,
  'Updated clients count the new unread announcement');
select is((select value->>'session_id' from jsonb_array_elements(public.get_my_notifications(p_include_session_announcements=>true)->'items')
  where value->>'kind'='session_announced'),
  (select session_id::text from announcement_fixture where label='upcoming'),'Recipient inbox links to the correct session');
select alike((select value->>'message' from jsonb_array_elements(public.get_my_notifications(p_include_session_announcements=>true)->'items')
  where value->>'kind'='session_announced'),'%Annonce fictive%02/12/2099 à 21:00%','Notice identifies the announced session');
reset role;

insert into auth.users(id,email,email_confirmed_at)
values ('a8200000-0000-4000-8000-000000000005','announcement.late@example.test',now());
select public.provision_member('a8200000-0000-4000-8000-000000000005','Fictif','Annonce');
update public.members set role='admin' where email='announcement.member@example.test';
set local role authenticated;
select is(public.announce_session((select session_id from announcement_fixture where label='upcoming')),
  (select recipient_count from announcement_result),'Retry by another admin returns the original count');
reset role;
select is((select count(*) from public.audit_events where event_type='session_announced'
  and session_id in (select session_id from announcement_fixture)),1::bigint,'Only one announcement event is recorded');
select is((select count(*)::integer from public.app_notifications
  where session_id=(select session_id from announcement_fixture where label='upcoming')),
  (select recipient_count from announcement_result),'A retry does not broaden the audience or duplicate notices');

select * from finish();
rollback;
