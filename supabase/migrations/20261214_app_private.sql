-- 2026-12-14 개인 정보 분리: 앱 코드에 있던 개인 데이터(이름·출생·진료 기록·성장 기록 등)와 사진을
-- 가족 로그인(is_family)만 읽을 수 있는 곳으로 옮겼다. Supabase에 이미 적용됨. 기록용 사본.
create table if not exists public.app_private (
  family text not null,
  key text not null,          -- 'app': 앱 상수(BABY, BIRTH, SEX, VISITS, GROWTH, INFO_TOP, CONDITIONS, INFO_MID, ASKS, HOSPITALS, WHO_G, MED_NEXT, MED_UPDATED, FN_KEYWORDS)
  data jsonb not null,
  updated_at timestamptz not null default now(),
  primary key (family, key)
);
alter table public.app_private enable row level security;
revoke all on public.app_private from anon;
create policy "family read private" on public.app_private for select to authenticated using (public.is_family(family));

-- 사진 등 비공개 파일. 경로 첫 폴더가 family (예: <family>/avatar.png).
insert into storage.buckets (id, name, public) values ('private-assets', 'private-assets', false)
on conflict (id) do update set public = false;
create policy "family read private assets" on storage.objects for select to authenticated
  using (bucket_id = 'private-assets' and public.is_family((storage.foldername(name))[1]));
