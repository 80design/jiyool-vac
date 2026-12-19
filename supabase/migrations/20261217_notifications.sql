-- 2026-12-17 진료 정리 알림(완료·실패) + 웹 푸시
-- Supabase 대시보드 > SQL Editor에서 한 번에 실행한다. 여러 번 실행해도 된다(이미 있으면 건너뜀). 기록용 사본.
-- 권한은 기존 표와 같다: 가족 로그인(public.is_family(family), app_metadata.family)만 읽고 쓴다.
-- 알림 행은 서버 함수(process-visit, service role)만 만든다. 앱은 읽기와 '읽음' 표시만 한다.
-- 30일 지난 알림은 process-visit이 알림을 만들 때마다 지우고, 앱도 30일 안의 것만 불러온다.

-- 1) 푸시 구독: 사용자별, 기기(endpoint)별 한 행
create table if not exists public.push_subscriptions (
  id uuid primary key default gen_random_uuid(),
  family text not null,
  user_id uuid not null default auth.uid() references auth.users(id) on delete cascade,
  endpoint text not null unique,
  p256dh text not null,
  auth text not null,
  user_agent text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  last_ok_at timestamptz
);
create index if not exists push_subscriptions_family_idx on public.push_subscriptions (family);
alter table public.push_subscriptions enable row level security;
revoke all on public.push_subscriptions from anon;
grant select, insert, update, delete on public.push_subscriptions to authenticated;
drop policy if exists "family read push subs" on public.push_subscriptions;
drop policy if exists "own insert push subs" on public.push_subscriptions;
drop policy if exists "family update push subs" on public.push_subscriptions;
drop policy if exists "family delete push subs" on public.push_subscriptions;
-- 같은 기기를 다른 가족 계정으로 다시 구독할 때 endpoint 행을 넘겨받을 수 있도록 가족 안에서는 고치고 지울 수 있게 한다.
create policy "family read push subs" on public.push_subscriptions for select to authenticated
  using (public.is_family(family));
create policy "own insert push subs" on public.push_subscriptions for insert to authenticated
  with check (public.is_family(family) and user_id = auth.uid());
create policy "family update push subs" on public.push_subscriptions for update to authenticated
  using (public.is_family(family)) with check (public.is_family(family) and user_id = auth.uid());
create policy "family delete push subs" on public.push_subscriptions for delete to authenticated
  using (public.is_family(family));

-- 2) 알림: 가족 공용(두 사람 모두 받음). type은 진료 정리 완료와 실패 두 가지만.
create table if not exists public.notifications (
  id uuid primary key default gen_random_uuid(),
  family text not null,
  type text not null check (type in ('visit_done', 'visit_error')),
  visit_id uuid references public.visits(id) on delete set null,
  visit_date text,
  title text not null,
  body text not null default '',
  created_at timestamptz not null default now()
);
create index if not exists notifications_family_created_idx on public.notifications (family, created_at desc);
create index if not exists notifications_visit_idx on public.notifications (visit_id);
alter table public.notifications enable row level security;
revoke all on public.notifications from anon;
revoke insert, update, delete on public.notifications from authenticated;
grant select on public.notifications to authenticated;
drop policy if exists "family read notifications" on public.notifications;
create policy "family read notifications" on public.notifications for select to authenticated
  using (public.is_family(family));

-- 3) 읽음 표시: 사용자마다 따로
create table if not exists public.notification_reads (
  notification_id uuid not null references public.notifications(id) on delete cascade,
  user_id uuid not null default auth.uid() references auth.users(id) on delete cascade,
  read_at timestamptz not null default now(),
  primary key (notification_id, user_id)
);
create index if not exists notification_reads_user_idx on public.notification_reads (user_id);
alter table public.notification_reads enable row level security;
revoke all on public.notification_reads from anon;
revoke update on public.notification_reads from authenticated;
grant select, insert, delete on public.notification_reads to authenticated;
drop policy if exists "own read notif reads" on public.notification_reads;
drop policy if exists "own insert notif reads" on public.notification_reads;
drop policy if exists "own delete notif reads" on public.notification_reads;
create policy "own read notif reads" on public.notification_reads for select to authenticated
  using (user_id = auth.uid());
create policy "own insert notif reads" on public.notification_reads for insert to authenticated
  with check (user_id = auth.uid() and exists (
    select 1 from public.notifications n where n.id = notification_id and public.is_family(n.family)));
create policy "own delete notif reads" on public.notification_reads for delete to authenticated
  using (user_id = auth.uid());

-- 4) 30일 정리 함수(서버 전용). process-visit이 같은 일을 하므로 따로 부를 필요는 없다.
create or replace function public.cleanup_old_notifications()
returns integer language sql security definer set search_path = '' as $$
  with d as (delete from public.notifications where created_at < now() - interval '30 days' returning 1)
  select count(*)::integer from d
$$;
revoke all on function public.cleanup_old_notifications() from public, anon, authenticated;
grant execute on function public.cleanup_old_notifications() to service_role;

-- pg_cron이 켜져 있으면 매일 정리 작업도 건다(지금은 꺼져 있어 건너뜀).
do $$
begin
  if exists (select 1 from pg_extension where extname = 'pg_cron') then
    perform cron.schedule('cleanup-old-notifications', '20 3 * * *', 'select public.cleanup_old_notifications()');
  end if;
end $$;

-- 5) 확인: 표 3개, RLS 켜짐, 정책 목록
select c.relname as table_name, c.relrowsecurity as rls_on,
  (select string_agg(p.policyname || ' [' || p.cmd || ']', ', ' order by p.policyname)
     from pg_policies p where p.schemaname = 'public' and p.tablename = c.relname) as policies
from pg_class c join pg_namespace n on n.oid = c.relnamespace
where n.nspname = 'public' and c.relname in ('push_subscriptions', 'notifications', 'notification_reads')
order by c.relname;
