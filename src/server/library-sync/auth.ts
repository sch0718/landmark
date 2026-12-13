import {
  HttpError,
  parseRedirectUris,
  publicSessionId,
  sessionAuthFromEnv,
  type D1Database,
  type SessionAuth,
  type SessionDeps,
} from '@sch0718/firebase-session/worker';
import type { SyncContext } from './env';
import {
  createFakeSocial,
  FAKE_CLIENT_IDS,
  FAKE_CLIENT_SECRET,
  isLocalRequest,
} from '@sch0718/firebase-session/testing';
export const SYNC_SESSION_HEADER = 'X-Landmark-Session';
export type SyncUser = {
  userId: string;
  sessionHash: string;
  sessionId: string;
  provider: 'google' | 'kakao' | 'naver';
  account: string;
};
export function devFakeEnabled(ctx: SyncContext): boolean {
  return isLocalRequest(ctx.request) && ctx.env.SYNC_DEV_FAKE_SOCIAL === '1';
}
export function fakeSocial(now: () => number) {
  return createFakeSocial({
    basePath: '/api/sync/dev/fake-social',
    defaultSub: 'dev-me',
    approveResponse: 'refresh',
    now,
  });
}
export function redirectUrisFor(ctx: SyncContext): string[] {
  return parseRedirectUris(
    ctx.env.SYNC_REDIRECT_URIS ?? [new URL(ctx.request.url).origin + '/auth/callback'],
  );
}
/** 허용 목록 변수가 둘 다 정의되지 않았으면 모든 계정을 허용한다. */
export function allowListOpen(env: SyncContext['env']): boolean {
  return env.ALLOWED_EMAILS === undefined && env.ALLOWED_ACCOUNTS === undefined;
}
export function providerStatus(ctx: SyncContext) {
  const devFake = devFakeEnabled(ctx);
  return {
    google: !!ctx.env.FIREBASE_PROJECT_ID,
    kakao: devFake || !!ctx.env.KAKAO_CLIENT_ID,
    naver: devFake || !!(ctx.env.NAVER_CLIENT_ID && ctx.env.NAVER_CLIENT_SECRET),
    devFake,
  };
}
export function sessionAuthFor(ctx: SyncContext, deps: SessionDeps): SessionAuth {
  const env = ctx.env;
  if (!env.DB) throw new HttpError(503, 'config');
  const fake = devFakeEnabled(ctx) ? fakeSocial(deps.now) : undefined;
  return sessionAuthFromEnv({ ...env, DB: env.DB as unknown as D1Database }, deps, {
    redirectUris: redirectUrisFor(ctx),
    ...(fake
      ? {
          fake: {
            keys: fake.keys,
            fetch: fake.fetch,
            clientIds: FAKE_CLIENT_IDS,
            clientSecret: FAKE_CLIENT_SECRET,
          },
        }
      : {}),
    sessionHeader: SYNC_SESSION_HEADER,
    defaultLabel: '이름 없는 기기',
    ...(allowListOpen(env) ? { isAllowed: () => true } : {}),
  });
}
export async function requireSyncUser(ctx: SyncContext, deps: SessionDeps): Promise<SyncUser> {
  const auth = await sessionAuthFor(ctx, deps).authenticate(ctx.request);
  const provider = auth.user.provider ?? 'google';
  return {
    userId: auth.userId,
    sessionHash: auth.sessionHash,
    sessionId: publicSessionId(auth.sessionHash),
    provider,
    account: provider === 'google' ? auth.user.email : auth.user.sub,
  };
}
