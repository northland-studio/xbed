import { z } from 'zod';
import type { AppContext } from '../app.js';
import type { MatchRow, ServerRow } from '../db/models.js';
import { errors } from './errors.js';
import { matchSeasonByStartAt } from './season.js';

export const LIFECYCLE_EVENT_TYPES = [
  'match.started',
  'participant.joined',
  'participant.left',
  'match.finished',
  'match.abnormal',
] as const;

export type LifecycleEventType = (typeof LIFECYCLE_EVENT_TYPES)[number];

export const lifecycleEventSchema = z
  .object({
    eventId: z.string().trim().min(8).max(128),
    type: z.enum(LIFECYCLE_EVENT_TYPES),
    matchId: z.string().trim().min(8).max(128),
    occurredAt: z.string().min(10).max(40),
    arena: z.string().max(128).nullish(),
    arenaDisplay: z.string().max(128).nullish(),
    mode: z.string().max(64).nullish(),
    /** competitor 语义：participant.* 事件的当事人 */
    participantGameId: z.string().trim().min(1).max(32).nullish(),
    /** match.started 的参赛者名单 */
    participants: z.array(z.string().trim().min(1).max(32)).max(128).optional(),
    participantCount: z.number().int().min(0).max(128).optional(),
    abnormalReason: z.string().max(500).nullish(),
    data: z.record(z.unknown()).optional(),
  })
  .passthrough();

export const ingestEventsSchema = z
  .object({
    schemaVersion: z.number().int().min(1).optional().default(1),
    events: z.array(lifecycleEventSchema).min(1).max(500),
  })
  .passthrough();

export type IngestEventsPayload = z.infer<typeof ingestEventsSchema>;
export type LifecycleEventInput = z.infer<typeof lifecycleEventSchema>;

export interface IngestEventsResult {
  accepted: number;
  duplicates: number;
  ignored: number;
  matches: Array<{ externalId: string; matchId: number; state: string }>;
}

/**
 * 写入生命周期事件（幂等：server_key + event_id 唯一）。
 * matchId 由插件生成；服务端首次见到即建 match 占位行（state='live'），
 * 后续结果上报（POST /api/ingest/match）会把占位行补全为正式赛果。
 */
export function applyLifecycleEvents(
  ctx: AppContext,
  server: ServerRow,
  payload: IngestEventsPayload,
  ip: string | null,
): IngestEventsResult {
  const { db } = ctx;
  const result: IngestEventsResult = { accepted: 0, duplicates: 0, ignored: 0, matches: [] };

  const findMatch = db.prepare(
    'SELECT * FROM matches WHERE server_id = ? AND external_match_id = ?',
  );
  const insertPlayer = db.prepare(
    `INSERT INTO match_players (match_id, game_id, team)
     VALUES (?, ?, NULL)
     ON CONFLICT(match_id, game_id) DO NOTHING`,
  );

  const insertEvent = db.prepare(
    `INSERT INTO match_lifecycle_events
       (event_id, server_key, match_external_id, match_id, event_type, occurred_at,
        arena, arena_display, mode, match_status, abnormal, participant_game_ids, data)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );

  const run = db.transaction(() => {
    for (const event of payload.events) {
      let match = findMatch.get(server.server_key, event.matchId) as MatchRow | undefined;

      if (!match) {
        const season = matchSeasonByStartAt(db, event.occurredAt);
        const info = db
          .prepare(
            `INSERT INTO matches
               (season_id, external_match_id, server_id, arena, arena_display, mode, state,
                started_at, abnormal_reason)
             VALUES (?, ?, ?, ?, ?, ?, 'live', ?, ?)`,
          )
          .run(
            season?.id ?? null,
            event.matchId,
            server.server_key,
            event.arena ?? null,
            event.arenaDisplay ?? null,
            event.mode ?? null,
            event.type === 'match.started' ? event.occurredAt : null,
            season ? null : 'no_season',
          );
        match = db.prepare('SELECT * FROM matches WHERE id = ?').get(Number(info.lastInsertRowid)) as
          | MatchRow
          | undefined;
      }
      if (!match) {
        result.ignored += 1;
        continue;
      }

      const participantGameIds = collectionParticipants(event);
      for (const gameId of participantGameIds) insertPlayer.run(match.id, gameId);

      try {
        insertEvent.run(
          event.eventId,
          server.server_key,
          event.matchId,
          match.id,
          event.type,
          event.occurredAt,
          event.arena ?? null,
          event.arenaDisplay ?? null,
          event.mode ?? null,
          event.type === 'match.finished' ? 'finished' : event.type === 'match.abnormal' ? 'abnormal' : 'live',
          event.type === 'match.abnormal' ? 1 : 0,
          participantGameIds.length > 0 ? JSON.stringify(participantGameIds) : null,
          event.data ? JSON.stringify(event.data) : null,
        );
      } catch (error) {
        const sqliteError = error as { code?: string };
        if (typeof sqliteError.code === 'string' && sqliteError.code.startsWith('SQLITE_CONSTRAINT')) {
          result.duplicates += 1;
          continue;
        }
        throw error;
      }

      // 事件不改变赛果状态：finished/abnormal 只补记时间与原因，结算仍由结果上报触发
      if (event.type === 'match.started') {
        db.prepare(
          `UPDATE matches SET started_at = COALESCE(started_at, ?),
             arena = COALESCE(?, arena), arena_display = COALESCE(?, arena_display), mode = COALESCE(?, mode)
           WHERE id = ?`,
        ).run(event.occurredAt, event.arena ?? null, event.arenaDisplay ?? null, event.mode ?? null, match.id);
      } else if (event.type === 'match.finished') {
        db.prepare('UPDATE matches SET ended_at = COALESCE(ended_at, ?) WHERE id = ?').run(
          event.occurredAt,
          match.id,
        );
      } else if (event.type === 'match.abnormal') {
        db.prepare(
          'UPDATE matches SET abnormal_reason = COALESCE(?, abnormal_reason) WHERE id = ?',
        ).run(event.abnormalReason ?? '插件标记异常', match.id);
      }

      result.accepted += 1;
      const known = result.matches.find((item) => item.externalId === event.matchId);
      if (!known) {
        result.matches.push({
          externalId: event.matchId,
          matchId: match.id,
          state: match.state,
        });
      }
    }
  });
  run();

  void ip;
  return result;
}

function collectionParticipants(event: LifecycleEventInput): string[] {
  const list: string[] = [];
  if (event.participantGameId) list.push(event.participantGameId);
  for (const item of event.participants ?? []) list.push(item);
  const seen = new Set<string>();
  return list.filter((item) => {
    const key = item.toLowerCase();
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export interface ClientLifecycleEvent {
  seq: number;
  eventId: string;
  eventType: LifecycleEventType;
  matchId: number;
  matchExternalId: string;
  serverKey: string;
  occurredAt: string;
  arena: string | null;
  arenaDisplay: string | null;
  mode: string | null;
  matchStatus: string;
  abnormal: boolean;
  abnormalReason: string | null;
  participantGameIds: string[];
  matchStartedAt: string | null;
  matchEndedAt: string | null;
}

interface LifecycleRow {
  seq: number;
  event_id: string;
  event_type: string;
  match_external_id: string;
  server_key: string;
  match_id: number | null;
  occurred_at: string;
  arena: string | null;
  arena_display: string | null;
  mode: string | null;
  match_status: string | null;
  abnormal: number;
  participant_game_ids: string | null;
  data: string | null;
  match_state?: string;
  match_abnormal_reason?: string | null;
  started_at?: string | null;
  ended_at?: string | null;
}

function parseIds(json: string | null): string[] {
  if (!json) return [];
  try {
    const parsed: unknown = JSON.parse(json);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item): item is string => typeof item === 'string');
  } catch {
    return [];
  }
}

/**
 * 客户端增量拉取：只返回与本人参赛相关的事件。
 * cursor 为全局 seq；不传 cursor 时先给一份「进行中/近期比赛」快照，避免中途加入错过开局。
 */
export function listClientLifecycleEvents(
  ctx: AppContext,
  user: { id: number; game_id: string | null },
  cursor: number,
  limit: number,
): { events: ClientLifecycleEvent[]; cursor: number; hasMore: boolean; snapshot: boolean } {
  const { db } = ctx;
  const gameId = (user.game_id ?? '').toLowerCase();

  const isParticipant = db.prepare(
    `SELECT 1 FROM match_players
     WHERE match_id = ? AND (user_id = ? OR lower(game_id) = ?) LIMIT 1`,
  );

  const rows = db
    .prepare(
      `SELECT e.*, m.state AS match_state, m.abnormal_reason AS match_abnormal_reason,
              m.started_at, m.ended_at
       FROM match_lifecycle_events e
       JOIN matches m ON m.id = e.match_id
       WHERE e.seq > ?
       ORDER BY e.seq ASC
       LIMIT ?`,
    )
    .all(cursor, Math.min(999, limit * 5 + 1)) as LifecycleRow[];

  const events: ClientLifecycleEvent[] = [];
  for (const row of rows) {
    if (row.match_id === null) continue;
    const ids = parseIds(row.participant_game_ids);
    const own = ids.some((item) => item.toLowerCase() === gameId);
    if (!own && !isParticipant.get(row.match_id, user.id, gameId)) continue;
    events.push({
      seq: row.seq,
      eventId: row.event_id,
      eventType: row.event_type as LifecycleEventType,
      matchId: row.match_id,
      matchExternalId: row.match_external_id,
      serverKey: row.server_key,
      occurredAt: row.occurred_at,
      arena: row.arena,
      arenaDisplay: row.arena_display,
      mode: row.mode,
      matchStatus: row.match_state ?? 'live',
      abnormal: row.abnormal === 1 || (row.match_abnormal_reason ?? '') !== '',
      abnormalReason: row.match_abnormal_reason ?? null,
      participantGameIds: ids,
      matchStartedAt: row.started_at ?? null,
      matchEndedAt: row.ended_at ?? null,
    });
  }

  const hasMore = events.length > limit;
  const page = hasMore ? events.slice(0, limit) : events;

  let snapshot = false;
  if (cursor === 0) {
    snapshot = true;
    const snapshots = buildSnapshot(ctx, user, page);
    page.unshift(...snapshots);
  }

  const nextCursor =
    page.length > 0 ? Math.max(cursor, page[page.length - 1]!.seq) : Math.max(0, cursor);

  return { events: page, cursor: nextCursor, hasMore, snapshot };
}

/** 首次连接补偿：本人参与、且仍在进行中或 24 小时内结束的比赛 */
function buildSnapshot(
  ctx: AppContext,
  user: { id: number; game_id: string | null },
  existing: ClientLifecycleEvent[],
): ClientLifecycleEvent[] {
  const { db } = ctx;
  const gameId = (user.game_id ?? '').toLowerCase();
  const rows = db
    .prepare(
      `SELECT DISTINCT m.* FROM matches m
         JOIN match_players mp ON mp.match_id = m.id
        WHERE (mp.user_id = ? OR lower(mp.game_id) = ?)
          AND m.state IN ('live','pending','abnormal')
          AND COALESCE(m.started_at, m.created_at) > strftime('%Y-%m-%dT%H:%M:%fZ','now','-1 day')
        ORDER BY m.started_at DESC LIMIT 5`,
    )
    .all(user.id, gameId) as MatchRow[];

  const seen = new Set(existing.map((item) => item.matchId));
  const out: ClientLifecycleEvent[] = [];
  for (const match of rows) {
    if (seen.has(match.id)) continue;
    const players = db
      .prepare('SELECT game_id FROM match_players WHERE match_id = ?')
      .all(match.id) as Array<{ game_id: string }>;
    out.push({
      seq: 0,
      eventId: `snapshot-${match.id}`,
      eventType: 'match.started',
      matchId: match.id,
      matchExternalId: match.external_match_id,
      serverKey: match.server_id,
      occurredAt: match.started_at ?? match.created_at,
      arena: match.arena,
      arenaDisplay: match.arena_display,
      mode: match.mode,
      matchStatus: match.state,
      abnormal: Boolean(match.abnormal_reason),
      abnormalReason: match.abnormal_reason,
      participantGameIds: players.map((player) => player.game_id),
      matchStartedAt: match.started_at,
      matchEndedAt: match.ended_at,
    });
  }
  return out;
}

/** 供 /api/ingest/events 使用：空事件体直接报错，避免插件空转 */
export function assertNonEmptyEvents(payload: IngestEventsPayload): void {
  if (payload.events.length === 0) throw errors.invalidPayload('events 不能为空');
}
