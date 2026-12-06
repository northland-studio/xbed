import crypto from 'node:crypto';
import fs from 'node:fs';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import type { Database } from 'better-sqlite3';
import {
  cleanupTestFiles,
  createSessionFor,
  createTestContext,
  createUser,
  ensureParticipantsRegistered,
  registerPlayer,
  sampleMatchPayload,
  serverSecret,
  setSeasonRunning,
  signIngest,
  type TestContext,
} from './helpers.js';
import { issueDeviceTokens } from '../src/lib/deviceAuth.js';
import { addMinutes, nowIso } from '../src/lib/time.js';

/**
 * XBed Client Mod 服务端配套：
 * 1) 设备授权（PKCE 公共客户端 + 轮询 + 刷新轮换 + 撤销）
 * 2) 生命周期事件上报与客户端增量拉取
 * 3) 客户端 Bearer 证据上传（含提交意向宽限期）
 * 4) 个人中心设备管理
 */

let ctx: TestContext;

beforeEach(() => {
  ctx = createTestContext();
  setSeasonRunning(ctx.db, ctx.seed.seasonId);
});

afterEach(() => {
  cleanupTestFiles(ctx);
});

function ingestEvents(payload: Record<string, unknown>, serverKey = 's1') {
  const body = JSON.stringify(payload);
  const headers = signIngest(serverSecret(ctx), { path: '/api/ingest/events', body, serverKey });
  return request(ctx.app)
    .post('/api/ingest/events')
    .set('Content-Type', 'application/json')
    .set(headers)
    .send(body);
}

function event(overrides: Record<string, unknown> = {}) {
  return {
    eventId: crypto.randomUUID(),
    type: 'match.started',
    matchId: 'match-abc-123456',
    occurredAt: new Date(Date.now() - 5 * 60_000).toISOString(),
    arena: 'castle',
    arenaDisplay: '城堡争夺',
    mode: '4v4v4v4',
    participants: ['Steve', 'Alex'],
    ...overrides,
  };
}

function issueFor(userId: number, name = '测试设备') {
  return issueDeviceTokens(ctx.db, ctx.config, {
    userId,
    device: {
      name,
      platform: 'windows',
      clientVersion: '1.0.0',
      minecraftVersion: '1.8.9',
      replaymodVersion: '2.6.21',
    },
    ip: '127.0.0.1',
  });
}

/** 直接造一场已结束的比赛（用于证据上传用例） */
function makeFinishedMatch(db: Database, options: {
  gameId: string;
  userId: number;
  endedMinutesAgo?: number;
  state?: string;
}): number {
  const endedAt = addMinutes(nowIso(), -(options.endedMinutesAgo ?? 5));
  const startedAt = addMinutes(endedAt, -20);
  const info = db
    .prepare(
      `INSERT INTO matches (season_id, external_match_id, server_id, arena, mode, state,
                            started_at, ended_at, submitted_at)
       VALUES (?, ?, 's1', 'castle', '1v1', ?, ?, ?, ?)`,
    )
    .run(
      ctx.seed.seasonId,
      `m-${crypto.randomUUID()}`,
      options.state ?? 'approved',
      startedAt,
      endedAt,
      startedAt,
    );
  const matchId = Number(info.lastInsertRowid);
  db.prepare('INSERT INTO match_players (match_id, user_id, game_id, team, is_winner) VALUES (?, ?, ?, ?, 1)').run(
    matchId,
    options.userId,
    options.gameId,
    '红队',
  );
  db.prepare("INSERT INTO match_logs (match_id, user_id, state) VALUES (?, ?, 'missing')").run(matchId, options.userId);
  db.prepare("INSERT INTO match_replays (match_id, user_id, state) VALUES (?, ?, 'missing')").run(
    matchId,
    options.userId,
  );
  return matchId;
}

describe('设备授权（PKCE 公共客户端）', () => {
  it('start → 浏览器回调 → poll 拿令牌，且状态一次性消费', async () => {
    const start = await request(ctx.app)
      .post('/api/client/auth/start')
      .send({ codeChallenge: 'a'.repeat(43), deviceHint: 'Windows 11' });
    expect(start.status).toBe(200);
    expect(start.body.authorizeUrl).toContain('state=');
    const state = start.body.state as string;

    // 未授权前轮询：pending
    const pending = await request(ctx.app)
      .post('/api/client/auth/poll')
      .send({ state, codeVerifier: 'v'.repeat(43), device: { name: '我的电脑' } });
    expect(pending.status).toBe(200);
    expect(pending.body.status).toBe('pending');

    // 玄剑登录完成后浏览器回到回调
    const callback = await request(ctx.app).get('/api/client/auth/callback').query({ code: 'mock-code', state });
    expect(callback.status).toBe(200);
    expect(callback.text).toContain('授权已确认');
    expect(callback.text).not.toMatch(/access_token/);

    const poll = await request(ctx.app)
      .post('/api/client/auth/poll')
      .send({ state, codeVerifier: 'v'.repeat(43), device: { name: '我的电脑', platform: 'windows' } });
    expect(poll.status).toBe(200);
    expect(poll.body.status).toBe('authorized');
    expect(typeof poll.body.accessToken).toBe('string');
    expect(typeof poll.body.refreshToken).toBe('string');
    expect(poll.body.user.gameId).toBe('MockPlayer');

    // 同一个 state 不能再兑换
    const again = await request(ctx.app)
      .post('/api/client/auth/poll')
      .send({ state, codeVerifier: 'v'.repeat(43), device: { name: '我的电脑' } });
    expect(again.status).toBe(409);

    // 设备已入库
    const device = ctx.db
      .prepare('SELECT * FROM client_devices WHERE device_id = ?')
      .get(poll.body.deviceId) as { device_name: string; user_id: number };
    expect(device.device_name).toBe('我的电脑');

    // refresh token 只存哈希
    const stored = ctx.db
      .prepare('SELECT token_hash FROM client_refresh_tokens WHERE device_id = ?')
      .all(poll.body.deviceId) as Array<{ token_hash: string }>;
    expect(stored).toHaveLength(1);
    expect(stored[0]!.token_hash).not.toBe(poll.body.refreshToken);
  });

  it('刷新令牌轮换；旧刷新令牌重放会撤销整族', async () => {
    const user = createUser(ctx.db, { gameId: 'Steve' });
    const first = issueFor(user.id);

    const me = await request(ctx.app).get('/api/client/me').set('Authorization', `Bearer ${first.accessToken}`);
    expect(me.status).toBe(200);
    expect(me.body.user.gameId).toBe('Steve');

    const refreshed = await request(ctx.app)
      .post('/api/client/auth/refresh')
      .send({ refreshToken: first.refreshToken });
    expect(refreshed.status).toBe(200);
    expect(refreshed.body.refreshToken).not.toBe(first.refreshToken);

    // 旧访问令牌仍然有效（短 TTL 内），新令牌也可用
    const stillOk = await request(ctx.app).get('/api/client/me').set('Authorization', `Bearer ${first.accessToken}`);
    expect(stillOk.status).toBe(200);

    // 重放已轮换的刷新令牌 → 401，并撤销整族
    const replay = await request(ctx.app)
      .post('/api/client/auth/refresh')
      .send({ refreshToken: first.refreshToken });
    expect(replay.status).toBe(401);
    expect(replay.body.error.message).toContain('重新登录');

    const afterReplay = await request(ctx.app)
      .get('/api/client/me')
      .set('Authorization', `Bearer ${refreshed.body.accessToken}`);
    expect(afterReplay.status).toBe(401);
  });

  it('登出撤销设备后，访问令牌立即失效', async () => {
    const user = createUser(ctx.db, { gameId: 'Steve' });
    const tokens = issueFor(user.id);

    const logout = await request(ctx.app)
      .post('/api/client/auth/logout')
      .set('Authorization', `Bearer ${tokens.accessToken}`);
    expect(logout.status).toBe(200);

    const me = await request(ctx.app).get('/api/client/me').set('Authorization', `Bearer ${tokens.accessToken}`);
    expect(me.status).toBe(401);

    const row = ctx.db
      .prepare('SELECT revoked_at, revoke_reason FROM client_devices WHERE device_id = ?')
      .get(tokens.deviceId) as { revoked_at: string | null; revoke_reason: string | null };
    expect(row.revoked_at).not.toBeNull();
    expect(row.revoke_reason).toBe('client_logout');
  });
});

describe('生命周期事件', () => {
  it('插件上报开赛/加入/结束，建占位比赛并可被结果上报补全', async () => {
    const startedAt = new Date(Date.now() - 10 * 60_000).toISOString();
    const finishedAt = new Date(Date.now() - 3 * 60_000).toISOString();
    const matchId = `m-${crypto.randomUUID()}`;
    const startedEvent = event({
      type: 'match.started',
      matchId,
      occurredAt: startedAt,
      participants: ['Steve', 'Alex'],
    });

    const res = await ingestEvents({
      schemaVersion: 1,
      events: [
        startedEvent,
        event({ type: 'participant.joined', matchId, occurredAt: startedAt, participantGameId: 'Steve' }),
        event({ type: 'participant.left', matchId, occurredAt: finishedAt, participantGameId: 'Alex' }),
        event({ type: 'match.finished', matchId, occurredAt: finishedAt }),
      ],
    });
    expect(res.status).toBe(200);
    expect(res.body.accepted).toBe(4);
    expect(res.body.matches[0]!.state).toBe('live');

    const row = ctx.db
      .prepare('SELECT * FROM matches WHERE external_match_id = ?')
      .get(matchId) as { id: number; state: string; started_at: string; ended_at: string; season_id: number };
    expect(row.state).toBe('live');
    expect(row.started_at).toBe(startedAt);
    expect(row.ended_at).toBe(finishedAt);
    expect(row.season_id).toBe(ctx.seed.seasonId);

    const players = ctx.db
      .prepare('SELECT game_id FROM match_players WHERE match_id = ? ORDER BY game_id')
      .all(row.id) as Array<{ game_id: string }>;
    expect(players.map((p) => p.game_id)).toEqual(['Alex', 'Steve']);

    // 同一批事件重复上报 → 全部幂等（重复靠 server_key + event_id 唯一约束）
    const dup = await ingestEvents({
      schemaVersion: 1,
      events: [startedEvent],
    });
    expect(dup.status).toBe(200);
    expect(dup.body.duplicates).toBe(1);

    // 结果上报补全占位行（不是 duplicate），并完成正式结算字段
    ensureParticipantsRegistered(
      ctx,
      sampleMatchPayload({ matchId, startedAt, endedAt: finishedAt }),
      ctx.seed.seasonId,
    );
    const payload = sampleMatchPayload({ matchId, startedAt, endedAt: finishedAt });
    const body = JSON.stringify(payload);
    const result = await request(ctx.app)
      .post('/api/ingest/match')
      .set('Content-Type', 'application/json')
      .set(signIngest(serverSecret(ctx), { body }))
      .send(body);
    expect(result.status).toBe(200);
    expect(result.body.finalized).toBe(true);
    expect(result.body.matchId).toBe(row.id);

    const after = ctx.db.prepare('SELECT * FROM matches WHERE id = ?').get(row.id) as {
      state: string;
      winner_team: string | null;
    };
    expect(after.state).not.toBe('live');
    expect(after.winner_team).toBe('红队');

    // 补全后再上报才算重复
    const again = await request(ctx.app)
      .post('/api/ingest/match')
      .set('Content-Type', 'application/json')
      .set(signIngest(serverSecret(ctx), { body }))
      .send(body);
    expect(again.body.duplicate).toBe(true);
  });

  it('客户端只能拉到自己参与的事件，首连带进行中比赛快照', async () => {
    const steve = createUser(ctx.db, { gameId: 'Steve' });
    const other = createUser(ctx.db, { gameId: 'Other' });
    const tokens = issueFor(steve.id);

    const mine = `m-${crypto.randomUUID()}`;
    const foreign = `m-${crypto.randomUUID()}`;
    await ingestEvents({
      events: [
        event({ type: 'match.started', matchId: mine, participants: ['Steve', 'Alex'] }),
        event({ type: 'match.started', matchId: foreign, participants: ['Other', 'Ghost'] }),
      ],
    });

    const res = await request(ctx.app)
      .get('/api/client/matches/events')
      .set('Authorization', `Bearer ${tokens.accessToken}`);
    expect(res.status).toBe(200);
    expect(res.body.snapshot).toBe(true);
    expect(res.body.events).toHaveLength(1);
    expect(res.body.events[0].matchExternalId).toBe(mine);
    expect(res.body.events[0].participantGameIds).toContain('Steve');
    expect(res.body.cursor).toBeGreaterThan(0);

    const empty = await request(ctx.app)
      .get(`/api/client/matches/events?cursor=${res.body.cursor}`)
      .set('Authorization', `Bearer ${tokens.accessToken}`);
    expect(empty.status).toBe(200);
    expect(empty.body.events).toHaveLength(0);
    expect(empty.body.snapshot).toBe(false);

    // 其他人的设备看不到彼此的数据
    const otherTokens = issueFor(other.id, '另一台');
    const otherRes = await request(ctx.app)
      .get('/api/client/matches/events')
      .set('Authorization', `Bearer ${otherTokens.accessToken}`);
    expect(otherRes.body.events[0].matchExternalId).toBe(foreign);
  });

  it('缺少 Bearer 令牌或令牌非法时拒绝', async () => {
    const noToken = await request(ctx.app).get('/api/client/matches/events');
    expect(noToken.status).toBe(401);
    const badToken = await request(ctx.app)
      .get('/api/client/matches/events')
      .set('Authorization', `Bearer ${'x'.repeat(43)}`);
    expect(badToken.status).toBe(401);
  });
});

describe('客户端证据上传', () => {
  it('参赛者用 Bearer 上传日志，落库带客户端元数据', async () => {
    const steve = registerPlayer(ctx.db, ctx.seed.seasonId, { gameId: 'Steve' });
    const tokens = issueFor(steve.user.id);
    const matchId = makeFinishedMatch(ctx.db, { gameId: 'Steve', userId: steve.user.id });

    const res = await request(ctx.app)
      .post(`/api/client/matches/${matchId}/evidence/log`)
      .set('Authorization', `Bearer ${tokens.accessToken}`)
      .set('x-xbed-captured-start', '2026-11-29T10:00:00Z')
      .set('x-xbed-captured-end', '2026-11-29T10:20:00Z')
      .set('x-xbed-log-integrity', 'ok')
      .attach('file', Buffer.from('[10:00:00] [Client thread/INFO]: hello\n'), 'latest.log');
    expect(res.status).toBe(200);
    expect(res.body.evidence.kind).toBe('latest_log');
    expect(res.body.isLate).toBe(false);

    const row = ctx.db.prepare('SELECT * FROM match_evidence WHERE id = ?').get(res.body.evidence.id) as {
      source: string;
      device_id: string;
      client_version: string | null;
      minecraft_version: string | null;
      replaymod_version: string | null;
      captured_started_at: string | null;
      log_integrity: string | null;
      sha256: string;
    };
    expect(row.source).toBe('client');
    expect(row.device_id).toBe(tokens.deviceId);
    expect(row.client_version).toBe('1.0.0');
    expect(row.minecraft_version).toBe('1.8.9');
    expect(row.captured_started_at).toBe('2026-11-29T10:00:00Z');
    expect(row.log_integrity).toBe('ok');
    expect(row.sha256).toMatch(/^[0-9a-f]{64}$/);

    // 文件确实落盘
    const storedPath = (
      ctx.db.prepare('SELECT stored_path FROM match_evidence WHERE id = ?').get(res.body.evidence.id) as {
        stored_path: string;
      }
    ).stored_path;
    expect(fs.existsSync(`${ctx.filesDir}/${storedPath}`)).toBe(true);

    const list = await request(ctx.app)
      .get(`/api/client/matches/${matchId}/evidence`)
      .set('Authorization', `Bearer ${tokens.accessToken}`);
    expect(list.status).toBe(200);
    expect(list.body.logs.state).toBe('submitted');
    expect(list.body.logs.source).toBe('client');
    expect(list.body.replay.state).toBe('missing');
  });

  it('非参赛者上传被拒，设备撤销后上传被拒', async () => {
    const steve = registerPlayer(ctx.db, ctx.seed.seasonId, { gameId: 'Steve' });
    const stranger = registerPlayer(ctx.db, ctx.seed.seasonId, { gameId: 'Stranger' });
    const matchId = makeFinishedMatch(ctx.db, { gameId: 'Steve', userId: steve.user.id });

    const strangerTokens = issueFor(stranger.user.id, '路人设备');
    const forbidden = await request(ctx.app)
      .post(`/api/client/matches/${matchId}/evidence/log`)
      .set('Authorization', `Bearer ${strangerTokens.accessToken}`)
      .attach('file', Buffer.from('x'), 'latest.log');
    expect(forbidden.status).toBe(403);

    const tokens = issueFor(steve.user.id);
    ctx.db
      .prepare("UPDATE client_devices SET revoked_at = ?, revoke_reason = 'test' WHERE device_id = ?")
      .run(nowIso(), tokens.deviceId);
    const revoked = await request(ctx.app)
      .post(`/api/client/matches/${matchId}/evidence/log`)
      .set('Authorization', `Bearer ${tokens.accessToken}`)
      .attach('file', Buffer.from('x'), 'latest.log');
    expect(revoked.status).toBe(401);
  });

  it('登记提交意向后，超过截止但仍在宽限期内不算逾期', async () => {
    const steve = registerPlayer(ctx.db, ctx.seed.seasonId, { gameId: 'Steve' });
    const tokens = issueFor(steve.user.id);
    // 截止 60 分钟 = ended_at + 60，这里做成已过截止 10 分钟
    const matchId = makeFinishedMatch(ctx.db, {
      gameId: 'Steve',
      userId: steve.user.id,
      endedMinutesAgo: 70,
    });

    const intent = await request(ctx.app)
      .post(`/api/client/matches/${matchId}/evidence-intent`)
      .set('Authorization', `Bearer ${tokens.accessToken}`)
      .send({ kind: 'replay', estimatedBytes: 120_000_000, note: 'ReplayMod 正在切片' });
    expect(intent.status).toBe(200);
    expect(intent.body.graceMinutes).toBe(30);
    expect(Date.parse(intent.body.graceUntil)).toBeGreaterThan(Date.now());

    const upload = await request(ctx.app)
      .post(`/api/client/matches/${matchId}/evidence/replay`)
      .set('Authorization', `Bearer ${tokens.accessToken}`)
      .attach('file', Buffer.from('fake-mcpr'), 'recording.mcpr');
    expect(upload.status).toBe(200);
    expect(upload.body.isLate).toBe(false);

    const row = ctx.db.prepare('SELECT * FROM match_evidence WHERE id = ?').get(upload.body.evidence.id) as {
      grace_used: number;
      intent_id: number | null;
      is_late: number;
    };
    expect(row.is_late).toBe(0);
    expect(row.grace_used).toBe(1);
    expect(row.intent_id).not.toBeNull();

    // 没有意向的另一位玩家同样超期上传 → 记逾期
    const alex = registerPlayer(ctx.db, ctx.seed.seasonId, { gameId: 'Alex' });
    const alexTokens = issueFor(alex.user.id, 'Alex 的电脑');
    ctx.db
      .prepare('INSERT INTO match_players (match_id, user_id, game_id, team, is_winner) VALUES (?, ?, ?, ?, 0)')
      .run(matchId, alex.user.id, 'Alex', '蓝队');
    const lateUpload = await request(ctx.app)
      .post(`/api/client/matches/${matchId}/evidence/log`)
      .set('Authorization', `Bearer ${alexTokens.accessToken}`)
      .attach('file', Buffer.from('late-log'), 'latest.log');
    expect(lateUpload.status).toBe(200);
    expect(lateUpload.body.isLate).toBe(true);
  });
});

describe('个人中心设备管理', () => {
  it('列出设备并支持撤销，且不能操作别人的设备', async () => {
    const steve = createUser(ctx.db, { gameId: 'Steve' });
    const session = createSessionFor(ctx.db, steve);
    const tokens = issueFor(steve.id, '家里的台式机');

    const list = await request(ctx.app).get('/api/me/devices').set('Cookie', session.cookie);
    expect(list.status).toBe(200);
    expect(list.body.devices).toHaveLength(1);
    expect(list.body.devices[0].deviceId).toBe(tokens.deviceId);
    expect(list.body.devices[0].deviceName).toBe('家里的台式机');
    expect(list.body.devices[0].status).toBe('active');

    const del = await request(ctx.app)
      .delete(`/api/me/devices/${tokens.deviceId}`)
      .set('Cookie', session.cookie);
    expect(del.status).toBe(200);
    expect(del.body.status).toBe('revoked');

    const after = await request(ctx.app).get('/api/me/devices').set('Cookie', session.cookie);
    expect(after.body.devices[0].status).toBe('revoked');
    expect(after.body.devices[0].revokedAt).not.toBeNull();

    // 撤销后该设备令牌不可用
    const me = await request(ctx.app).get('/api/client/me').set('Authorization', `Bearer ${tokens.accessToken}`);
    expect(me.status).toBe(401);

    // 别人的设备 → 404
    const other = createUser(ctx.db, { gameId: 'Other' });
    const otherSession = createSessionFor(ctx.db, other);
    const otherTokens = issueFor(other.id, '别人的电脑');
    const cross = await request(ctx.app)
      .delete(`/api/me/devices/${otherTokens.deviceId}`)
      .set('Cookie', session.cookie);
    expect(cross.status).toBe(404);
  }, 20000);

  it('未登录不能访问设备列表', async () => {
    const res = await request(ctx.app).get('/api/me/devices');
    expect(res.status).toBe(401);
  });
});
