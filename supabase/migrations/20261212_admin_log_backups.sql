-- 2026-12-12 관리자 화면: 변경 이력(admin_log + 트리거), 백업(backups), 로그인 기록 정책
-- Supabase에 이미 적용됨 (admin_log_backups_pin_policy, admin_log_client_tag). 기록용 사본.
create table if not exists public.admin_log (
  id bigint generated always as identity primary key, at timestamptz not null default now(),
  tbl text not null, op text not null, family text, row_key text, old_row jsonb, new_row jsonb, actor text);
create index if not exists admin_log_at_idx on public.admin_log (at desc);
alter table public.admin_log enable row level security;
create policy "family read log" on public.admin_log for select to authenticated using (public.is_family(family));
-- log_change(): vax_records('ping' 제외)와 visits의 추가·변경·삭제를 남긴다. updated_at만 바뀐 변경은 건너뛴다.
-- x-client-info 헤더가 'jiyool-admin'이면 actor='admin'.
create table if not exists public.backups (
  id bigint generated always as identity primary key, family text not null,
  made_at timestamptz not null default now(), label text not null default '', data jsonb not null);
alter table public.backups enable row level security;
create policy "family all backups" on public.backups for all to authenticated using (public.is_family(family)) with check (public.is_family(family));
create policy "family read pin" on public.pin_attempts for select to authenticated using (public.is_family('jiyul'));
create policy "family delete pin" on public.pin_attempts for delete to authenticated using (public.is_family('jiyul'));
