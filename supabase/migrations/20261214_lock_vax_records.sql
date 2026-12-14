-- 2026-12-14 vax_records 잠그기: 로그인 없는 공개 키(anon)는 keepalive 워크플로가 쓰는 ping 행만 읽고 쓸 수 있다.
-- 나머지 행은 가족 로그인(is_family)만 읽고 쓴다. 서버 함수는 service role 이라 영향이 없다.
-- Supabase에 이미 적용됨(lock_vax_records_alter). 기존 anon 정책은 지우지 않고 범위만 좁혔다. 기록용 사본.
create policy "family all vax" on public.vax_records for all to authenticated
  using (public.is_family(family)) with check (public.is_family(family));
alter policy "anon read" on public.vax_records to anon using (family = 'keepalive' and item_key = 'ping');
alter policy "anon insert" on public.vax_records to anon with check (family = 'keepalive' and item_key = 'ping');
alter policy "anon update" on public.vax_records to anon using (family = 'keepalive' and item_key = 'ping') with check (family = 'keepalive' and item_key = 'ping');
alter policy "anon delete" on public.vax_records to anon using (false);
