begin;
create extension if not exists pgtap with schema extensions;
set local search_path=public,extensions;
select no_plan();

create temp table push_members(label text primary key,auth_id uuid,member_id uuid);
insert into push_members(label,auth_id) values
  ('admin','af110000-0000-4000-8000-000000000001'),
  ('member','af110000-0000-4000-8000-000000000002'),
  ('other','af110000-0000-4000-8000-000000000003');
insert into auth.users(id,email,email_confirmed_at)
  select auth_id,'webpush-'||label||'@example.test',now() from push_members;
update push_members set member_id=public.provision_member(auth_id,label,'Push fictif');
update public.members set role='admin' where id=(select member_id from push_members where label='admin');

create temp table push_config(vapid text,p256dh text,secret text,origin text,google text,apple text,firefox text);
insert into push_config values(
  'B'||repeat('k',86),'B'||repeat('p',86),repeat('s',22),'https://ifosse-staging.netlify.app',
  'https://fcm.googleapis.com/fcm/send/foo:bar','https://eu.web.push.apple.com/foo-bar','https://updates.push.services.mozilla.com/wpush/v2/foobaz'
);
create temp table push_sessions(label text primary key,id uuid);
create temp table push_claims(id uuid,lease_token uuid,endpoint text,p256dh text,auth text,session_id uuid,notice_id uuid,expires_at timestamptz);
grant select on push_members,push_config to authenticated,service_role;
grant select,insert on push_sessions to authenticated,service_role;
grant select,insert,delete on push_claims to service_role;

update public.app_web_push_settings set enabled=false,public_key=null,app_origin=null;
update public.app_notification_settings set enabled=true;
set local role authenticated;
select set_config('request.jwt.claim.sub',(select auth_id::text from push_members where label='member'),true);
select is((select enabled from public.get_web_push_config()),false,'Push is disabled by default');
select throws_ok($$select public.save_web_push_subscription(
    google,p256dh,secret,vapid,(select member_id from push_members where label='member')) from push_config$$,
  '55000',null,'Opt-in requires enabled server config');
select throws_ok($$select * from public.web_push_subscriptions$$,'42501',null,'Browser cannot read endpoint secrets');
select throws_ok($$select * from public.web_push_deliveries$$,'42501',null,'Browser cannot read the dispatch queue');
select throws_ok($$select public.claim_web_push_deliveries(vapid,origin) from push_config$$,
  '42501',null,'Browser cannot claim deliveries');
reset role;

update public.app_web_push_settings set enabled=true,public_key=(select vapid from push_config),app_origin=(select origin from push_config);
set local role authenticated;
select set_config('request.headers','{"origin":"https://unexpected.example"}',true);
select throws_ok($$select public.save_web_push_subscription(
    google,p256dh,secret,vapid,(select member_id from push_members where label='member')) from push_config$$,
  '42501','Origine de connexion inattendue.','Unintended preview origin cannot enroll');
select set_config('request.headers',jsonb_build_object('origin',origin)::text,true) from push_config;
select throws_ok($$select public.save_web_push_subscription(
    google,p256dh,secret,vapid,(select member_id from push_members where label='other')) from push_config$$,
  '42501',null,'Account switch before confirmed opt-in cannot enroll the new account');
select throws_ok($$select public.save_web_push_subscription(
    google,p256dh,secret,'B'||repeat('x',86),(select member_id from push_members where label='member')) from push_config$$,
  '55000',null,'Enrollment rejects an outdated VAPID key');
select throws_ok($$select public.save_web_push_subscription(
    'https://127.0.0.1/push',p256dh,secret,vapid,(select member_id from push_members where label='member')) from push_config$$,
  '22023',null,'Enrollment cannot store arbitrary destinations');
select throws_ok($$select public.save_web_push_subscription(
    google,'bad',secret,vapid,(select member_id from push_members where label='member')) from push_config$$,
  '22023',null,'Malformed subscription keys are rejected');
select public.save_web_push_subscription(google,p256dh,secret,vapid,(select member_id from push_members where label='member')) from push_config;
select public.save_web_push_subscription(google,p256dh,secret,vapid,(select member_id from push_members where label='member')) from push_config;
select public.save_web_push_subscription(apple,p256dh,secret,vapid,(select member_id from push_members where label='member')) from push_config;
select is((select p.subscribed from push_config c cross join lateral public.get_web_push_config(c.google) p),
  true,'Owner sees opt-in for the endpoint');
select is((select p.app_origin from push_config c cross join lateral public.get_web_push_config(c.google) p),
  (select origin from push_config),'Owner gets the deployment origin');

select set_config('request.jwt.claim.sub',(select auth_id::text from push_members where label='other'),true);
select is((select p.subscribed from push_config c cross join lateral public.get_web_push_config(c.google) p),
  false,'A different account cannot inspect an existing subscription');
select public.remove_web_push_subscription(google) from push_config;
select throws_ok($$select public.save_web_push_subscription(
    google,p256dh,secret,vapid,(select member_id from push_members where label='other')) from push_config$$,
  '23505',null,'A different account cannot take over an existing subscription');
reset role;
select is((select count(*) from public.web_push_subscriptions s where s.member_id=(select member_id from push_members where label='member')),
  2::bigint,'Enrollment is idempotent and device-specific, and cross-account opt-out leaves it alone');
select is(public.valid_web_push_endpoint('https://web.push.apple.com.evil.example/token'),false,'Apple lookalike is rejected');
select is(public.valid_web_push_endpoint('https://web.push.apple.com/%2e.'),false,'Dot path normalization is rejected');
select is(public.valid_web_push_endpoint('https://fcm.googleapis.com:443/fcm/send/token'),false,'Explicit ports are rejected');
select is(public.valid_web_push_endpoint('https://fcm.googleapis.com/fcm/send/token?redirect=target'),false,'Queries are rejected');
select is(public.valid_web_push_endpoint('https://fcm.googleapis.com/wp/token:token'),true,'Chromium web push path is supported');

update public.app_web_push_settings set enabled=false;
set local role authenticated;
select set_config('request.jwt.claim.sub',(select auth_id::text from push_members where label='admin'),true);
insert into push_sessions values
  ('disabled',public.save_session('2099-12-01','21:00','22:00','Fosse sans push','','','',20,true,false,false)),
  ('enabled',public.save_session('2099-12-02','21:00','22:00','Fosse avec push','','','',20,true,false,false)),
  ('failure',public.save_session('2099-12-03','21:00','22:00','Fosse panne push','','','',20,true,false,false));
select public.announce_session((select id from push_sessions where label='disabled'));
reset role;
update public.app_web_push_settings set enabled=true;
select is((select count(*) from public.web_push_deliveries),0::bigint,'Re-enabling does not backfill push jobs');
select is((select count(*) from public.app_notifications where session_id=(select id from push_sessions where label='disabled')
    and member_id=(select member_id from push_members where label='member')),
  1::bigint,'Inbox still receives announcements with push disabled');

set local role authenticated;
select set_config('request.jwt.claim.sub',(select auth_id::text from push_members where label='admin'),true);
select public.announce_session((select id from push_sessions where label='enabled'));
select public.announce_session((select id from push_sessions where label='enabled'));
select set_config('request.jwt.claim.sub',(select auth_id::text from push_members where label='member'),true);
select public.save_web_push_subscription(firefox,p256dh,secret,vapid,(select member_id from push_members where label='member')) from push_config;
reset role;
select is((select count(*) from public.web_push_deliveries),2::bigint,'One job per opted-in device even on announcement retries, no historic job for new device');

insert into public.app_notifications(member_id,kind,source_id,title,message)
  select member_id,'caci_updated',gen_random_uuid(),'CACI','Fictif' from push_members where label='member';
select is((select count(*) from public.web_push_deliveries),2::bigint,'Sensitive inbox events do not produce push');

create function pg_temp.break_push_queue() returns trigger language plpgsql
as $$begin raise exception 'Injected push queue failure'; end;$$;
create trigger test_push_queue_failure before insert on public.web_push_deliveries
  for each row execute function pg_temp.break_push_queue();
set local role authenticated;
select set_config('request.jwt.claim.sub',(select auth_id::text from push_members where label='admin'),true);
select lives_ok($$select public.announce_session((select id from push_sessions where label='failure'))$$,
  'A queue failure cannot roll back the announcement');
reset role;
drop trigger test_push_queue_failure on public.web_push_deliveries;
select is((select count(*) from public.app_notifications where session_id=(select id from push_sessions where label='failure')
    and member_id=(select member_id from push_members where label='member')),
  1::bigint,'A queue failure preserves the inbox entry');
select is((select count(*) from public.web_push_deliveries),2::bigint,'A queue failure leaves no partial new jobs');

update public.web_push_deliveries set available_at=now()
  where subscription_id=(select s.id from public.web_push_subscriptions s join push_config c on c.google=s.endpoint);
set local role service_role;
select throws_ok($$select public.claim_web_push_deliveries('wrong',origin) from push_config$$,
  '55000',null,'Worker with the wrong key cannot claim jobs');
select throws_ok($$select public.claim_web_push_deliveries(vapid,'https://different.example') from push_config$$,
  '55000',null,'Worker on the wrong host cannot claim jobs');
insert into push_claims select job.* from push_config c cross join lateral public.claim_web_push_deliveries(c.vapid,c.origin,1) job;
select is((select count(*) from push_claims),1::bigint,'Worker claims a bounded batch');
select is((select endpoint from push_claims),(select google from push_config),'Worker gets the expected ready endpoint');
select ok((select expires_at between now() and clock_timestamp()+interval '1 hour' from push_claims),'Provider TTL can be bounded');
select ok((select public.check_web_push_delivery(id,lease_token) from push_claims),'Final check validates the lease and live account');
select is((select public.complete_web_push_delivery(id,gen_random_uuid(),'sent') from push_claims),false,'Wrong lease cannot complete a job');
select is((select public.complete_web_push_delivery(id,lease_token,'retry') from push_claims),true,'Definite refusal schedules a retry');
select is((select count(*) from push_config c cross join lateral public.claim_web_push_deliveries(c.vapid,c.origin)),
  0::bigint,'Retry waits for its backoff');
delete from push_claims;
reset role;

update public.web_push_deliveries set attempt_count=4,available_at=now() where status='pending' and attempt_count=1;
set local role service_role;
insert into push_claims select job.* from push_config c cross join lateral public.claim_web_push_deliveries(c.vapid,c.origin) job;
select is((select public.complete_web_push_delivery(id,lease_token,'retry') from push_claims),true,'Final attempt produces a terminal result');
delete from push_claims;
reset role;
select is((select status from public.web_push_deliveries where attempt_count=5),'failed','Refusals have a retry cap');

update public.web_push_deliveries set available_at=now() where status='pending';
set local role service_role;
insert into push_claims select job.* from push_config c cross join lateral public.claim_web_push_deliveries(c.vapid,c.origin) job;
select is((select endpoint from push_claims),(select apple from push_config),'The other device can be claimed independently');
reset role;
update auth.users set banned_until=now()+interval '1 day' where id=(select auth_id from push_members where label='member');
set local role service_role;
select is((select public.check_web_push_delivery(id,lease_token) from push_claims),false,'An Auth ban after claim blocks sending');
reset role;
update auth.users set banned_until=null where id=(select auth_id from push_members where label='member');
set local role service_role;
select is((select public.complete_web_push_delivery(id,lease_token,'gone') from push_claims),true,'Permanent provider expiry deactivates the endpoint');
reset role;
select is((select count(*) from public.web_push_subscriptions s join push_config c on s.endpoint=c.apple),0::bigint,
  'Expired endpoint is removed');
select is((select count(*) from public.app_notifications where session_id=(select id from push_sessions where label='enabled')
    and member_id=(select member_id from push_members where label='member')),1::bigint,'Expired endpoint retains its inbox notice');

update public.app_web_push_settings set enabled=false;
set local role authenticated;
select set_config('request.jwt.claim.sub',(select auth_id::text from push_members where label='member'),true);
select public.remove_web_push_subscription(firefox) from push_config;
reset role;
select is((select count(*) from public.web_push_subscriptions s join push_config c on s.endpoint=c.firefox),0::bigint,
  'Member can opt out while the feature is switched off');

update public.app_web_push_settings set enabled=true;
set local role authenticated;
select set_config('request.jwt.claim.sub',(select auth_id::text from push_members where label='admin'),true);
insert into push_sessions values
  ('lease',public.save_session('2099-12-04','21:00','22:00','Fosse bail push','','','',20,true,false,false));
select public.announce_session((select id from push_sessions where label='lease'));
reset role;
update public.web_push_deliveries set available_at=now() where status='pending';
set local role service_role;
delete from push_claims;
insert into push_claims select job.* from push_config c cross join lateral public.claim_web_push_deliveries(c.vapid,c.origin) job;
select ok((select public.check_web_push_delivery(id,lease_token) from push_claims),'New announcement gives the live device a fresh lease');
reset role;
update public.app_web_push_settings set enabled=false;
set local role service_role;
select is((select public.check_web_push_delivery(id,lease_token) from push_claims),false,'Disabling push stops a claimed job before sending');
reset role;
update public.app_web_push_settings set enabled=true;
update public.web_push_deliveries set lease_until=now()-interval '1 second' where status='processing';
set local role service_role;
select is((select public.complete_web_push_delivery(id,lease_token,'sent') from push_claims),false,'An expired lease cannot acknowledge a send');
select is((select count(*) from push_config c cross join lateral public.claim_web_push_deliveries(c.vapid,c.origin)),
  0::bigint,'An expired in-flight job is not sent again');
reset role;
select is((select status from public.web_push_deliveries where id=(select id from push_claims)),'uncertain',
  'Expired in-flight jobs retain a terminal uncertain status');

update public.members set disabled_at=now() where id=(select member_id from push_members where label='member');
select is((select count(*) from public.web_push_subscriptions where member_id=(select member_id from push_members where label='member')),
  0::bigint,'Suspension revokes the remaining subscriptions and deliveries');

select * from finish();
rollback;
