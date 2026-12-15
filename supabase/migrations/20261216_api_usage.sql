-- 2026-12-16 API 사용현황: 서버 함수가 외부 API(OpenAI 받아쓰기, Claude, 구글 드라이브)를 부를 때마다 한 줄씩 남긴다.
-- 숫자·모델명·짧은 오류 문구만 넣는다. 대화 내용, 받아쓴 글, 이름 같은 개인 정보는 넣지 않는다.
-- 읽기: 로그인한 가족(is_family)만. 쓰기: 서버 함수(service_role)만. anon·일반 로그인 사용자는 쓰기 권한이 없다.
-- 기록용 사본. Supabase에는 주인이 대시보드 SQL 편집기에서 직접 실행한다(2026-12-16 작성 시점에는 미적용).
create table if not exists public.api_usage (
  id bigint generated always as identity primary key,
  at timestamptz not null default now(),
  family text not null,
  service text not null check (service in ('openai', 'anthropic', 'google_drive')),
  function_name text not null check (char_length(function_name) <= 40),
  model text check (char_length(model) <= 80),          -- 실제로 응답한 모델(대체 모델 포함). 드라이브는 호출 종류
  input_tokens integer check (input_tokens >= 0),
  output_tokens integer check (output_tokens >= 0),
  cache_read_tokens integer check (cache_read_tokens >= 0),
  cache_write_tokens integer check (cache_write_tokens >= 0),
  audio_seconds numeric(10, 2) check (audio_seconds >= 0),
  audio_seconds_source text check (audio_seconds_source in ('api', 'file', 'estimate')),
  ok boolean not null,
  error text check (char_length(error) <= 200),
  visit_id uuid
);
create index if not exists api_usage_at_idx on public.api_usage (at desc);
alter table public.api_usage enable row level security;
revoke all on table public.api_usage from anon, authenticated;
grant select on table public.api_usage to authenticated;
grant all on table public.api_usage to service_role;
drop policy if exists "family read api usage" on public.api_usage;
create policy "family read api usage" on public.api_usage for select to authenticated using (public.is_family(family));
