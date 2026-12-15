# 로그인 복구 안내

2026-12-15부터 앱(index.html)과 관리자 화면(admin.html)은 구글 로그인만 씁니다. 비밀번호(PIN) 4자리 로그인은 없앴습니다.
이 문서에는 개인 정보(이메일, 이름 등)를 적지 않습니다. 아래 SQL의 `<...>`는 자리표시자입니다.

## 1. 구글 로그인이 막힐 때 점검 순서

화면에 나오는 문구로 먼저 짐작할 수 있습니다.

- "이 구글 계정으로는 쓸 수 없어요." → 허용 목록 문제일 가능성이 큽니다(3번).
- "구글 로그인을 취소했어요." → 구글 화면에서 취소한 경우입니다. 다시 시도합니다.
- "구글 로그인을 마치지 못했어요." / 구글 화면이 아예 안 열림 → 1, 2, 4번을 봅니다.
- 화면 자체가 안 뜨거나 모든 요청이 실패 → 5번(일시정지)을 먼저 봅니다.

1. Google Cloud OAuth 클라이언트
   - Google Cloud Console > API 및 서비스 > 사용자 인증 정보 > OAuth 2.0 클라이언트 ID(웹 애플리케이션)가 살아 있는지 봅니다.
   - "승인된 리디렉션 URI"에 `https://<프로젝트 ref>.supabase.co/auth/v1/callback`이 있어야 합니다.
   - OAuth 동의 화면이 "테스트" 상태면 테스트 사용자로 등록된 계정만 들어올 수 있고, 일정 기간 뒤 토큰이 만료될 수 있습니다. 가능하면 "프로덕션"으로 둡니다.
   - 클라이언트 보안 비밀을 새로 만들었다면 2번의 Supabase 설정에도 같이 바꿔 넣어야 합니다.
2. Supabase Google 공급자 설정
   - Supabase 대시보드 > Authentication > Sign In / Providers > Google 이 켜져 있는지, Client ID와 Client Secret이 1번과 같은지 봅니다.
3. 허용 목록 `private.login_allowlist`
   - 처음 가입할 때만 이 표를 봅니다. 이미 가입된 구글 계정은 표와 상관없이 로그인됩니다.
   - SQL 편집기에서 확인: `select email, family from private.login_allowlist;`
   - 가입된 계정에 가족 표시가 있는지 확인:
     `select id, email, raw_app_meta_data->>'provider' as provider, raw_app_meta_data->>'family' as family, banned_until from auth.users order by created_at;`
     family 가 비어 있거나 banned_until 이 채워져 있으면 접종 기록을 볼 수 없습니다.
4. URL 설정
   - Supabase 대시보드 > Authentication > URL Configuration
   - Redirect URLs에 앱 주소가 허용되어 있어야 합니다. 예: `https://80design.github.io/jiyool-vac/**` (앱과 관리자 화면 모두 `index.html?h=...`, `admin.html?h=...`처럼 돌아옵니다.)
   - 허용되지 않은 주소로 돌아가려 하면 Supabase가 Site URL로 보내므로, 로그인 뒤 엉뚱한 주소로 가면 이 설정을 봅니다.
5. Supabase 프로젝트 일시정지 여부
   - 무료 요금제는 한동안 쓰지 않으면 프로젝트가 일시정지됩니다. 대시보드 첫 화면에 "Paused"가 보이면 "Restore project"를 누르고 몇 분 기다립니다.
6. 홈 화면 앱(아이폰)만 안 될 때
   - 구글 화면이 사파리 창에서 열린 뒤 앱으로 돌아오지 않으면, `login-handoff` 함수가 배포되어 있는지(Edge Functions 목록) 확인합니다. 로그인 화면의 "구글 화면이 열리지 않으면 여기를 눌러 주세요"로 다른 방식도 시도할 수 있습니다.

## 2. 허용 계정 추가

SQL 편집기에서 실행합니다(이메일은 소문자로).

```sql
insert into private.login_allowlist (email, family)
values ('<추가할 구글 이메일>', 'jiyul')
on conflict (email) do update set family = excluded.family;
```

그다음 그 사람이 앱에서 "Google로 로그인"을 누르면 가입되고 가족 표시가 붙습니다.

이미 가입은 됐는데 family 가 비어 있는 계정(허용 목록에 넣기 전에 가입이 시도된 경우 등)은 다음으로 붙입니다.

```sql
update auth.users
set raw_app_meta_data = raw_app_meta_data || '{"family":"jiyul"}'::jsonb
where id = '<사용자 id>';
```

그 기기에서 한 번 잠그고 다시 로그인해야 반영됩니다.

허용을 거두려면 목록에서 지우고, 이미 가입된 계정은 막아 둡니다(지우지 않고 되돌릴 수 있게).

```sql
delete from private.login_allowlist where email = '<이메일>';
update auth.users set banned_until = '2999-12-31' where id = '<사용자 id>';
-- 되돌리기: update auth.users set banned_until = null where id = '<사용자 id>';
```

## 3. PIN 로그인을 되살리는 방법

구글 로그인을 도저히 쓸 수 없을 때의 비상 수단입니다.

1. 앱과 관리자 화면 되돌리기
   - 이 저장소에서 "Remove PIN login" 커밋을 찾아 되돌립니다: `git log --oneline --grep "Remove PIN login"` 후 `git revert <커밋>` 하고 main에 push 합니다. GitHub Pages에 몇 분 뒤 반영됩니다.
   - 되돌리면 `supabase/functions/pin-login/index.ts` 소스도 돌아옵니다.
2. pin-login 함수 다시 배포
   - 지금 배포된 pin-login 은 410만 돌려주는 빈 함수입니다. 1번에서 돌아온 소스로 다시 배포합니다.
   - `supabase functions deploy pin-login --no-verify-jwt` (JWT 검사 끔. 공개 키로 부르는 함수입니다.)
   - 필요한 시크릿(Edge Functions > Secrets): `FAMILY_PIN`(숫자 4자리). `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`, `SUPABASE_ANON_KEY`는 Supabase가 자동으로 넣어 줍니다.
   - 함수가 쓰는 표 `public.pin_attempts`(시도 기록), `public.app_secrets`(가족 계정 비밀번호 보관)는 지우지 않고 남겨 두었습니다.
3. 예전 공유 가족 계정 풀기
   - PIN 로그인은 이메일 방식으로 만든 공유 가족 계정 하나로 들어갑니다. 2026-12-15에 이 계정은 지우지 않고 `banned_until`로 막아 두었습니다. 다시 쓰려면 풀어야 합니다.

```sql
-- 먼저 확인: provider 가 email 인 계정이 공유 가족 계정입니다(구글 계정은 provider 가 google).
select id, email, raw_app_meta_data->>'provider' as provider, banned_until from auth.users order by created_at;

update auth.users set banned_until = null
where id = '<공유 가족 계정 id>' and raw_app_meta_data->>'provider' = 'email';
```

## 4. 정리하지 않고 남겨 둔 것

- Edge Function `pin-login`(410만 돌려줌), `private-upload`(410만 돌려줌): 대시보드 Edge Functions에서 지워도 됩니다. 지우면 3번의 복구는 새로 배포하면 됩니다.
- 시크릿 `FAMILY_PIN`: PIN을 되살릴 계획이 없으면 Edge Functions > Secrets에서 지워도 됩니다.
- 표 `public.pin_attempts`, `public.app_secrets`, 막아 둔 공유 가족 계정: 복구용으로 남겨 두었습니다.
