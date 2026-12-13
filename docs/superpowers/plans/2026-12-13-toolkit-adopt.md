# toolkit 공용 코드로 바꾸기 (설계·계획)

전제: 소수 지인용, 무료 운영. 목표는 toolkit에 이미 있는 코드의 로컬 사본을 지우는 것. 패키지를 다시 감싸지 않는다. 동기화 데이터 형식은 바꾸지 않는다.

## 1. `@sch0718/firebase-session` 0.5.0 → 0.7.0

`yarn add --exact @sch0718/firebase-session@0.7.0`. `socialProfile`은 켜지 않으므로 마이그레이션 0003은 필요 없다. 0.6부터 소셜 로그인 응답 `user`에 표시용 `name`·`unverifiedEmail`이 붙을 수 있고, 네이버는 토큰에 그 값이 없으면 프로필 API(`nid/me`)를 한 번 더 부른다(3초 제한, 실패해도 로그인됨). 클라이언트는 `sessionId`만 읽고 저장도 하지 않으므로 받아들인다.

- `src/server/library-sync/http.ts`: `SyncHttpError`, `syncJson`, `syncError`, `isLocalRequest`를 지운다. `isSyncOrigin`만 남긴다.
  - `SyncHttpError` → `HttpError`(`@sch0718/firebase-session/worker`, 같은 생성자).
  - `syncJson` → `json`(같은 worker 진입점). `Cache-Control`이 `private, no-store` → `no-store`로 바뀐다(`/api/sync`·에이전트 API의 `syncJson`·`syncError`를 거치는 정상·오류 응답 전부). 개인 응답이라 둘 다 어디에도 저장되지 않으므로 그대로 받아들인다.
    - 한 API 안에서 헤더가 갈리지 않도록 헤더를 직접 넣는 곳도 `no-store`로 맞춘다: `library-sync/router.ts`의 변경 내려받기(67줄)·세션 응답(185줄), `library-sync/backup.ts` 백업 내려받기(349줄), `agent/router.ts` 변경 내려받기(153줄).
    - 시험: `tests/unit/server/sync-library.test.ts` 394·399·581줄, `sync-auth.test.ts` 135줄의 기대값을 `no-store`로 고친다.
    - 문서: `docs/development.md` 281·379·544줄의 `private, no-store`를 `no-store`로 고친다(4단계). 지난 설계 문서(`specs/2026-10-29-library-sync-design.md`)는 기록이라 두고, 다른 API(`src/server/http.ts`, meet·trip-collab·trip-live)는 패키지와 무관하므로 `private, no-store`를 유지한다.
  - `syncError(e) ?? syncJson(500, {error:'internal'})` → `errorResponse(e)`. 상태 코드·본문은 같다(HttpError → 그 상태, `CertsUnavailableError` → 503, 그 밖 → 500 `internal`). `log` 인자는 넘기지 않는다(지금도 남기지 않음).
  - 시험 `agent-tokens.test.ts`·`agent-inbox.test.ts`의 `syncError` import·호출도 `errorResponse`로 바꾸고 상태·본문 검증은 그대로 둔다.
  - `src/server/agent/router.ts`의 catch: `response = errorResponse(error)` 뒤 `response.status === 500`일 때만 지금의 `diagnostic`(오류 이름·D1 코드)을 만든다. `ApiError` 두 분기는 그대로.
  - `isLocalRequest` → `@sch0718/firebase-session/testing`의 것(같은 호스트 목록). `auth.ts`는 이미 `/testing`을 import한다.
  - `limits.ts`도 `HttpError`를 쓰므로 `router.ts`의 `beforeCreate`에서 오류를 다시 감싸는 try/catch를 걷고 `beforeCreate: () => consumeLoginLimit(ctx, deps.now())`만 둔다.
- `src/server/library-sync/env.ts`: `SyncDeps` 타입과 `productionDeps()`를 지운다. 쓰는 곳은 `SessionDeps`·`defaultDeps()`로 바꾼다(`functions/api/sync`, `functions/api/agent`, 시험). `defaultDeps().fetch`가 이미 전역 fetch를 감싸므로 workerd `Illegal invocation`이 나지 않는다.
- `src/server/library-sync/auth.ts` `sessionAuthFor`: DB 검사(`HttpError(503,'config')`)는 남기고, 검사 뒤 지금의 `env.DB as unknown as D1Database` 단언(`auth.ts:74`)을 `DB` 필드에만 적용해 `sessionAuthFromEnv({ ...env, DB: env.DB as unknown as D1Database }, deps, { redirectUris, fake, sessionHeader, defaultLabel, isAllowed })`로 바꾼다. `SyncEnv.DB`는 `MeetDb | undefined`라 단언 없이는 패키지의 `DB: D1Database`에 타입이 맞지 않는다. `fake`는 가짜 로그인이 켜졌을 때만 `{ keys, fetch, clientIds: FAKE_CLIENT_IDS, clientSecret: FAKE_CLIENT_SECRET }`를 넘기고, 꺼졌으면 옵션을 생략한다(`null`은 타입이 맞지 않음).
  - 공개 판정 `allowListOpen(env)`은 지금처럼 원본 `ctx.env`로 계산해 참일 때만 `isAllowed: () => true`를 넘긴다.
  - 차이: toolkit은 `FIREBASE_PROJECT_ID`·`ALLOWED_EMAILS`를 trim하고 빈 `ALLOWED_EMAILS`를 `undefined`로 본다. 그래도 `parseAllowList(undefined)`가 빈 목록이고 `allowListOpen`은 원본 `''`를 보므로 `ALLOWED_EMAILS=''`은 지금처럼 모두 거절된다(동작 차이 없음).
- `src/server/handler.ts`의 `globalFetch`는 **남긴다**. 동기화 밖의 지도·검색 함수 7곳이 쓰고, 이를 위해 그 함수들에 firebase-session을 끌어오는 것은 오히려 크다. 동기화 쪽 `env.ts`의 import만 없어진다.

## 2. 오픈소스 고지 — 바꾸지 않는다

`writeNotices`는 `pnpm licenses list`를 부르는데 이 저장소는 yarn 1이라 `pnpm`이 「packageManager가 yarn」이라며 거절한다(직접 확인). 고지 형식(`Source`, 지도 저작권 문단)과 CI `--check`도 없다. 지금 스크립트를 유지하고 `landmark-notes.md`에 toolkit 쪽 제안(의존성 목록 수집을 주입받기, check 모드)을 남긴다.

## 3. 도움말 생성 → `@sch0718/motion-kit` 0.2.0 `helpDocs`

`yarn add --dev --exact @sch0718/motion-kit@0.2.0`.

- `scripts/motion/help.mjs`의 `renderHelpMarkdown`·`renderHelpIndex`·`renderHelpContent`와 그것만 쓰는 `picture`를 지운다. `plain`은 `renderHelp`(SVG 단계 문구·소개·설명)도 쓰므로 남긴다.
- `scripts/build-motion.mjs`에서 `const docs = helpDocs({ appName: '랜드마크', cmd: 'yarn build:motion' })`로 `docs.markdown`·`docs.index`·`docs.content`를 쓴다. 팁에 `](../` 링크가 없으므로 `docsBase`는 넘기지 않는다.
- 생성물 차이: 도움말 글·목차에 「이 파일은 yarn build:motion으로 생성합니다」 주석 한 줄, 목차 끝 문장이 「그림과 글, 앱 도움말 문구는…」으로 바뀐다. 앱 도움말 데이터(`help-content.ts`)는 같아야 한다. `yarn build:motion` 전후 diff로 확인한다.

## 순서와 검증

1. 패키지 두 개 올리기 → `yarn build:notices`(고지 갱신).
2. 1번 코드 바꾸기 → `yarn typecheck && yarn test`(동기화·에이전트 시험의 `Cache-Control` 기대값 `private, no-store` → `no-store`, 위 목록대로).
3. 3번 → `yarn build:motion` 후 `git diff docs/help docs/readme public/help/img src/sections/help`로 차이가 위에 적은 것뿐인지 확인.
4. 문서: `docs/development.md`의 공용 패키지 표 버전, 바뀐 함수 이름 언급, 동기화·에이전트 API의 `Cache-Control`(281·379·544줄)을 고친다. README·AGENTS·convention·앱 도움말은 대조만 하고 틀린 곳만.
5. `yarn lint`, `node scripts/build-notices.mjs --check`(CI가 따로 돌림), `yarn build:ci` 전후 size 기록(서버 코드라 첫 로딩 JS는 변화 없을 것으로 예상).
6. 사람 확인: 배포 뒤 workerd에서 실제 로그인·세션 목록(시험은 Node 서버라 workerd 진입점을 덮지 않음).
