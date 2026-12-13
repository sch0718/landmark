import { HttpError } from '@sch0718/firebase-session/worker';
import {
  decodeItem,
  isDeleted,
  itemKey,
  ITEM_KINDS,
  ITEM_DOC_MAX_CHARS,
  lastTouched,
  stableStringify,
  tripRefs,
  type AnyItem,
  type ItemKind,
} from '../../domain/library-sync/items';
import { keepMissingFields, mergeItem } from '../../domain/library-sync/merge';
import type { Trip } from '../../schema/trip';
import type { MeetDb } from '../meet/db';
import type { SyncUser } from './auth';
export const TOMBSTONE_KEEP_MS = 90 * 24 * 60 * 60 * 1000;
export const PURGE_INTERVAL_MS = 24 * 60 * 60 * 1000;
export const PULL_MAX_LIMIT = 500;
export const PUSH_MAX_ITEMS = 100;
export const PUSH_MAX_BYTES = 1_000_000;
export const CLOCK_SKEW_MS = 10 * 60 * 1000;
export const DEVICE_TOUCH_MS = 60 * 60 * 1000;
// 공개 뒤 한 사람이 무료 D1(500MB)을 독차지하지 못하게 하는 사용자별 상한(묘비 포함, doc UTF-8 바이트).
// 2026-11-03 운영자 실측 3,420항목·1.95MB의 약 1.5배·2.6배.
export const LIBRARY_QUOTA = { items: 5000, bytes: 5_000_000 } as const;
export const DEVICE_MAX = 20;
export const TOMBSTONE_GROWTH_BYTES = 64;
export const ACCOUNT_DATA_TABLES: string[] = [
  'library_items',
  'library_devices',
  'library_state',
  'library_backup_parts',
  'library_backups',
  'agent_inbox',
  'agent_tokens',
  'agent_changes',
];
export type MeReply = {
  userId: string;
  provider: SyncUser['provider'];
  account: string;
  library: { rev: number; items: number; live: number };
  devices: { deviceId: string; sessionId: string; lastSyncAt: number }[];
};
export async function readMe(db: MeetDb, user: SyncUser): Promise<MeReply> {
  const state = await db
    .prepare('SELECT rev FROM library_state WHERE user_id = ?')
    .bind(user.userId)
    .first<{ rev: number }>();
  const counts = await db
    .prepare(
      'SELECT count(*) AS items, coalesce(sum(deleted = 0), 0) AS live FROM library_items WHERE user_id = ?',
    )
    .bind(user.userId)
    .first<{ items: number; live: number }>();
  const devices = await db
    .prepare(
      'SELECT device_id AS deviceId, session_id AS sessionId, last_sync_at AS lastSyncAt FROM library_devices WHERE user_id = ?',
    )
    .bind(user.userId)
    .all<MeReply['devices'][number]>();
  return {
    userId: user.userId,
    provider: user.provider,
    account: user.account,
    library: { rev: state?.rev ?? 0, items: counts?.items ?? 0, live: counts?.live ?? 0 },
    devices: devices.results,
  };
}
export type PullQuery = { since: number; after: string; limit: number; deviceId: string | null };
function invalid(path: string): never {
  throw new HttpError(422, 'invalid', { path });
}
const isRecord = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === 'object' && !Array.isArray(v);
const integer = (v: unknown): v is number =>
  typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
export const idPattern = /^[A-Za-z0-9]{1,64}$/;
const devicePattern = /^[a-z0-9]{16}$/;
export function parsePullQuery(url: URL): PullQuery {
  const q = url.searchParams;
  for (const key of q.keys())
    if (!['since', 'after', 'limit', 'device'].includes(key) || q.getAll(key).length !== 1)
      invalid(key);
  const number = (key: string, fallback: number) => {
    const raw = q.get(key);
    if (raw !== null && !/^\d+$/.test(raw)) invalid(key);
    const n = raw === null ? fallback : Number(raw);
    if (!integer(n)) invalid(key);
    return n;
  };
  const since = number('since', 0);
  const limit = number('limit', PULL_MAX_LIMIT);
  if (limit < 1 || limit > PULL_MAX_LIMIT) invalid('limit');
  const after = q.get('after') ?? '';
  if (after && !/^(label|place|folder|trip|meeting):[A-Za-z0-9]{1,64}$/.test(after))
    invalid('after');
  const deviceId = q.get('device');
  if (deviceId !== null && !devicePattern.test(deviceId)) invalid('device');
  return { since, after, limit, deviceId };
}
type StateRow = { rev: number; purged_rev: number; purged_at: number };
type ItemRow = { kind: ItemKind; id: string; rev: number; deleted: number; doc: string };
export async function pullChanges(
  db: MeetDb,
  user: Pick<SyncUser, 'userId'> & Partial<Pick<SyncUser, 'sessionId'>>,
  q: PullQuery,
  now: number,
): Promise<{ body: string; purgedAt: number } | { resync: number }> {
  // 기기 등록은 동기화 세션이 있을 때만 한다(에이전트 읽기는 기기를 만들지 않는다).
  if (q.deviceId !== null && !user.sessionId) invalid('device');
  const state = await db
    .prepare('SELECT rev, purged_rev, purged_at FROM library_state WHERE user_id = ?')
    .bind(user.userId)
    .first<StateRow>();
  if (q.since > 0 && q.since < (state?.purged_rev ?? 0)) return { resync: state!.purged_rev };
  const rows = state
    ? (
        await db
          .prepare(
            "SELECT kind, item_id AS id, rev, deleted, doc FROM library_items WHERE user_id = ?1 AND (rev > ?2 OR (rev = ?2 AND (kind || ':' || item_id) > ?3)) ORDER BY rev, kind || ':' || item_id LIMIT ?4",
          )
          .bind(user.userId, q.since, q.after, q.limit + 1)
          .all<ItemRow>()
      ).results
    : [];
  const more = rows.length > q.limit;
  const items = rows.slice(0, q.limit);
  const last = items.at(-1);
  const next = last
    ? { rev: last.rev, key: itemKey(last.kind, last.id) }
    : { rev: q.since, key: q.after };
  if (state && !more && q.deviceId && user.sessionId)
    await db
      .prepare(
        `INSERT INTO library_devices (user_id, device_id, session_id, last_rev, last_sync_at, created_at) SELECT ?1, ?2, ?3, ?4, ?5, ?5 WHERE (SELECT count(*) FROM library_devices WHERE user_id = ?1) < ${DEVICE_MAX} OR EXISTS (SELECT 1 FROM library_devices WHERE user_id = ?1 AND device_id = ?2) ON CONFLICT(user_id, device_id) DO UPDATE SET session_id = excluded.session_id, last_rev = excluded.last_rev, last_sync_at = excluded.last_sync_at WHERE library_devices.session_id <> excluded.session_id OR library_devices.last_sync_at <= excluded.last_sync_at - ${DEVICE_TOUCH_MS}`,
      )
      .bind(user.userId, q.deviceId, user.sessionId, next.rev, now)
      .run();
  const docs = items
    .map(
      (r) =>
        '{"kind":' +
        JSON.stringify(r.kind) +
        ',"id":' +
        JSON.stringify(r.id) +
        ',"rev":' +
        r.rev +
        ',"deleted":' +
        (r.deleted === 1) +
        ',"doc":' +
        r.doc +
        '}',
    )
    .join(',');
  return {
    body:
      '{"rev":' +
      (state?.rev ?? 0) +
      ',"purgedRev":' +
      (state?.purged_rev ?? 0) +
      ',"more":' +
      more +
      ',"next":' +
      JSON.stringify(next) +
      ',"items":[' +
      docs +
      ']}',
    purgedAt: state?.purged_at ?? now,
  };
}
export type PushItem = {
  kind: ItemKind;
  id: string;
  baseRev: number;
  baseDeleted: boolean | null;
  doc: unknown;
};
export type PushBody = { v: 1; deviceId: string; items: PushItem[] };
export function parsePushBody(value: unknown): PushBody {
  if (!isRecord(value)) invalid('');
  if (Object.keys(value).some((k) => !['v', 'deviceId', 'items'].includes(k))) invalid('');
  if (value.v !== 1) invalid('v');
  if (typeof value.deviceId !== 'string' || !devicePattern.test(value.deviceId))
    invalid('deviceId');
  if (!Array.isArray(value.items) || value.items.length < 1 || value.items.length > PUSH_MAX_ITEMS)
    invalid('items');
  const seen = new Set<string>();
  for (const [i, v] of (value.items as unknown[]).entries()) {
    const path = `items.${i}`;
    if (!isRecord(v)) invalid(path);
    if (Object.keys(v).some((k) => !['kind', 'id', 'baseRev', 'baseDeleted', 'doc'].includes(k)))
      invalid(path);
    if (!ITEM_KINDS.includes(v.kind as ItemKind)) invalid(path + '.kind');
    if (typeof v.id !== 'string' || !idPattern.test(v.id)) invalid(path + '.id');
    if (!integer(v.baseRev)) invalid(path + '.baseRev');
    if (v.baseDeleted !== null && typeof v.baseDeleted !== 'boolean')
      invalid(path + '.baseDeleted');
    if (!Object.hasOwn(v, 'doc')) invalid(path + '.doc');
    const key = `${v.kind}:${v.id}`;
    if (seen.has(key)) invalid(path);
    seen.add(key);
  }
  return value as unknown as PushBody;
}
export type PushReply = {
  rev: number;
  results: { kind: ItemKind; id: string; rev: number; doc?: unknown }[];
  rejected: { kind: ItemKind; id: string; reason: 'invalid' | 'too-large' | 'clock' }[];
  /** `noMerge`일 때만 싣는다. 저장된 rev가 `baseRev`와 달라 쓰지 않은 항목과 현재 문서(행이 없으면 `null`). */
  conflicts?: { kind: ItemKind; id: string; rev: number; doc: unknown }[];
};
const utf8Bytes = (text: string) => new TextEncoder().encode(text).byteLength;
export async function pushItems(
  db: MeetDb,
  user: Pick<SyncUser, 'userId'>,
  body: PushBody,
  now: number,
  quota: { items: number; bytes: number } = LIBRARY_QUOTA,
  // noMerge: 저장된 rev가 baseRev(없는 행은 0)와 다르면 병합하지 않고 conflict로 돌려준다(AI 편집).
  opts: { noMerge?: boolean } = {},
): Promise<PushReply> {
  const accepted: { item: PushItem; doc: AnyItem; text: string }[] = [];
  const rejected: PushReply['rejected'] = [];
  for (const item of body.items) {
    const decoded = decodeItem(item.kind, item.id, item.doc);
    const reason = !decoded.ok
      ? decoded.reason
      : Date.parse(lastTouched(decoded.doc)) > now + CLOCK_SKEW_MS
        ? 'clock'
        : null;
    if (reason) {
      rejected.push({ kind: item.kind, id: item.id, reason });
      continue;
    }
    const doc = (decoded as { ok: true; doc: AnyItem }).doc;
    accepted.push({ item, doc, text: stableStringify(doc) });
  }
  // noMerge에서 앞 시도에 이미 끝난 항목. 기본 병합 방식에서는 늘 비어 있다.
  const settled = {
    results: [] as PushReply['results'],
    tooLarge: [] as PushReply['rejected'],
    conflicts: [] as NonNullable<PushReply['conflicts']>,
  };
  let pending = accepted;
  for (let attempt = 0; attempt < 3; attempt++) {
    const state = await db
      .prepare('SELECT rev FROM library_state WHERE user_id = ?')
      .bind(user.userId)
      .first<{ rev: number }>();
    const r0 = state?.rev ?? 0;
    const rows = pending.length
      ? (
          await db
            .prepare(
              // 행 값 IN이라 기본 키(user_id, kind, item_id)로 찾는다(사용자 행 전체를 훑지 않음).
              "SELECT kind, item_id AS id, rev, deleted, doc FROM library_items WHERE user_id = ?1 AND (kind, item_id) IN (SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]') FROM json_each(?2))",
            )
            .bind(user.userId, JSON.stringify(pending.map((a) => [a.item.kind, a.item.id])))
            .all<ItemRow>()
        ).results
      : [];
    const byKey = new Map(rows.map((r) => [itemKey(r.kind, r.id), r]));
    if (opts.noMerge)
      pending = pending.filter((a) => {
        const stored = byKey.get(itemKey(a.item.kind, a.item.id));
        if ((stored?.rev ?? 0) === a.item.baseRev) return true;
        settled.conflicts.push({
          kind: a.item.kind,
          id: a.item.id,
          rev: stored?.rev ?? 0,
          doc: stored ? JSON.parse(stored.doc) : null,
        });
        return false;
      });
    const evaluated = pending.map((a) => {
      const stored = byKey.get(itemKey(a.item.kind, a.item.id));
      const doc = !stored
        ? a.doc
        : stored.rev === a.item.baseRev
          ? keepMissingFields(a.item.kind, JSON.parse(stored.doc) as AnyItem, a.doc)
          : mergeItem(a.item.kind, JSON.parse(stored.doc) as AnyItem, a.doc, {
              baseDeleted: a.item.baseDeleted ?? undefined,
            }).doc;
      const text = stableStringify(doc);
      return {
        ...a,
        stored,
        result: doc,
        resultText: text,
        changed: !stored || text !== stored.doc,
      };
    });
    const tooLarge = new Set(evaluated.filter((e) => e.resultText.length > ITEM_DOC_MAX_CHARS));
    const deltas = evaluated
      .filter((e) => e.changed && !tooLarge.has(e))
      .map((e) => {
        const bytes = utf8Bytes(e.resultText) - (e.stored ? utf8Bytes(e.stored.doc) : 0);
        // 있던 항목을 막 지우면 deletedAt 시각만큼 커지므로 그만큼은 상한과 상관없이 받는다.
        const deleting = e.stored?.deleted === 0 && isDeleted(e.result);
        return {
          e,
          items: e.stored ? 0 : 1,
          bytes,
          growth: bytes - (deleting ? TOMBSTONE_GROWTH_BYTES : 0),
        };
      });
    const grows = deltas.filter((g) => g.items > 0 || g.growth > 0);
    if (grows.length) {
      const used = await db
        .prepare(
          'SELECT count(*) AS items, coalesce(sum(length(CAST(doc AS BLOB))), 0) AS bytes FROM library_items WHERE user_id = ?',
        )
        .bind(user.userId)
        .first<{ items: number; bytes: number }>();
      let items = used?.items ?? 0;
      // 늘 받는 쪽(줄어드는 수정·막 지운 묘비)의 실제 증감을 먼저 반영하고, 늘어나는 항목은 상한 안에 드는 것까지만 받는다.
      // 개수 상한은 행을 더할 때만 본다.
      let bytes =
        (used?.bytes ?? 0) +
        deltas.filter((g) => !grows.includes(g)).reduce((sum, g) => sum + g.bytes, 0);
      for (const g of grows) {
        if (
          (g.items > 0 && items + g.items > quota.items) ||
          (g.growth > 0 && bytes + g.bytes > quota.bytes)
        )
          tooLarge.add(g.e);
        else {
          items += g.items;
          bytes += g.bytes;
        }
      }
    }
    const kept = evaluated.filter((e) => !tooLarge.has(e));
    const changed = kept.filter((e) => e.changed);
    let rev = r0;
    if (changed.length) {
      const data = changed.map((e) => ({
        kind: e.item.kind,
        id: e.item.id,
        doc: e.resultText,
        deleted: isDeleted(e.result) ? 1 : 0,
        deletedAt: isDeleted(e.result) ? now : null,
        refs: e.item.kind === 'trip' ? ',' + tripRefs(e.result as Trip).join(',') + ',' : null,
      }));
      const batch = (await db.batch([
        db
          .prepare(
            'INSERT INTO library_state (user_id, rev, purged_rev, purged_at, created_at, updated_at) VALUES (?1, 1, 0, 0, ?2, ?2) ON CONFLICT(user_id) DO UPDATE SET rev = library_state.rev + 1, updated_at = excluded.updated_at',
          )
          .bind(user.userId, now),
        db
          .prepare(
            `INSERT INTO library_items (user_id, kind, item_id, rev, doc, deleted, deleted_at, refs, device_id, updated_at) SELECT ?1, json_extract(value, '$.kind'), json_extract(value, '$.id'), (SELECT rev FROM library_state WHERE user_id = ?1), json_extract(value, '$.doc'), json_extract(value, '$.deleted'), json_extract(value, '$.deletedAt'), json_extract(value, '$.refs'), ?2, ?3 FROM json_each(?4) WHERE true ON CONFLICT(user_id, kind, item_id) DO UPDATE SET rev = excluded.rev, doc = excluded.doc, deleted = excluded.deleted, deleted_at = CASE WHEN excluded.deleted = 0 THEN NULL WHEN library_items.deleted = 1 THEN library_items.deleted_at ELSE excluded.deleted_at END, refs = excluded.refs, device_id = excluded.device_id, updated_at = excluded.updated_at WHERE library_items.rev <= ?5${
              // noMerge는 쓴 행의 키를 같은 문장에서 받는다(배치 뒤 다시 읽으면 다른 기기 변경과 섞인다).
              opts.noMerge ? ' RETURNING kind, item_id AS id' : ''
            }`,
          )
          .bind(user.userId, body.deviceId, now, JSON.stringify(data), r0),
        db.prepare('SELECT rev FROM library_state WHERE user_id = ?').bind(user.userId),
      ])) as {
        meta: { changes: number };
        results: { rev?: number; kind?: ItemKind; id?: string }[];
      }[];
      const writtenRows = opts.noMerge
        ? (batch[1]!.results as { kind: ItemKind; id: string }[])
        : null;
      if ((writtenRows?.length ?? batch[1]!.meta.changes) < changed.length) {
        if (!writtenRows) continue;
        // RETURNING으로 받은 행만 이번에 쓴 것이다. 나머지는 읽은 뒤 다른 기기가 바꿨으니
        // 다음 시도에서 원래 baseRev로 다시 검사한다(병합하지 않는다).
        const wrote = batch[2]!.results[0]!.rev!;
        const written = new Set(writtenRows.map((r) => itemKey(r.kind, r.id)));
        const lost = changed.filter((e) => !written.has(itemKey(e.item.kind, e.item.id)));
        settled.results.push(
          ...kept
            .filter((e) => !lost.includes(e))
            .map((e) => ({
              kind: e.item.kind,
              id: e.item.id,
              rev: e.changed ? wrote : e.stored!.rev,
            })),
        );
        settled.tooLarge.push(
          ...[...tooLarge].map((e) => ({
            kind: e.item.kind,
            id: e.item.id,
            reason: 'too-large' as const,
          })),
        );
        pending = lost.map(({ item, doc, text }) => ({ item, doc, text }));
        continue;
      }
      rev = batch[2]!.results[0]!.rev!;
    }
    return {
      rev,
      ...(opts.noMerge ? { conflicts: settled.conflicts } : {}),
      rejected: [
        ...rejected,
        ...settled.tooLarge,
        ...[...tooLarge].map((e) => ({
          kind: e.item.kind,
          id: e.item.id,
          reason: 'too-large' as const,
        })),
      ],
      results: [
        ...settled.results,
        ...kept.map((e) => ({
          kind: e.item.kind,
          id: e.item.id,
          rev: e.changed ? rev : e.stored!.rev,
          ...(e.resultText !== e.text ? { doc: e.result } : {}),
        })),
      ],
    };
  }
  throw new HttpError(409, 'busy');
}
export async function purgeTombstones(db: MeetDb, userId: string, now: number): Promise<number> {
  const rows = (
    await db
      .prepare(
        "SELECT i.kind, i.item_id AS id, i.rev FROM library_items i WHERE i.user_id = ?1 AND i.deleted = 1 AND i.deleted_at <= ?2 AND NOT (i.kind = 'place' AND EXISTS (SELECT 1 FROM library_items t WHERE t.user_id = ?1 AND t.kind = 'trip' AND instr(t.refs, ',' || i.item_id || ',') > 0)) ORDER BY i.deleted_at LIMIT 500",
      )
      .bind(userId, now - TOMBSTONE_KEEP_MS)
      .all<{ kind: ItemKind; id: string; rev: number }>()
  ).results;
  const keys = JSON.stringify(rows.map((r) => itemKey(r.kind, r.id)));
  // 읽기와 정리 사이에 복원되거나 여행에서 참조된 행은 같은 배치 안에서 다시 거른다.
  const predicate = `i.user_id = ?1 AND (i.kind || ':' || i.item_id) IN (SELECT value FROM json_each(?2))
    AND i.deleted = 1 AND i.deleted_at <= ?3
    AND NOT (i.kind = 'place' AND EXISTS (SELECT 1 FROM library_items t
      WHERE t.user_id = ?1 AND t.kind = 'trip' AND instr(t.refs, ',' || i.item_id || ',') > 0))`;
  const results = (await db.batch([
    db
      .prepare(
        `UPDATE library_state SET purged_rev = max(purged_rev,
      coalesce((SELECT max(i.rev) FROM library_items i WHERE ${predicate}), 0)),
      purged_at = ?4 WHERE user_id = ?1`,
      )
      .bind(userId, keys, now - TOMBSTONE_KEEP_MS, now),
    db
      .prepare(`DELETE FROM library_items AS i WHERE ${predicate}`)
      .bind(userId, keys, now - TOMBSTONE_KEEP_MS),
  ])) as { meta: { changes: number } }[];
  return results[1]!.meta.changes;
}
export async function deleteAccountData(db: MeetDb, userId: string): Promise<void> {
  await db.batch([
    ...ACCOUNT_DATA_TABLES.map((table) =>
      db.prepare(`DELETE FROM ${table} WHERE user_id = ?`).bind(userId),
    ),
    db.prepare('DELETE FROM sessions WHERE user_id = ?').bind(userId),
    db.prepare('DELETE FROM users WHERE id = ?').bind(userId),
  ]);
}
