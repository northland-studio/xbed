import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { cleanupTestFiles, createTestContext, type TestContext } from './helpers.js';
import { getLifetimeTier, getSeasonTier } from '../src/lib/tiers.js';

let ctx: TestContext;

beforeEach(() => {
  ctx = createTestContext();
});
afterEach(() => {
  cleanupTestFiles(ctx);
  ctx.db.close();
});

describe('段位换算', () => {
  it('赛季段位按积分区间取值，0 分归最低段位', () => {
    const season = ctx.db.prepare('SELECT id FROM seasons ORDER BY id LIMIT 1').get() as { id: number };
    expect(getSeasonTier(ctx.db, season.id, 60)?.name).toBe('黄金');
    expect(getSeasonTier(ctx.db, season.id, 0)?.name).toBe('青铜');
  });

  it('历史段位对负数积分按 0 兜底，不出现未定级', () => {
    expect(getLifetimeTier(ctx.db, -20)?.name).toBe('青铜');
    expect(getLifetimeTier(ctx.db, 0)?.name).toBe('青铜');
    expect(getLifetimeTier(ctx.db, 200)?.name).toBe('王者');
  });
});
