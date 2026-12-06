import crypto from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import type { AppConfig } from '../config.js';
import type { DB } from '../db/index.js';
import type { UserRow } from '../db/models.js';
import { sha256Hex } from './crypto.js';
import { errors } from './errors.js';
import { getSettingNumber } from './settings.js';
import { addDays, addMinutes, isPast, nowIso, secondsSince } from './time.js';

/** 设备令牌明文长度：32 字节随机 → base64url 43 字符 */
const TOKEN_BYTES = 32;

export function randomToken(): string {
  return crypto.randomBytes(TOKEN_BYTES).toString('base64url');
}

export function hashToken(token: string): string {
  return sha256Hex(token);
}

export function newDeviceId(): string {
  return crypto.randomUUID();
}

export function newFamilyId(): string {
  return crypto.randomBytes(16).toString('hex');
}

export interface DeviceRow {
  device_id: string;
  user_id: number;
  device_name: string;
  platform: string | null;
  client_version: string | null;
  minecraft_version: string | null;
  replaymod_version: string | null;
  refresh_family: string;
  created_at: string;
  last_seen_at: string | null;
  last_ip: string | null;
  revoked_at: string | null;
  revoke_reason: string | null;
}

export interface DeviceInfoInput {
  name: string;
  platform?: string | null;
  clientVersion?: string | null;
  minecraftVersion?: string | null;
  replaymodVersion?: string | null;
}

export interface AccessTokenRow {
  token_hash: string;
  device_id: string;
  user_id: number;
  issued_at: string;
  expires_at: string;
  revoked_at: string | null;
  last_used_at: string | null;
}

export interface RefreshTokenRow {
  token_hash: string;
  device_id: string;
  family: string;
  issued_at: string;
  expires_at: string;
  used_at: string | null;
  revoked_at: string | null;
  replaced_by: string | null;
  ip: string | null;
}

export interface IssuedTokens {
  deviceId: string;
  accessToken: string;
  accessExpiresAt: string;
  refreshToken: string;
  refreshExpiresAt: string;
}

export interface TokenLimits {
  accessMinutes: number;
  refreshDays: number;
}

/** 令牌有效期来自 system_settings，后台可调（上下限兜底，防止误配置） */
export function tokenLimits(db: DB, config: AppConfig): TokenLimits {
  const accessMinutes = Math.min(
    1440,
    Math.max(5, getSettingNumber(db, 'client_access_ttl_minutes', 30)),
  );
  const refreshDays = Math.min(365, Math.max(1, getSettingNumber(db, 'client_refresh_ttl_days', 30)));
  void config;
  return { accessMinutes, refreshDays };
}

function insertAccessToken(
  db: DB,
  deviceId: string,
  userId: number,
  limits: TokenLimits,
): { token: string; expiresAt: string } {
  const token = randomToken();
  const issuedAt = nowIso();
  const expiresAt = addMinutes(issuedAt, limits.accessMinutes);
  db.prepare(
    `INSERT INTO client_access_tokens (token_hash, device_id, user_id, issued_at, expires_at)
     VALUES (?, ?, ?, ?, ?)`,
  ).run(hashToken(token), deviceId, userId, issuedAt, expiresAt);
  return { token, expiresAt };
}

function insertRefreshToken(
  db: DB,
  deviceId: string,
  family: string,
  limits: TokenLimits,
  ip: string | null,
): { token: string; expiresAt: string; hash: string } {
  const token = randomToken();
  const tokenHash = hashToken(token);
  const issuedAt = nowIso();
  const expiresAt = addDays(issuedAt, limits.refreshDays);
  db.prepare(
    `INSERT INTO client_refresh_tokens (token_hash, device_id, family, issued_at, expires_at, ip)
     VALUES (?, ?, ?, ?, ?, ?)`,
  ).run(tokenHash, deviceId, family, issuedAt, expiresAt, ip);
  return { token, expiresAt, hash: tokenHash };
}

/** 首次设备登录：创建设备 + 一对令牌 */
export function issueDeviceTokens(
  db: DB,
  config: AppConfig,
  input: { userId: number; device: DeviceInfoInput; ip: string | null },
): IssuedTokens {
  const limits = tokenLimits(db, config);
  const now = nowIso();
  const deviceId = newDeviceId();
  const family = newFamilyId();

  // 先建设备行：两张令牌表都有指向 client_devices 的外键
  db.prepare(
    `INSERT INTO client_devices
       (device_id, user_id, device_name, platform, client_version, minecraft_version,
        replaymod_version, refresh_family, created_at, last_seen_at, last_ip)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    deviceId,
    input.userId,
    input.device.name,
    input.device.platform ?? null,
    input.device.clientVersion ?? null,
    input.device.minecraftVersion ?? null,
    input.device.replaymodVersion ?? null,
    family,
    now,
    now,
    input.ip,
  );

  const access = insertAccessToken(db, deviceId, input.userId, limits);
  const refresh = insertRefreshToken(db, deviceId, family, limits, input.ip);

  return {
    deviceId,
    accessToken: access.token,
    accessExpiresAt: access.expiresAt,
    refreshToken: refresh.token,
    refreshExpiresAt: refresh.expiresAt,
  };
}

function revokeFamily(db: DB, family: string, reason: string): void {
  db.prepare(
    `UPDATE client_refresh_tokens SET revoked_at = ?
     WHERE family = ? AND revoked_at IS NULL`,
  ).run(nowIso(), family);
  db.prepare(
    `UPDATE client_access_tokens SET revoked_at = ?
     WHERE device_id IN (SELECT device_id FROM client_devices WHERE refresh_family = ?)
       AND revoked_at IS NULL`,
  ).run(nowIso(), family);
  db.prepare(
    `UPDATE client_devices SET revoked_at = COALESCE(revoked_at, ?), revoke_reason = COALESCE(revoke_reason, ?)
     WHERE refresh_family = ?`,
  ).run(nowIso(), reason, family);
}

/**
 * 刷新令牌轮换：
 * - 有效 → 旧令牌标记 used_at / replaced_by，签发新 refresh + 新 access
 * - 已使用过（重放）→ 整族撤销并拒绝（防止令牌被复制后长期可用）
 * - 已撤销 / 过期 / 设备已撤销 → 拒绝
 */
export function rotateRefreshToken(
  db: DB,
  config: AppConfig,
  token: string,
  ip: string | null,
): IssuedTokens & { userId: number } {
  const tokenHash = hashToken(token);
  const row = db.prepare('SELECT * FROM client_refresh_tokens WHERE token_hash = ?').get(tokenHash) as
    | RefreshTokenRow
    | undefined;
  if (!row) throw errors.unauthorized('刷新令牌无效');

  const device = db
    .prepare('SELECT * FROM client_devices WHERE device_id = ?')
    .get(row.device_id) as DeviceRow | undefined;
  if (!device) throw errors.unauthorized('设备不存在');
  if (device.revoked_at) throw errors.unauthorized('设备已撤销，请重新登录');

  if (row.used_at) {
    revokeFamily(db, row.family, 'refresh_token_reuse');
    throw errors.unauthorized('刷新令牌已被使用，设备令牌已全部撤销，请重新登录');
  }
  if (row.revoked_at) throw errors.unauthorized('刷新令牌已撤销');
  if (isPast(row.expires_at)) throw errors.unauthorized('刷新令牌已过期，请重新登录');

  const limits = tokenLimits(db, config);
  const now = nowIso();
  const refresh = insertRefreshToken(db, device.device_id, row.family, limits, ip);
  const access = insertAccessToken(db, device.device_id, device.user_id, limits);
  db.prepare('UPDATE client_refresh_tokens SET used_at = ?, replaced_by = ? WHERE token_hash = ?').run(
    now,
    refresh.hash,
    tokenHash,
  );
  db.prepare('UPDATE client_devices SET last_seen_at = ?, last_ip = ? WHERE device_id = ?').run(
    now,
    ip,
    device.device_id,
  );

  return {
    deviceId: device.device_id,
    accessToken: access.token,
    accessExpiresAt: access.expiresAt,
    refreshToken: refresh.token,
    refreshExpiresAt: refresh.expiresAt,
    userId: device.user_id,
  };
}

/** 撤销单台设备（网页个人中心或设备自身调用） */
export function revokeDevice(db: DB, deviceId: string, reason: string): boolean {
  const now = nowIso();
  const device = db
    .prepare('SELECT device_id FROM client_devices WHERE device_id = ?')
    .get(deviceId) as { device_id: string } | undefined;
  if (!device) return false;
  db.prepare(
    `UPDATE client_devices SET revoked_at = COALESCE(revoked_at, ?), revoke_reason = COALESCE(revoke_reason, ?)
     WHERE device_id = ?`,
  ).run(now, reason, deviceId);
  db.prepare(
    'UPDATE client_refresh_tokens SET revoked_at = ? WHERE device_id = ? AND revoked_at IS NULL',
  ).run(now, deviceId);
  db.prepare(
    'UPDATE client_access_tokens SET revoked_at = ? WHERE device_id = ? AND revoked_at IS NULL',
  ).run(now, deviceId);
  return true;
}

/** 从 Authorization: Bearer <token> 读取令牌 */
export function readBearerToken(req: Request): string | null {
  const header = req.headers.authorization;
  if (typeof header !== 'string') return null;
  const match = /^Bearer\s+([A-Za-z0-9_-]{20,200})$/i.exec(header.trim());
  return match ? match[1] : null;
}

export interface DeviceAuthContext {
  user: UserRow;
  device: DeviceRow;
  access: AccessTokenRow;
  accessTokenHash: string;
}

/** 解析设备访问令牌；失败返回 null（由中间件决定是否 401） */
export function findDeviceAuth(
  db: DB,
  token: string,
  now = Date.now(),
): DeviceAuthContext | null {
  const tokenHash = hashToken(token);
  const access = db
    .prepare('SELECT * FROM client_access_tokens WHERE token_hash = ?')
    .get(tokenHash) as AccessTokenRow | undefined;
  if (!access) return null;
  if (access.revoked_at) return null;
  if (Date.parse(access.expires_at) <= now) return null;

  const device = db
    .prepare('SELECT * FROM client_devices WHERE device_id = ?')
    .get(access.device_id) as DeviceRow | undefined;
  if (!device || device.revoked_at) return null;

  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(device.user_id) as
    | UserRow
    | undefined;
  if (!user || user.status !== 'active') return null;

  return { user, device, access, accessTokenHash: tokenHash };
}

/** 设备令牌访问节流：60 秒内不重复写库 */
export function touchDevice(
  db: DB,
  ctx: DeviceAuthContext,
  ip: string | null,
  now = Date.now(),
): void {
  if (ctx.access.last_used_at && secondsSince(ctx.access.last_used_at, now) < 60) return;
  const iso = new Date(now).toISOString();
  db.prepare('UPDATE client_access_tokens SET last_used_at = ? WHERE token_hash = ?').run(
    iso,
    ctx.accessTokenHash,
  );
  db.prepare('UPDATE client_devices SET last_seen_at = ?, last_ip = COALESCE(?, last_ip) WHERE device_id = ?').run(
    iso,
    ip,
    ctx.device.device_id,
  );
}

/**
 * 客户端路由认证中间件：只接受 Bearer 设备令牌。
 * 解析出的 req.auth 固定 level=0 —— 设备令牌永不继承管理员权限。
 */
export function authenticateDevice(db: DB) {
  return (req: Request, _res: Response, next: NextFunction): void => {
    const token = readBearerToken(req);
    if (!token) {
      next(errors.unauthorized('缺少设备令牌（Authorization: Bearer …）'));
      return;
    }
    const found = findDeviceAuth(db, token);
    if (!found) {
      next(errors.unauthorized('设备令牌无效、已过期或设备已撤销'));
      return;
    }
    touchDevice(db, found, req.ip ?? null);
    req.auth = {
      sessionId: '',
      level: 0,
      user: found.user,
      via: 'device',
      deviceId: found.device.device_id,
    };
    (req as Request & { device?: DeviceRow }).device = found.device;
    next();
  };
}
