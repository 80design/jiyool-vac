-- 2026-12-14 구글 로그인: 허용 목록의 구글 계정만 가입되고, 가입할 때 app_metadata.family 를 붙여
-- 기존 RLS(is_family)가 그대로 통하게 한다. 허용할 주소는 저장소에 두지 않고 private.login_allowlist 표에만 넣는다.
-- Supabase에 적용한 것의 기록용 사본.
create schema if not exists private;
revoke all on schema private from public, anon, authenticated;
create table if not exists private.login_allowlist (
  email text primary key check (email = lower(email)),
  family text not null
);
revoke all on private.login_allowlist from public, anon, authenticated;

-- 새 계정 만들기 전: 허용 목록의 구글 계정만 통과시키고 family 를 붙인다.
-- 서버(service role)가 family 를 미리 넣어 만드는 계정(기존 가족 계정)은 그대로 둔다.
create or replace function private.gate_new_user()
returns trigger language plpgsql security definer set search_path = '' as $$
declare f text;
begin
  if coalesce(new.raw_app_meta_data, '{}'::jsonb) ? 'family' then
    return new;
  end if;
  select a.family into f from private.login_allowlist a where a.email = lower(coalesce(new.email, ''));
  if f is null or coalesce(new.raw_app_meta_data ->> 'provider', '') <> 'google' then
    raise exception 'signup not allowed' using errcode = '42501';
  end if;
  new.raw_app_meta_data := coalesce(new.raw_app_meta_data, '{}'::jsonb) || jsonb_build_object('family', f);
  return new;
end $$;
revoke all on function private.gate_new_user() from public, anon, authenticated;
grant usage on schema private to supabase_auth_admin;
grant execute on function private.gate_new_user() to supabase_auth_admin;
grant select on private.login_allowlist to supabase_auth_admin;

drop trigger if exists gate_new_user on auth.users;
create trigger gate_new_user before insert on auth.users
  for each row execute function private.gate_new_user();

-- 홈 화면 앱 로그인 중계(login-handoff 함수 전용, 공개 키로는 접근 불가)
create table if not exists public.login_handoff (
  h text primary key,
  code text,
  error text,
  at timestamptz not null default now()
);
alter table public.login_handoff enable row level security;
revoke all on public.login_handoff from anon, authenticated;
