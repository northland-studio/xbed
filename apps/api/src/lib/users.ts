import type { DB } from '../db/index.js';
import type { UserRow } from '../db/models.js';
import { errors } from './errors.js';
import type { XuanjianUser } from './oauth.js';
import { nowIso } from './time.js';

export interface UpsertedUser {
  userId: number;
  level: number;
}

/**
 * 把玄剑 OAuth 资料写入本地 users 表（网页登录与客户端设备授权共用）。
 * 规则：必须是公会成员；level=-1（托管系统账号）拒绝；已禁用账号拒绝。
 */
export function upsertOAuthUser(db: DB, profile: Partial<XuanjianUser>): UpsertedUser {
  if (!profile.id) throw errors.unauthorized('玄剑 Token 校验失败');
  if (profile.is_member !== true) throw errors.forbidden('仅限玄剑公会成员登录 XBed');
  if (profile.level === -1) {
    throw errors.forbidden('托管系统账号（level=-1）不允许进入 XBed 用户体系');
  }
  const level = typeof profile.level === 'number' ? profile.level : 0;
  if (!Number.isFinite(level) || level < -1) throw errors.forbidden('玄剑等级数据异常');

  const existing = db
    .prepare('SELECT * FROM users WHERE xuanjian_user_id = ?')
    .get(profile.id) as UserRow | undefined;
  if (existing?.status === 'disabled') {
    throw errors.forbidden('账号已被禁用，请联系管理员');
  }

  const nickname = profile.nickname ?? profile.username ?? profile.id;
  const username = profile.username ?? nickname;
  const now = nowIso();

  if (existing) {
    db.prepare(
      `UPDATE users SET username = ?, nickname = ?, avatar = ?, level = ?, title = ?,
         contribution = ?, is_member = 1, game_id = COALESCE(?, game_id), updated_at = ?
       WHERE id = ?`,
    ).run(
      username,
      nickname,
      profile.avatar ?? null,
      level,
      profile.title ?? null,
      profile.contribution ?? 0,
      profile.game_id ?? null,
      now,
      existing.id,
    );
    return { userId: existing.id, level };
  }

  const info = db
    .prepare(
      `INSERT INTO users
         (xuanjian_user_id, username, nickname, avatar, level, title, contribution, is_member, game_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?)`,
    )
    .run(
      profile.id,
      username,
      nickname,
      profile.avatar ?? null,
      level,
      profile.title ?? null,
      profile.contribution ?? 0,
      profile.game_id ?? null,
    );
  return { userId: Number(info.lastInsertRowid), level };
}
