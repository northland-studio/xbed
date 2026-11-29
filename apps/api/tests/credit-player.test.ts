import crypto from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import {
  cleanupTestFiles,
  createSessionFor,
  createTestContext,
  createUser,
  ingestMatch,
  registerPlayer,
  sampleMatchPayload,
  setSeasonRunning,
  type TestContext,
} from './helpers.js';

/**
 * 补录参赛者：玩家比赛结束后才注册/补报，管理员把历史比赛成绩补回来。
 */
let ctx: TestContext;
let adminCookie: string;
let steve: ReturnType<typeof registerPlayer>;

function players() {
  return [
    {
      uuid: crypto.randomUUID(),
      gameId: 'Steve',
      team: '红队',
      isWinner: true,
      kills: 7,
      finalKills: 2,
      deaths: 2,
      finalDeaths: 1,
      bedsBroken: 2,
      placement: 1,
    },
    {
      uuid: crypto.randomUUID(),
      gameId: 'LateGuy',
      team: '蓝队',
      isWinner: false,
      kills: 4,
      finalKills: 1,
      deaths: 6,
      finalDeaths: 3,
      bedsBroken: 0,
      placement: 2,
    },
  ];
}

async function ingestLateMatch() {
  const res = await ingestMatch(ctx, sampleMatchPayload({ players: players() }), {
    skipParticipantRegistration: true,
  });
  expect(res.status).toBe(200);
  return res.body.matchId as number;
}

function approve(matchId: number) {
  return request(ctx.app)
    .post(`/api/admin/matches/${matchId}/review`)
    .set('Cookie', adminCookie)
    .send({ action: 'approve' });
}

function credit(matchId: number, body: Record<string, unknown>) {
  return request(ctx.app)
    .post(`/api/admin/matches/${matchId}/credit-player`)
    .set('Cookie', adminCookie)
    .send(body);
}

function statsOf(userId: number) {
  return ctx.db
    .prepare('SELECT * FROM player_statistics WHERE user_id = ? AND season_id = ?')
    .get(userId, ctx.seed.seasonId) as
    | { points: number; matches: number; wins: number; losses: number; kills: number; deaths: number; beds_broken: number }
    | undefined;
}

beforeEach(() => {
  ctx = createTestContext();
  setSeasonRunning(ctx.db, ctx.seed.seasonId);
  const admin = createUser(ctx.db, { level: 1, nickname: '审核员' });
  adminCookie = createSessionFor(ctx.db, admin).cookie;
  steve = registerPlayer(ctx.db, ctx.seed.seasonId, { nickname: 'Steve', gameId: 'Steve' });
  // 让 Steve 的报名早于比赛开始，模拟「赛前正常报名」，LateGuy 则完全没报名
  ctx.db
    .prepare('UPDATE registrations SET created_at = ? WHERE user_id = ?')
    .run(new Date(Date.now() - 2 * 86_400_000).toISOString(), steve.user.id);
});

afterEach(() => {
  cleanupTestFiles(ctx);
});

describe('POST /api/admin/matches/:id/credit-player', () => {
  it('结算后再补录：绑定账号、补算积分并重算统计', async () => {
    const matchId = await ingestLateMatch();

    const before = ctx.db
      .prepare('SELECT user_id FROM match_players WHERE match_id = ? AND game_id = ?')
      .get(matchId, 'LateGuy') as { user_id: number | null };
    expect(before.user_id).toBeNull();

    expect((await approve(matchId)).status).toBe(200);
    expect(statsOf(steve.user.id)?.wins).toBe(1);

    // 比赛结束后才注册并补报
    const late = registerPlayer(ctx.db, ctx.seed.seasonId, { nickname: '迟到的人', gameId: 'LateGuy' });

    const res = await credit(matchId, { gameId: 'LateGuy', reason: '赛后才注册，补录成绩' });
    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
    expect(res.body.userId).toBe(late.user.id);
    expect(res.body.linkedRows).toBe(1);
    expect(res.body.pointsDelta).toBe(-5);

    const linked = ctx.db
      .prepare('SELECT user_id FROM match_players WHERE match_id = ? AND game_id = ?')
      .get(matchId, 'LateGuy') as { user_id: number | null };
    expect(linked.user_id).toBe(late.user.id);

    const stats = statsOf(late.user.id)!;
    expect(stats.matches).toBe(1);
    expect(stats.losses).toBe(1);
    expect(stats.wins).toBe(0);
    expect(stats.kills).toBe(4);
    expect(stats.deaths).toBe(6);
    expect(stats.points).toBe(55);

    const tx = ctx.db
      .prepare('SELECT delta, reason FROM point_transactions WHERE user_id = ? AND match_id = ?')
      .all(late.user.id, matchId) as Array<{ delta: number; reason: string }>;
    expect(tx).toHaveLength(1);
    expect(tx[0]).toMatchObject({ delta: -5, reason: 'match_loss' });

    const result = ctx.db
      .prepare('SELECT version, players_json FROM match_results WHERE match_id = ?')
      .get(matchId) as { version: number; players_json: string };
    expect(result.version).toBe(2);
    const parsed = JSON.parse(result.players_json) as Array<{ gameId: string; userId: number | null }>;
    expect(parsed.find((p) => p.gameId === 'LateGuy')?.userId).toBe(late.user.id);

    const versions = ctx.db
      .prepare('SELECT COUNT(*) AS c FROM match_result_versions WHERE match_id = ?')
      .get(matchId) as { c: number };
    expect(versions.c).toBe(2);

    const audit = ctx.db
      .prepare("SELECT COUNT(*) AS c FROM audit_logs WHERE action = 'match.credit_player'")
      .get() as { c: number };
    expect(audit.c).toBe(1);
  });

  it('重复补录是幂等的：不重复加积分', async () => {
    const matchId = await ingestLateMatch();
    await approve(matchId);
    const late = registerPlayer(ctx.db, ctx.seed.seasonId, { nickname: '迟到的人', gameId: 'LateGuy' });

    expect((await credit(matchId, { gameId: 'LateGuy' })).status).toBe(200);
    const second = await credit(matchId, { gameId: 'LateGuy' });
    expect(second.status).toBe(200);
    expect(second.body.linkedRows).toBe(0);

    expect(statsOf(late.user.id)?.points).toBe(55);
    const tx = ctx.db
      .prepare('SELECT COUNT(*) AS c FROM point_transactions WHERE user_id = ? AND match_id = ?')
      .get(late.user.id, matchId) as { c: number };
    expect(tx.c).toBe(1);
  });

  it('未结算的比赛只绑定账号，不写积分', async () => {
    const matchId = await ingestLateMatch();
    const late = registerPlayer(ctx.db, ctx.seed.seasonId, { nickname: '迟到的人', gameId: 'LateGuy' });

    const res = await credit(matchId, { gameId: 'LateGuy' });
    expect(res.status).toBe(200);
    expect(res.body.pointsDelta).toBeNull();
    expect(ctx.db.prepare('SELECT COUNT(*) AS c FROM point_transactions WHERE user_id = ?').get(late.user.id)).toEqual({
      c: 0,
    });
    expect(statsOf(late.user.id)?.matches ?? 0).toBe(0);
  });

  it('未报名该赛季时拒绝补录', async () => {
    const matchId = await ingestLateMatch();
    await approve(matchId);
    // 有账号但没有报名
    createUser(ctx.db, { nickname: '没报名', gameId: 'LateGuy' });

    const res = await credit(matchId, { gameId: 'LateGuy' });
    expect(res.status).toBe(409);
    expect(res.body.error.message).toContain('报名');
  });

  it('比赛中没有该游戏 ID 时返回 404', async () => {
    const matchId = await ingestLateMatch();
    const other = registerPlayer(ctx.db, ctx.seed.seasonId, { nickname: '别人', gameId: 'NotInMatch' });
    const res = await credit(matchId, { userId: other.user.id });
    expect(res.status).toBe(404);
  });

  it('普通玩家无权调用', async () => {
    const matchId = await ingestLateMatch();
    const res = await request(ctx.app)
      .post(`/api/admin/matches/${matchId}/credit-player`)
      .set('Cookie', steve.cookie)
      .send({ gameId: 'LateGuy' });
    expect(res.status).toBe(403);
  });
});
