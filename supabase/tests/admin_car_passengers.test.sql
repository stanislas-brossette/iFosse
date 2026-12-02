begin;
create extension if not exists pgtap with schema extensions;
set local search_path=public,extensions;
select no_plan();

create temp table assignment_members(label text primary key,auth_id uuid,member_id uuid);
insert into assignment_members(label,auth_id) values
  ('admin','71000000-0000-4000-8000-000000000001'),
  ('driver_a','71000000-0000-4000-8000-000000000002'),
  ('driver_b','71000000-0000-4000-8000-000000000003'),
  ('passenger','71000000-0000-4000-8000-000000000004'),
  ('second_passenger','71000000-0000-4000-8000-000000000005');
insert into auth.users(id,email,email_confirmed_at)
  select auth_id,label||'.assignment@example.test',now() from assignment_members;
update assignment_members set member_id=public.provision_member(auth_id,label,'Affectation');
update public.members set caci_expiry_date='2030-12-31' where id in (select member_id from assignment_members);
update public.members set role='admin' where id=(select member_id from assignment_members where label='admin');

create temp table assignment_sessions(label text primary key,id uuid);
create temp table assignment_cars(label text primary key,id uuid);
grant select on assignment_members to authenticated,anon;
grant select,insert on assignment_sessions,assignment_cars to authenticated;
grant select on assignment_sessions,assignment_cars to anon;
set local role authenticated;
select set_config('request.jwt.claim.sub',(select auth_id::text from assignment_members where label='admin'),true);
insert into assignment_sessions values
  ('main',public.save_session('2030-10-10','21:00','22:00','Affectation','','','',20,true,false,false)),
  ('other',public.save_session('2030-11-10','21:00','22:00','Autre séance','','','',20,true,false,false));
select public.set_session_rsvp((select id from assignment_sessions where label='main'),'yes',member_id)
  from assignment_members where label<>'admin';
select public.set_session_rsvp((select id from assignment_sessions where label='other'),'yes',member_id)
  from assignment_members where label='driver_a';

select set_config('request.jwt.claim.sub',(select auth_id::text from assignment_members where label='driver_a'),true);
insert into assignment_cars values
  ('A',public.offer_car((select id from assignment_sessions where label='main'),1,'Parking A','')),
  ('Other',public.offer_car((select id from assignment_sessions where label='other'),1,'Autre parking',''));
select set_config('request.jwt.claim.sub',(select auth_id::text from assignment_members where label='driver_b'),true);
insert into assignment_cars values ('B',public.offer_car((select id from assignment_sessions where label='main'),1,'Parking B',''));

select throws_ok($$select public.assign_car_passenger((select id from assignment_sessions where label='main'),
  (select member_id from assignment_members where label='passenger'),(select id from assignment_cars where label='A'),'unset')$$,
  '42501',null,'Ordinary driver cannot assign another member');
select set_config('request.jwt.claim.sub',(select auth_id::text from assignment_members where label='admin'),true);
select is((select count(*) from public.session_participations where member_id=public.current_member_id()),0::bigint,'Organizer has no RSVP');
select lives_ok($$select public.assign_car_passenger((select id from assignment_sessions where label='main'),
  (select member_id from assignment_members where label='passenger'),(select id from assignment_cars where label='A'),'unset')$$,
  'Organizer who is not registered can assign a passenger to an offered seat');
select is((select car_offer_id from public.car_passengers where member_id=(select member_id from assignment_members where label='passenger')),
  (select id from assignment_cars where label='A'),'The intended passenger gets the seat');
select lives_ok($$select public.assign_car_passenger((select id from assignment_sessions where label='main'),
  (select member_id from assignment_members where label='passenger'),(select id from assignment_cars where label='A'),'unset')$$,
  'A retry for the already assigned car succeeds with the original snapshot');
select is((select count(*) from public.audit_events where event_type='admin_car_passenger_assigned' and actor_member_id=public.current_member_id()
  and session_id=(select id from assignment_sessions where label='main')
  and target_member_id=(select member_id from assignment_members where label='passenger')),1::bigint,'Only the effective assignment is audited');

select set_config('request.jwt.claim.sub',(select auth_id::text from assignment_members where label='second_passenger'),true);
select public.join_car((select id from assignment_sessions where label='main'),(select id from assignment_cars where label='B'));
select set_config('request.jwt.claim.sub',(select auth_id::text from assignment_members where label='admin'),true);
select throws_ok($$select public.assign_car_passenger((select id from assignment_sessions where label='main'),
  (select member_id from assignment_members where label='passenger'),(select id from assignment_cars where label='B'),'passenger',
  (select id from assignment_cars where label='A'))$$,'22023','Cette voiture est complète.','Full car rejects an organizer assignment');
select is((select car_offer_id from public.car_passengers where member_id=(select member_id from assignment_members where label='passenger')),
  (select id from assignment_cars where label='A'),'A rejected move preserves the previous seat');
select throws_ok($$select public.assign_car_passenger((select id from assignment_sessions where label='main'),
  (select member_id from assignment_members where label='passenger'),(select id from assignment_cars where label='Other'),'passenger',
  (select id from assignment_cars where label='A'))$$,'22023',null,'Cannot assign a car from another session');
select throws_ok($$select public.assign_car_passenger((select id from assignment_sessions where label='main'),
  (select member_id from assignment_members where label='driver_a'),(select id from assignment_cars where label='B'),'driver',
  (select id from assignment_cars where label='A'))$$,'22023','Voiture ou passager non disponible.','An offered driver cannot be reassigned as a passenger');

select set_config('request.jwt.claim.sub',(select auth_id::text from assignment_members where label='second_passenger'),true);
select public.set_own_transport((select id from assignment_sessions where label='main'),'own');
select set_config('request.jwt.claim.sub',(select auth_id::text from assignment_members where label='admin'),true);
select lives_ok($$select public.assign_car_passenger((select id from assignment_sessions where label='main'),
  (select member_id from assignment_members where label='passenger'),(select id from assignment_cars where label='B'),'passenger',
  (select id from assignment_cars where label='A'))$$,'Organizer can move a passenger to another car');
select is((select payload->>'previous_car_offer_id' from public.audit_events where event_type='admin_car_passenger_assigned'
  and payload->>'car_offer_id'=(select id::text from assignment_cars where label='B')),
  (select id::text from assignment_cars where label='A'),'Reassignment audit identifies the previous car');

select set_config('request.jwt.claim.sub',(select auth_id::text from assignment_members where label='passenger'),true);
select public.set_own_transport((select id from assignment_sessions where label='main'),'own');
select set_config('request.jwt.claim.sub',(select auth_id::text from assignment_members where label='admin'),true);
select throws_ok($$select public.assign_car_passenger((select id from assignment_sessions where label='main'),
  (select member_id from assignment_members where label='passenger'),(select id from assignment_cars where label='A'),'passenger',
  (select id from assignment_cars where label='B'))$$,'PGRST',null,'An organizer with a stale snapshot cannot overwrite the passenger’s own change');
select is((select mode::text from public.get_session_transport((select id from assignment_sessions where label='main'))
  where member_id=(select member_id from assignment_members where label='passenger')),'own','The newer personal transport choice remains in effect');

select public.set_session_rsvp((select id from assignment_sessions where label='main'),'maybe',
  (select member_id from assignment_members where label='second_passenger'));
select throws_ok($$select public.assign_car_passenger((select id from assignment_sessions where label='main'),
  (select member_id from assignment_members where label='second_passenger'),(select id from assignment_cars where label='A'),'unset')$$,
  '22023','Voiture ou passager non disponible.','A Maybe response is not enough');
select public.set_session_rsvp((select id from assignment_sessions where label='main'),'yes',
  (select member_id from assignment_members where label='second_passenger'));
select public.set_draft_selection((select id from assignment_sessions where label='main'),
  (select member_id from assignment_members where label='second_passenger'),'declined');
select public.publish_selection((select id from assignment_sessions where label='main'));
select throws_ok($$select public.assign_car_passenger((select id from assignment_sessions where label='main'),
  (select member_id from assignment_members where label='second_passenger'),(select id from assignment_cars where label='A'),'unset')$$,
  '22023','Voiture ou passager non disponible.','A published exclusion also applies to organizer assignment');
select is((select count(*) from public.audit_events where event_type='admin_car_passenger_assigned'
  and session_id=(select id from assignment_sessions where label='main')),2::bigint,'Rejected assignments add no audit events');

reset role;
update public.sessions set status='closed',registration_open=false where id=(select id from assignment_sessions where label='main');
set local role authenticated;
select throws_ok($$select public.assign_car_passenger((select id from assignment_sessions where label='main'),
  (select member_id from assignment_members where label='passenger'),(select id from assignment_cars where label='A'),'own')$$,
  '22023','Séance ouverte requise.','Closed bilan prevents organizer assignment');
reset role;
set local role anon;
select throws_ok($$select public.assign_car_passenger((select id from assignment_sessions where label='main'),
  (select member_id from assignment_members where label='passenger'),(select id from assignment_cars where label='A'),'own')$$,
  '42501',null,'Anonymous callers cannot assign seats');
reset role;
select * from finish();
rollback;
