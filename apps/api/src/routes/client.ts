import { Router, type Request, type Response } from 'express';
import { z } from 'zod';
import type { AppContext } from '../app.js';
import type { MatchEvidenceRow } from '../db/models.js';
import { writeAudit } from '../lib/audit.js';
import { decryptString, encryptString, randomHex } from '../lib/crypto.js';
import {
  authenticateDevice,
  issueDeviceTokens,
  revokeDevice,
  rotateRefreshToken,
  type DeviceRow,
} from '../lib/deviceAuth.js';
import { errors } from '../lib/errors.js';
import { listClientLifecycleEvents } from '../lib/lifecycle.js';
import { resolveOAuthUser, saveOAuthAccount } from '../lib/oauth.js';
import { parseId } from '../lib/pagination.js';
import { getSettingNumber } from '../lib/settings.js';
import {
  createEvidenceUploader,
  removeStoredFile,
  toUploadedEvidenceFile,
  type EvidenceKind,
} from '../lib/storage.js';
import { addMinutes, isPast, nowIso } from '../lib/time.js';
import { upsertOAuthUser } from '../lib/users.js';
import { asyncRoute } from '../middleware/error.js';
import { rateLimit } from '../middleware/rateLimit.js';
import { evidenceDeadline, isParticipant, loadMatch, upsertSubmissionState } from './evidence.js';

const AUTH_REQUEST_TTL_MINUTES = 10;

const deviceInfoSchema = z
  .object({
    name: z.string().trim().min(1).max(80),
    platform: z.string().trim().max(32).nullish(),
    clientVersion: z.string().trim().max(32).nullish(),
    minecraftVersion: z.string().trim().max(32).nullish(),
    replaymodVersion: z.string().trim().max(32).nullish(),
  })
  .strict();

const startSchema = z.object({
  codeChallenge: z.string().trim().min(16).max(128),
  codeChallengeMethod: z.enum(['S256', 'plain']).optional().default('S256'),
  deviceHint: z.string().trim().max(80).nullish(),
});

const pollSchema = z.object({
  state: z.string().trim().min(8).max(64),
  codeVerifier: z.string().trim().min(16).max(128),
  device: deviceInfoSchema,
});

const refreshSchema = z.object({
  refreshToken: z.string().trim().min(20).max(200),
  device: deviceInfoSchema.partial().optional(),
});

const intentSchema = z.object({
  kind: z.enum(['replay', 'latest_log']),
  estimatedBytes: z.number().int().min(0).max(2_000_000_000).optional(),
  note: z.string().trim().max(200).nullish(),
});

/** 登录成功页：纯静态 HTML，不返回任何令牌 */
function callbackHtml(ok: boolean, message: string): string {
  const color = ok ? '#22d3ee' : '#f87171';
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<title>XBed 客户端授权</title>
<style>
  body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;
    background:#07060c;color:#e5e7eb;font-family:system-ui,-apple-system,"Segoe UI",sans-serif}
  .card{max-width:520px;padding:40px;border:1px solid rgba(139,92,246,.35);border-radius:16px;
    background:rgba(17,15,28,.9);text-align:center}
  h1{font-size:20px;margin:0 0 12px}
  p{color:#9ca3af;line-height:1.7;margin:0}
  .dot{display:inline-block;width:10px;height:10px;border-radius:50%;background:${color};margin-right:8px}
</style></head><body><div class="card">
  <h1><span class="dot"></span>${ok ? '授权已确认' : '授权失败'}</h1>
  <p>${message}</p>
</div></body></html>`;
}

export function createClientRouter(ctx: AppContext): Router {
  const { db, config, oauthClient } = ctx;
  const router = Router();
  const deviceAuth = authenticateDevice(db);

  const logUploader = createEvidenceUploader(config, 'latest_log');
  const replayUploader = createEvidenceUploader(config, 'replay');

  // ---------- 设备授权（Authorization Code + PKCE，无 client_secret） ----------

  router.post(
    '/auth/start',
    rateLimit({ name: 'client-auth-start', windowMs: 60_000, max: 30, disabled: config.rateLimitDisabled }),
    (req, res) => {
      if (!oauthClient) throw errors.notConfigured('玄剑 OAuth 未配置');
      const parsed = startSchema.safeParse(req.body);
      if (!parsed.success) throw errors.invalidRequest('参数校验失败', parsed.error.issues);

      const state = randomHex(16);
      const now = nowIso();
      db.prepare(
        `INSERT INTO client_auth_requests
           (state, code_challenge, code_challenge_method, redirect_uri, device_hint, ip, expires_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        state,
        parsed.data.codeChallenge,
        parsed.data.codeChallengeMethod,
        config.oauth.clientRedirectUri,
        parsed.data.deviceHint ?? null,
        req.ip ?? null,
        addMinutes(now, AUTH_REQUEST_TTL_MINUTES),
      );

      res.status(200).json({
        ok: true,
        state,
        authorizeUrl: oauthClient.authorizeUrl(state, { redirectUri: config.oauth.clientRedirectUri }),
        expiresAt: addMinutes(now, AUTH_REQUEST_TTL_MINUTES),
        pollIntervalSeconds: 2,
      });
    },
  );

  // 浏览器在玄剑登录完成后回到这里：只把授权码暂存给轮询中的客户端
  router.get('/auth/callback', (req, res) => {
    const code = typeof req.query.code === 'string' ? req.query.code : '';
    const state = typeof req.query.state === 'string' ? req.query.state : '';
    if (!code || !state) {
      res.status(400).type('html').send(callbackHtml(false, '缺少 code 或 state 参数，请重新发起登录。'));
      return;
    }
    const row = db.prepare('SELECT * FROM client_auth_requests WHERE state = ?').get(state) as
      | { state: string; status: string; expires_at: string }
      | undefined;
    if (!row) {
      res.status(400).type('html').send(callbackHtml(false, '登录请求不存在或已过期，请回到游戏内重新登录。'));
      return;
    }
    if (isPast(row.expires_at)) {
      db.prepare('DELETE FROM client_auth_requests WHERE state = ?').run(state);
      res.status(400).type('html').send(callbackHtml(false, '登录请求已过期，请回到游戏内重新登录。'));
      return;
    }
    db.prepare(
      "UPDATE client_auth_requests SET code_enc = ?, status = 'authorized' WHERE state = ?",
    ).run(encryptString(code, config.encryptionKey), state);

    res
      .status(200)
      .type('html')
      .send(callbackHtml(true, '已确认玄剑账号，请回到游戏客户端，它会自动完成登录。此页面可以关闭。'));
  });

  // 客户端轮询：拿到授权码后由服务端完成 token 交换（code_verifier 只在这里出现）
  router.post(
    '/auth/poll',
    rateLimit({ name: 'client-auth-poll', windowMs: 60_000, max: 120, disabled: config.rateLimitDisabled }),
    asyncRoute(async (req, res) => {
      if (!oauthClient) throw errors.notConfigured('玄剑 OAuth 未配置');
      const parsed = pollSchema.safeParse(req.body);
      if (!parsed.success) throw errors.invalidRequest('参数校验失败', parsed.error.issues);
      const { state, codeVerifier, device } = parsed.data;

      const row = db.prepare('SELECT * FROM client_auth_requests WHERE state = ?').get(state) as
        | {
            state: string;
            code_challenge: string;
            code_challenge_method: string;
            redirect_uri: string;
            code_enc: string | null;
            status: string;
            expires_at: string;
          }
        | undefined;
      if (!row) throw errors.invalidRequest('登录请求不存在或已过期，请重新发起登录');
      if (row.status === 'claimed') throw errors.conflict('该登录请求已被使用，请重新发起登录');
      if (row.status !== 'authorized' || !row.code_enc) {
        if (isPast(row.expires_at)) throw errors.conflict('登录请求已过期，请重新发起登录');
        res.status(200).json({ status: 'pending' });
        return;
      }

      const code = decryptString(row.code_enc, config.encryptionKey);
      // 一次性消费：先标记 claimed，避免并发轮询重复兑换
      const claimed = db
        .prepare("UPDATE client_auth_requests SET status = 'claimed', claimed_at = ? WHERE state = ? AND status = 'authorized'")
        .run(nowIso(), state);
      if (claimed.changes === 0) throw errors.conflict('该登录请求已被使用，请重新发起登录');

      let tokens;
      try {
        tokens = await oauthClient.exchangeCode(code, {
          publicClient: true,
          codeVerifier,
          redirectUri: row.redirect_uri,
        });
      } catch (error) {
        throw errors.oauthFailed(error instanceof Error ? error.message : '授权码交换失败');
      }

      const resolved = await resolveOAuthUser(oauthClient, tokens);
      if (!resolved.valid) throw errors.unauthorized('玄剑 Token 校验失败');
      const { userId } = upsertOAuthUser(db, resolved.user);
      saveOAuthAccount(db, userId, tokens, config, { lastLoginAt: nowIso() });

      const issued = issueDeviceTokens(db, config, { userId, device, ip: req.ip ?? null });
      const user = db.prepare('SELECT * FROM users WHERE id = ?').get(userId) as Record<string, unknown>;
      writeAudit(db, {
        actorUserId: userId,
        actorXuanjianId: typeof user.xuanjian_user_id === 'string' ? user.xuanjian_user_id : null,
        action: 'client.device_authorized',
        targetType: 'client_device',
        targetId: issued.deviceId,
        after: { deviceName: device.name, platform: device.platform ?? null },
        ip: req.ip ?? null,
      });

      res.status(200).json({
        status: 'authorized',
        deviceId: issued.deviceId,
        accessToken: issued.accessToken,
        accessExpiresAt: issued.accessExpiresAt,
        refreshToken: issued.refreshToken,
        refreshExpiresAt: issued.refreshExpiresAt,
        user: {
          id: userId,
          username: user.username,
          nickname: user.nickname,
          gameId: user.game_id,
          avatar: user.avatar,
        },
      });
    }),
  );

  router.post(
    '/auth/refresh',
    rateLimit({ name: 'client-refresh', windowMs: 60_000, max: 60, disabled: config.rateLimitDisabled }),
    (req, res) => {
      const parsed = refreshSchema.safeParse(req.body);
      if (!parsed.success) throw errors.invalidRequest('参数校验失败', parsed.error.issues);
      const rotated = rotateRefreshToken(db, config, parsed.data.refreshToken, req.ip ?? null);
      if (parsed.data.device) {
        db.prepare(
          `UPDATE client_devices SET
             device_name = COALESCE(?, device_name), platform = COALESCE(?, platform),
             client_version = COALESCE(?, client_version),
             minecraft_version = COALESCE(?, minecraft_version),
             replaymod_version = COALESCE(?, replaymod_version)
           WHERE device_id = ?`,
        ).run(
          parsed.data.device.name ?? null,
          parsed.data.device.platform ?? null,
          parsed.data.device.clientVersion ?? null,
          parsed.data.device.minecraftVersion ?? null,
          parsed.data.device.replaymodVersion ?? null,
          rotated.deviceId,
        );
      }
      res.status(200).json({
        ok: true,
        deviceId: rotated.deviceId,
        accessToken: rotated.accessToken,
        accessExpiresAt: rotated.accessExpiresAt,
        refreshToken: rotated.refreshToken,
        refreshExpiresAt: rotated.refreshExpiresAt,
      });
    },
  );

  router.post('/auth/logout', deviceAuth, (req, res) => {
    const deviceId = req.auth!.deviceId!;
    revokeDevice(db, deviceId, 'client_logout');
    res.status(200).json({ ok: true });
  });

  // ---------- 客户端只读接口 ----------

  router.get('/me', deviceAuth, (req, res) => {
    const device = req.device as DeviceRow;
    const user = req.auth!.user;
    res.status(200).json({
      ok: true,
      user: {
        id: user.id,
        username: user.username,
        nickname: user.nickname,
        gameId: user.game_id,
        avatar: user.avatar,
        level: user.level,
      },
      device: {
        deviceId: device.device_id,
        name: device.device_name,
        platform: device.platform,
        clientVersion: device.client_version,
        minecraftVersion: device.minecraft_version,
        replaymodVersion: device.replaymod_version,
        createdAt: device.created_at,
        lastSeenAt: device.last_seen_at,
      },
      limits: {
        accessExpiresAt: null,
        evidenceDeadlineMinutes: getSettingNumber(
          db,
          'evidence_deadline_minutes',
          config.limits.evidenceDeadlineMinutes,
        ),
        uploadMaxLogBytes: config.limits.uploadMaxLogBytes,
        uploadMaxReplayBytes: config.limits.uploadMaxReplayBytes,
      },
    });
  });

  router.get('/matches/events', deviceAuth, (req, res) => {
    const cursorRaw = typeof req.query.cursor === 'string' ? Number.parseInt(req.query.cursor, 10) : 0;
    const limitRaw = typeof req.query.limit === 'string' ? Number.parseInt(req.query.limit, 10) : 50;
    const cursor = Number.isFinite(cursorRaw) && cursorRaw > 0 ? cursorRaw : 0;
    const limit = Number.isFinite(limitRaw) ? Math.min(200, Math.max(1, limitRaw)) : 50;

    const result = listClientLifecycleEvents(ctx, req.auth!.user, cursor, limit);
    res.status(200).json({
      ok: true,
      cursor: result.cursor,
      hasMore: result.hasMore,
      snapshot: result.snapshot,
      serverTime: nowIso(),
      events: result.events,
    });
  });

  // ---------- 证据：客户端 Bearer 入口（复用网页同一套证据表与业务规则） ----------

  const clientUploadRateLimit = rateLimit({
    name: 'client-evidence-upload',
    windowMs: 60_000,
    max: 20,
    disabled: config.rateLimitDisabled,
    keyGenerator: (req: Request) => req.auth?.deviceId ?? req.ip ?? 'unknown',
  });

  const uploadHandler = (kind: EvidenceKind) =>
    asyncRoute(async (req: Request, res: Response) => {
      const user = req.auth!.user;
      const device = req.device as DeviceRow;
      const matchId = parseId(req.params.id, '比赛 ID');
      const match = loadMatch(ctx, matchId);
      if (match.state === 'void') throw errors.conflict('比赛已作废，无法提交证据');
      if (!isParticipant(ctx, matchId, user.id)) throw errors.forbidden('仅本场参赛玩家可以上传证据');

      const file = req.file;
      if (!file) throw errors.invalidRequest('缺少文件字段 file');

      let uploaded;
      try {
        uploaded = toUploadedEvidenceFile(file, kind);
      } catch (error) {
        removeStoredFile(config, file.path);
        throw error;
      }

      const deadline = evidenceDeadline(ctx, match);
      const now = Date.now();
      const pastDeadline = deadline ? Date.parse(deadline) < now : false;
      // 已登记提交意向且在宽限期内 → 不算逾期（ReplayMod 切片需要时间）
      const intent = db
        .prepare('SELECT * FROM evidence_intents WHERE match_id = ? AND user_id = ? AND kind = ?')
        .get(matchId, user.id, kind) as
        | { grace_until: string; fulfilled_evidence_id: number | null }
        | undefined;
      const withinGrace = Boolean(intent && Date.parse(intent.grace_until) >= now);
      const late = pastDeadline && !withinGrace;

      try {
        const info = db
          .prepare(
            `INSERT INTO match_evidence
               (match_id, user_id, kind, original_name, stored_path, size_bytes, sha256, mime,
                is_late, verified, source, device_id, client_version, minecraft_version,
                replaymod_version, captured_started_at, captured_ended_at, log_integrity,
                recording_abnormal, intent_id, grace_used)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 'client', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            matchId,
            user.id,
            kind,
            uploaded.originalName,
            uploaded.storedPath,
            uploaded.size,
            uploaded.sha256,
            uploaded.mime,
            late ? 1 : 0,
            device.device_id,
            device.client_version,
            device.minecraft_version,
            device.replaymod_version,
            headerOrNull(req, 'x-xbed-captured-start'),
            headerOrNull(req, 'x-xbed-captured-end'),
            headerOrNull(req, 'x-xbed-log-integrity'),
            headerFlag(req, 'x-xbed-recording-abnormal') ? 1 : 0,
            intent ? 1 : null,
            withinGrace && pastDeadline ? 1 : 0,
          );
        const evidenceId = Number(info.lastInsertRowid);
        upsertSubmissionState(ctx, kind, matchId, user.id, evidenceId, late ? 'late' : 'submitted');
        if (intent) {
          db.prepare('UPDATE evidence_intents SET fulfilled_evidence_id = ? WHERE match_id = ? AND user_id = ? AND kind = ?').run(
            evidenceId,
            matchId,
            user.id,
            kind,
          );
        }
        const evidence = db.prepare('SELECT * FROM match_evidence WHERE id = ?').get(evidenceId) as MatchEvidenceRow;

        writeAudit(db, {
          actorUserId: user.id,
          actorXuanjianId: user.xuanjian_user_id,
          action: 'evidence.client_upload',
          targetType: 'match_evidence',
          targetId: evidenceId,
          after: {
            matchId,
            kind,
            deviceId: device.device_id,
            sha256: uploaded.sha256,
            sizeBytes: uploaded.size,
            late,
          },
          ip: req.ip ?? null,
        });

        res.status(200).json({
          ok: true,
          evidence: {
            id: evidence.id,
            matchId: evidence.match_id,
            userId: evidence.user_id,
            kind: evidence.kind,
            originalName: evidence.original_name,
            sizeBytes: evidence.size_bytes,
            sha256: evidence.sha256,
            uploadedAt: evidence.uploaded_at,
            isLate: evidence.is_late === 1,
          },
          state: late ? 'late' : 'submitted',
          isLate: late,
          deadline,
        });
      } catch (error) {
        removeStoredFile(config, uploaded.storedPath);
        throw error;
      }
    });

  router.post(
    '/matches/:id/evidence/log',
    deviceAuth,
    clientUploadRateLimit,
    logUploader.single('file'),
    uploadHandler('latest_log'),
  );

  router.post(
    '/matches/:id/evidence/replay',
    deviceAuth,
    clientUploadRateLimit,
    replayUploader.single('file'),
    uploadHandler('replay'),
  );

  /** 提交意向：客户端预告「回放还在切片」，服务端给出宽限截止 */
  router.post('/matches/:id/evidence-intent', deviceAuth, (req, res) => {
    const user = req.auth!.user;
    const matchId = parseId(req.params.id, '比赛 ID');
    const match = loadMatch(ctx, matchId);
    if (!isParticipant(ctx, matchId, user.id)) throw errors.forbidden('仅本场参赛玩家可登记');

    const parsed = intentSchema.safeParse(req.body);
    if (!parsed.success) throw errors.invalidRequest('参数校验失败', parsed.error.issues);

    const deadline = evidenceDeadline(ctx, match);
    if (!deadline) throw errors.conflict('比赛尚未结束，无法登记证据提交意向');
    const graceMinutes = getSettingNumber(db, 'evidence_grace_minutes', 30);
    const now = nowIso();
    const graceUntil = addMinutes(deadline, graceMinutes);

    db.prepare(
      `INSERT INTO evidence_intents
         (match_id, user_id, kind, device_id, declared_at, deadline_at, grace_until, estimated_bytes, note)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(match_id, user_id, kind) DO UPDATE SET
         declared_at = excluded.declared_at,
         grace_until = excluded.grace_until,
         estimated_bytes = COALESCE(excluded.estimated_bytes, evidence_intents.estimated_bytes),
         note = COALESCE(excluded.note, evidence_intents.note)`,
    ).run(
      matchId,
      user.id,
      parsed.data.kind,
      req.auth!.deviceId ?? null,
      now,
      deadline,
      graceUntil,
      parsed.data.estimatedBytes ?? null,
      parsed.data.note ?? null,
    );

    res.status(200).json({
      ok: true,
      kind: parsed.data.kind,
      deadline,
      graceUntil,
      graceMinutes,
      message: `已登记提交意向，宽限至 ${graceUntil}`,
    });
  });

  router.get('/matches/:id/evidence', deviceAuth, (req, res) => {
    const user = req.auth!.user;
    const matchId = parseId(req.params.id, '比赛 ID');
    const match = loadMatch(ctx, matchId);
    if (!isParticipant(ctx, matchId, user.id)) throw errors.forbidden('仅本场参赛玩家可查看');
    const deadline = evidenceDeadline(ctx, match);
    const getState = (kind: EvidenceKind, table: string) => {
      const row = db
        .prepare(
          `SELECT t.state, t.submitted_at, t.evidence_id, e.original_name, e.size_bytes, e.sha256,
                  e.uploaded_at, e.is_late, e.source
           FROM ${table} t LEFT JOIN match_evidence e ON e.id = t.evidence_id
           WHERE t.match_id = ? AND t.user_id = ?`,
        )
        .get(matchId, user.id) as
        | {
            state: string;
            submitted_at: string | null;
            evidence_id: number | null;
            original_name: string | null;
            size_bytes: number | null;
            sha256: string | null;
            uploaded_at: string | null;
            is_late: number | null;
            source: string | null;
          }
        | undefined;
      const intent = db
        .prepare('SELECT grace_until, fulfilled_evidence_id FROM evidence_intents WHERE match_id = ? AND user_id = ? AND kind = ?')
        .get(matchId, user.id, kind) as
        | { grace_until: string; fulfilled_evidence_id: number | null }
        | undefined;
      return {
        kind,
        state: row?.state ?? 'missing',
        submittedAt: row?.submitted_at ?? null,
        isLate: row?.is_late === 1,
        evidenceId: row?.evidence_id ?? null,
        originalName: row?.original_name ?? null,
        sizeBytes: row?.size_bytes ?? null,
        sha256: row?.sha256 ?? null,
        uploadedAt: row?.uploaded_at ?? null,
        source: row?.source ?? null,
        intent: intent
          ? { graceUntil: intent.grace_until, fulfilled: intent.fulfilled_evidence_id !== null }
          : null,
      };
    };
    res.status(200).json({
      matchId,
      deadline,
      deadlinePassed: deadline ? isPast(deadline) : false,
      logs: getState('latest_log', 'match_logs'),
      replay: getState('replay', 'match_replays'),
    });
  });

  return router;
}

function headerOrNull(req: Request, name: string): string | null {
  const value = req.headers[name];
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed ? trimmed.slice(0, 120) : null;
}

function headerFlag(req: Request, name: string): boolean {
  const value = headerOrNull(req, name);
  return value === '1' || value === 'true';
}
