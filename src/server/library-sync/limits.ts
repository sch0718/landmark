import { isLocalRequest } from '@sch0718/firebase-session/testing';
import { HttpError } from '@sch0718/firebase-session/worker';
import type { MeetDb } from '../meet/db';
import { hashIp } from '../meet/tokens';
import type { SyncContext } from './env';
// 2026-11-03 운영자 실측 하루 최대 push 35·pull 9회. 상한 검사가 push마다 사용자 행을 세므로
// 한 사람이 D1 무료 읽기(하루 500만 행)를 다 쓰지 못하게 낮췄다(최대 약 500×5,000 + 2,000×501행).
export const SYNC_LIMITS = { login: 60, pull: 2000, push: 500, items: 5000 } as const;
export function counterKey(action: string, subject: string, now: number): string {
  return `${action}:${subject}:${new Date(now).toISOString().slice(0, 10)}`;
}
export async function consumeCounter(
  db: MeetDb,
  key: string,
  amount: number,
  max: number,
): Promise<boolean> {
  const row = await db
    .prepare(
      'INSERT INTO rate_counters (key, count) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET count = count + excluded.count RETURNING count',
    )
    .bind(key, amount)
    .first<{ count: number }>();
  if (!row) throw new Error('일 한도 카운터를 읽지 못함');
  return row.count <= max;
}
export async function requireCounter(
  db: MeetDb,
  action: string,
  subject: string,
  now: number,
  max: number,
  amount = 1,
): Promise<void> {
  if (!(await consumeCounter(db, counterKey(action, subject, now), amount, max)))
    throw new HttpError(429, 'rate-limited');
}
export async function consumeLoginLimit(ctx: SyncContext, now: number): Promise<void> {
  const salt = ctx.env.IP_HASH_SALT ?? (isLocalRequest(ctx.request) ? 'dev-salt' : null);
  if (!salt || !ctx.env.DB) throw new HttpError(503, 'config');
  const hash = await hashIp(ctx.request.headers.get('CF-Connecting-IP') ?? 'local', salt);
  if (
    !(await consumeCounter(ctx.env.DB, counterKey('sync-login', hash, now), 1, SYNC_LIMITS.login))
  )
    throw new HttpError(429, 'rate-limited');
}
