# XBed S1 API 契约（v1）

Base: `https://xbed.xuanjian.top/api`（开发 `http://127.0.0.1:3939/api`）

约定：
- JSON 请求/响应；`Content-Type: application/json`
- 成功：HTTP 200 + 业务数据；列表统一 `{ items, total, page, pageSize }`
- 失败：`{ error: { code, message } }`，HTTP 4xx/5xx
- 认证：HttpOnly Cookie `xbed_sess`（服务端 session）。所有写操作校验 `Origin` 与 Cookie 同源。
- 权限：`level>=1` 管理员，`level>=2` 超级管理员（来自登录时 OAuth level 快照）。
- 时间：ISO8601 UTC 字符串。

## 公共接口

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/health` | 健康检查 `{ ok, db, uptime }` |
| GET | `/stats/overview` | 首页统计：赛季数、比赛数、玩家数、总击杀、待审数（公开部分） |
| GET | `/seasons` | 赛季列表（默认只返回已发布：`registration\|running\|sealed\|archived`） |
| GET | `/seasons/:id` | 赛季详情 + 报名人数 + 当前排行榜 Top10 + 报名字段 |
| GET | `/seasons/:id/leaderboard?page&pageSize` | 赛季排行榜（积分↓ 胜率↓ 击杀↓） |
| GET | `/seasons/:id/matches?page&pageSize` | 该赛季比赛列表（仅 approved） |
| GET | `/matches?state&seasonId&page&pageSize` | 比赛列表（公开只返回 approved/resolved） |
| GET | `/matches/:id` | 比赛详情：基础信息、玩家统计、事件时间线（不含原始日志/回放下载） |
| GET | `/players/:userId` | 玩家公开档案：资料、赛季统计、历史赛季排名、段位、最佳纪录、近 20 场 |
| GET | `/players/:userId/matches?page` | 玩家比赛历史（approved） |
| GET | `/announcements?page` | 公告列表 |
| GET | `/announcements/:id` | 公告详情 |
| GET | `/rank-tiers?seasonId` | 段位配置（公开） |
| GET | `/teams/:id` | 战队详情（仅成员或管理员可见，需登录） |

## 认证

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/auth/login?redirect=` | 生成 state 存 cookie，302 到玄剑 authorize |
| GET | `/auth/callback?code&state` | 校验 state → 换 token → verify 用户 → 成员校验 → upsert user → 建 session → 302 前端 |
| POST | `/auth/logout` | 销毁 session |
| GET | `/auth/me` | 当前会话 `{ user, level, permissions }`，未登录 `{ user: null }` |

要求：
- state 单次有效（存 DB 或签名 cookie，5 分钟过期）
- 成员校验：`is_member===true`；`level===-1` 拒绝
- 同步字段：username/nickname/avatar/level/title/contribution/is_member/game_id
- refresh_token 加密保存，自动轮换（定时/按需）

## 当前用户

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/me/profile` | 完整个人中心：资料+邮箱状态+参赛+统计+段位+最佳纪录+趋势 |
| PATCH | `/me/profile` | 修改 game_id（未报名赛季时允许） |
| POST | `/me/email/send` | 发送邮箱验证码（需登录；频率限制 60s，1h 内 8 次） |
| POST | `/me/email/verify` | 提交验证码完成绑定 |
| GET | `/me/notifications?page&unread` | 通知列表 + 未读数 |
| POST | `/me/notifications/read` | body `{ ids:[] }` 或 `{ all:true }` |
| POST | `/me/teams` | 创建战队 `{ name, intro }` |
| PATCH | `/me/teams` | 修改战队资料（队长） |
| POST | `/me/teams/invite` | `{ userId }` 邀请（队长） |
| GET | `/me/teams/invitations` | 我的待处理邀请 |
| POST | `/me/teams/invitations/:id/accept` / `reject` | 处理邀请 |
| POST | `/me/teams/leave` | 退出战队 |
| POST | `/me/teams/members/:userId/remove` | 移除成员（队长） |

## 报名

| 方法 | 路径 | 说明 |
|---|---|---|
| POST | `/seasons/:id/register` | body `{ game_id, custom: {} }`；需邮箱已验证；自动通过 |
| GET | `/me/registrations` | 我的报名记录 |
| POST | `/me/registrations/:id/withdraw` | 退出报名（开赛后禁止） |

### 补报规则（S1）

- 报名是否开放只看两个条件：赛季 `state ∈ {registration, running}` 且 `registration_open=1`、未过 `end_at`；**赛季开始后仍可报名（补报）**，由 `registration_open` 统一开关（后台赛季编辑页可随时关闭）。
- 补报**不追溯**：只有「报名时间 ≤ 比赛开始时间」的比赛才会把玩家关联到 `match_players.user_id`；
  报名之前的比赛保持 `user_id = NULL`，不结算积分、不计入个人统计。
- 补报玩家初始积分仍为赛季 `initial_points`（S1 为 60），可正常参与后续对局排行。
- 无赛季（`abnormal/no_season`）的比赛不会关联任何玩家；管理员通过 `POST /admin/matches/:id/season`
  指定赛季后，会按同一规则重新尝试关联玩家。


## 证据上传（玩家）

| 方法 | 路径 | 说明 |
|---|---|---|
| POST | `/matches/:id/evidence/log` | multipart `file`（.log/.txt ≤20MB），流式 SHA-256，逾期标记 is_late |
| POST | `/matches/:id/evidence/replay` | multipart `file`（.mcpr ≤300MB），同上 |
| GET | `/me/matches/:id/evidence` | 我的提交状态 |

截止：比赛 `ended_at + 60 分钟`；逾期可交但标记 late。

## 申诉（玩家）

| 方法 | 路径 | 说明 |
|---|---|---|
| POST | `/matches/:id/appeals` | `{ type, content }`；赛果公布 48h 内 |
| GET | `/me/appeals` | 我的申诉 |
| GET | `/appeals/:id` | 详情（本人或管理员） |
| POST | `/appeals/:id/replies` | 追加说明（本人） |

## 管理后台（`/admin`，均需 level>=1，标 ★ 需 level>=2）

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/admin/overview` | 数据总览 + 存储统计 + 待办数量 |
| GET | `/admin/users?query&level&page` | 用户列表 |
| PATCH | `/admin/users/:id` | 改状态（禁用/启用），不可改等级 |
| GET | `/admin/seasons` / POST `/admin/seasons` ★ | 赛季管理 |
| PATCH | `/admin/seasons/:id` ★ | 更新（sealed 后仅允许有限字段） |
| POST | `/admin/seasons/:id/state` ★ | `{ state }` 状态流转；sealed 生成快照 |
| PUT | `/admin/seasons/:id/rules` ★ | 规则版本（写 season_rules） |
| GET/POST/PATCH/DELETE | `/admin/seasons/:id/fields` ★ | 自定义报名字段 |
| GET | `/admin/registrations?seasonId&state&page` | 报名管理 |
| POST | `/admin/registrations/:id/revoke` | 取消资格 |
| GET | `/admin/matches?state&seasonId&page` | 比赛管理 |
| GET | `/admin/matches/:id` | 完整详情（含原始数据、证据列表、校验值） |
| POST | `/admin/matches/:id/review` | `{ action: approve\|reject\|correct\|abnormal\|resolve\|void, reason, corrected? }` |
| GET | `/admin/matches/:id/evidence/:evidenceId/download` | 管理员下载原始文件（鉴权 + 审计） |
| GET | `/admin/points?seasonId&userId&page` | 积分流水 |
| POST | `/admin/points/adjust` ★ | `{ seasonId, userId, delta, reason }`（写审计） |
| GET | `/admin/leaderboard?seasonId` | 后台排行榜 |
| GET/PATCH | `/admin/rank-tiers` ★ | 段位配置增删改 |
| GET | `/admin/teams?page` | 战队列表 |
| POST | `/admin/teams/:id/transfer` ★ | 队长转让/强制治理 |
| GET | `/admin/appeals?state&page` / POST `/admin/appeals/:id/reply` / POST `/admin/appeals/:id/resolve` | 申诉处理 |
| GET/POST/PATCH/DELETE | `/admin/announcements` | 公告管理 |
| GET | `/admin/notifications/broadcast` ★ / POST 同路径 | 全站通知 |
| GET/PUT | `/admin/settings/smtp` ★ | SMTP 配置（密码加密存储，响应脱敏） |
| POST | `/admin/settings/smtp/test` ★ | 发测试邮件 |
| GET | `/admin/servers` ★ / POST `/admin/servers` ★ / POST `/admin/servers/:id/rotate` ★ / POST `/admin/servers/:id/revoke` ★ | 服务器密钥管理 |
| GET | `/admin/files?kind&page` | 文件列表 + 空间统计 |
| DELETE | `/admin/files/:id` ★ | 删除证据（仅异常比赛/赛季清理；写审计） |
| POST | `/admin/files/cleanup-replays` ★ | 清理已封存赛季的 .mcpr |
| GET | `/admin/audit?action&page` | 审计日志（只读，无删除） |
| POST | `/admin/matches/:id/credit-player` ★ | 补录参赛者：把本场未关联账号的玩家绑定到补报用户，并追溯补算积分与统计 |

### POST `/admin/matches/:id/credit-player`（补录参赛者）

用于「比赛结束后才注册 / 补报」的玩家：把 `match_players` 里 `user_id IS NULL` 的行绑定到账号，
按正常的胜负规则追溯补算本赛季积分，并重算赛季/生涯统计与段位历史。

请求体：

```json
{ "gameId": "cjlzhitong", "reason": "赛后才注册并补报，补录成绩" }
```

`gameId` 与 `userId` 二选一（都可省略时返回 400）。响应：

```json
{ "ok": true, "matchId": 30, "userId": 11, "gameId": "cjlzhitong", "nickname": "志统",
  "linkedRows": 1, "resultVersion": 2, "pointsDelta": -10, "points": 50, "tier": "白银" }
```

规则：
- 只能绑定 `user_id IS NULL` 的行；该行已绑定其他账号 → 409；
- 比赛未结算（`pending`/`in_review`）时只绑定，不写积分（`pointsDelta` 为 `null`）；
- 已结算（`approved`/`resolved`）时写 `point_transactions`，靠 `UNIQUE(season_id,user_id,match_id,reason)` 幂等，重复调用不会重复加分；
- 赛季已封存（`sealed`）→ 409「赛季已封存，禁止补录成绩」；赛季已结算但未封存时要求存在 `active` 报名；
- 会追加 `match_results` 新版本（`match_result_versions` 记录「补录参赛者」）并给玩家发站内通知；
- 全程写审计 `match.credit_player`（含 before/after）。


## 服务器上报（HMAC）

### 认证头
```
X-XBed-Server: s1
X-XBed-Timestamp: 1730000000          # 秒级 Unix 时间戳，±300s 有效
X-XBed-Nonce: <32 字节随机 hex>        # 5 分钟内不可重复
X-XBed-Signature: <hex>                # HMAC-SHA256
```

### 签名串（canonical string）
```
{METHOD}\n{PATH}\n{TIMESTAMP}\n{NONCE}\n{SHA256_HEX(body)}
```
`PATH` 为不含域名的路径（如 `/api/ingest/match`）。签名 = `HMAC-SHA256(secret, canonical)` 小写 hex。

### POST `/ingest/match`
请求体：
```json
{
  "schemaVersion": 1,
  "matchId": "3f2c8a1e-...-uuid",
  "arena": "castle",
  "arenaDisplay": "城堡争夺",
  "mode": "4v4v4v4",
  "startedAt": "2026-11-08T12:00:00.000Z",
  "endedAt": "2026-11-08T12:18:00.000Z",
  "endReason": "team_eliminated",
  "winnerTeam": "红队",
  "isDraw": false,
  "abnormal": false,
  "abnormalReason": null,
  "players": [
    { "uuid": "…", "gameId": "Steve", "team": "红队", "isWinner": true,
      "kills": 8, "finalKills": 2, "deaths": 3, "finalDeaths": 1,
      "bedsBroken": 1, "placement": 1 }
  ],
  "events": [
    { "type": "kill", "at": "…", "actor": "Steve", "target": "Alex", "team": "红队" }
  ]
}
```

响应：
```json
{ "ok": true, "matchId": 12, "state": "pending", "duplicate": false }
```
- 重复 `matchId`（同 server）：200 + `duplicate: true`，不重复写入
- 未知/未绑定的 gameId：写入 match_players 且 `user_id=null`
- 校验失败：400 `invalid_payload`；签名失败：401 `bad_signature`

### GET `/ingest/ping`
返回 `{ ok: true, server: "s1", time }`，用于插件联调。

### POST `/ingest/events`（比赛生命周期事件）
认证头与签名串与 `/ingest/match` 完全一致（`PATH` 为 `/api/ingest/events`）。

请求体：
```json
{
  "schemaVersion": 1,
  "events": [
    {
      "eventId": "e-2b7f0f26-...-uuid",
      "type": "match.started",
      "matchId": "m-3f2c8a1e-...-uuid",
      "occurredAt": "2026-11-08T12:00:00.000Z",
      "arena": "castle",
      "arenaDisplay": "城堡争夺",
      "mode": "4v4v4v4",
      "participants": ["Steve", "Alex"],
      "participantCount": 2
    },
    {
      "eventId": "e-...",
      "type": "match.finished",
      "matchId": "m-3f2c8a1e-...-uuid",
      "occurredAt": "2026-11-08T12:18:00.000Z",
      "abnormal": false
    }
  ]
}
```

| 字段 | 说明 |
|---|---|
| `type` | `match.started` / `participant.joined` / `participant.left` / `match.finished` / `match.abnormal` |
| `eventId` | 插件生成，8–128 字符；同一 `eventId` 重复上报按幂等处理 |
| `matchId` | 插件生成的比赛外部 ID，与 `/ingest/match` 的 `matchId` 同值；先到的事件会建一条 `state='live'` 占位比赛 |
| `occurredAt` | UTC ISO8601，服务端以该时间匹配赛季 |
| `participantGameId` / `participants` | 单个玩家 / 开赛时参赛者名单（用于事件可见性归属） |
| `abnormalReason` / `data` | 异常原因 / 附加字段（原样存 JSON） |

响应：`{ "ok": true, "accepted": 2, "duplicates": 0, "ignored": 0, "matches": 1 }`

- 同一 `(serverKey, eventId)` 重复 → 计入 `duplicates`，不重复写入；
- `match.started` / `match.finished` / `match.abnormal` **不改变比赛状态**，只补时间与原因，正式赛果仍由 `/ingest/match` 写入；
- `/ingest/match` 遇到生命周期占位行时不再返回 `duplicate`，而是补齐赛果（响应 `finalized: true`）。

## 客户端（XBed Client Mod）

客户端不嵌任何密钥：以**公共客户端 + PKCE(S256)** 走玄剑 OAuth，服务端只下发 opaque 设备令牌（`access` 短期、`refresh` 轮换，库里只存 SHA-256 哈希）。设备令牌固定 `level=0`，不继承管理员权限。

### 授权流程

1. `POST /api/client/auth/start`
```json
{ "codeChallenge": "<base64url(sha256(verifier))>", "codeChallengeMethod": "S256", "deviceHint": "Windows 11 台式机" }
```
→ `{ "ok": true, "state": "...", "authorizeUrl": "https://xbed.xuanjian.top/api/client/auth/callback?...", "expiresAt": "...", "pollIntervalSeconds": 2 }`

2. 客户端用系统浏览器打开 `authorizeUrl`，用户在玄剑完成登录授权。

3. 回调页 `GET /api/client/auth/callback?code&state` 返回静态 HTML「授权已确认」，**不下发任何令牌**。

4. `POST /api/client/auth/poll`
```json
{ "state": "...", "codeVerifier": "<原始 verifier>", "device": { "name": "我的电脑", "platform": "windows", "clientVersion": "1.0.0", "minecraftVersion": "1.8.9", "replaymodVersion": "2.6.13" } }
```
- 未授权：`200 { "status": "pending" }`
- 成功：
```json
{ "status": "authorized", "deviceId": "...", "accessToken": "...", "accessExpiresAt": "...",
  "refreshToken": "...", "refreshExpiresAt": "...",
  "user": { "id": 1, "username": "morzane", "nickname": "蓦然", "gameId": "Morzane123", "avatar": null } }
```
- `state` 已被兑换/过期 → 409 / 400；非玄剑公会成员（`is_member !== true`）或 `level === -1` → 403。

### 令牌

- `Authorization: Bearer <accessToken>`，有效期默认 30 分钟（`client_access_ttl_minutes`）。
- `POST /api/client/auth/refresh` `{ "refreshToken": "...", "device": {...} }` → 新一对令牌；旧 refresh 立即失效。
- **重放检测**：已使用过的 refresh 再次出现 → 撤销该设备整族令牌，返回 401「刷新令牌已被使用，设备令牌已全部撤销，请重新登录」。
- `POST /api/client/auth/logout`（Bearer）→ 撤销当前设备。

### GET `/api/client/me`
```json
{ "ok": true, "user": { "id": 1, "username": "morzane", "nickname": "蓦然", "gameId": "Morzane123", "level": 2 },
  "device": { "deviceId": "...", "name": "我的电脑", "platform": "windows", "clientVersion": "1.0.0",
              "minecraftVersion": "1.8.9", "replaymodVersion": "2.6.13",
              "createdAt": "...", "lastSeenAt": "..." },
  "limits": { "accessExpiresAt": "...", "evidenceDeadlineMinutes": 60,
              "uploadMaxLogBytes": 20971520, "uploadMaxReplayBytes": 314572800 } }
```

### GET `/api/client/matches/events?cursor=0&limit=100`
```json
{
  "ok": true, "cursor": 42, "hasMore": false, "serverTime": "2026-11-08T12:00:00.000Z",
  "snapshot": true,
  "events": [
    { "seq": 41, "eventId": "e-...", "eventType": "match.started", "matchId": "m-...",
      "serverKey": "s1", "occurredAt": "...", "arena": "castle", "arenaDisplay": "城堡争夺",
      "mode": "4v4v4v4", "matchStatus": "live", "abnormal": false,
      "participantGameIds": ["Steve", "Alex"] }
  ]
}
```
- 只返回与当前用户相关的事件（`participantGameIds` 命中其游戏 ID，或该比赛 `match_players` 已关联到他）；
- 按 `seq` 升序严格递增、可重复读取；`cursor` 传上次响应的 `cursor`；
- 事件保留 `lifecycle_event_retention_hours`（默认 72 小时）；
- `cursor=0`（首次连接）额外返回 `snapshot: true` 与进行中比赛的快照伪事件（`seq: 0`、`eventId: "snapshot-<id>"`），用于客户端补状态；
- 不接受客户端传入 `userId`，身份完全来自设备令牌。

### POST `/api/client/matches/:id/evidence-intent`
```json
{ "kind": "replay", "estimatedBytes": 52428800, "note": "ReplayMod 渲染中" }
```
→ `{ "ok": true, "intent": { "kind": "replay", "deadlineAt": "...", "graceUntil": "..." } }`

用于 ReplayMod 切片/压缩导致的延迟：在截止前登记意向，宽限期（`evidence_grace_minutes`，默认 30 分钟）内提交按 `grace_used=1` 记录，不算逾期。

### POST `/api/client/matches/:id/evidence/log` · `/evidence/replay`
`multipart/form-data`，字段名 `file`；大小上限同网页上传（日志 20MB / 回放 300MB）。

可选头（客户端自报，服务端只记录不据此判逾期）：
```
X-XBed-Captured-Start: 2026-11-08T12:00:00.000Z
X-XBed-Captured-End:   2026-11-08T12:18:00.000Z
X-XBed-Log-Integrity:  ok | truncated | missing_headers
X-XBed-Recording-Abnormal: 0 | 1
```

响应结构同网页上传，额外返回 `source: "client"`。逾期判定只看服务端记录的 `matches.ended_at + evidence_deadline_minutes`。

### GET `/api/client/matches/:id/evidence`
与 `/api/me/matches/:id/evidence` 结构一致，额外返回 `source` 与 `intent`（`graceUntil` / `fulfilled`）。

## 个人中心：授权设备

### GET `/me/devices`
```json
{ "devices": [
  { "deviceId": "...", "deviceName": "我的电脑", "platform": "windows",
    "clientVersion": "1.0.0", "minecraftVersion": "1.8.9", "replaymodVersion": "2.6.13",
    "createdAt": "...", "lastSeenAt": "...", "lastIp": "1.2.3.4",
    "revokedAt": null, "revokeReason": null, "status": "active" }
] }
```

### DELETE `/me/devices/:deviceId`
撤销后该设备的 access/refresh 立即失效（下一次请求 401）；撤销他人设备返回 404。写审计 `client.device_revoked`。

## 错误码

| code | HTTP | 说明 |
|---|---|---|
| `unauthorized` | 401 | 未登录/会话过期 |
| `forbidden` | 403 | 权限不足 |
| `not_found` | 404 | 资源不存在 |
| `invalid_request` | 400 | 参数校验失败 |
| `email_unverified` | 403 | 邮箱未验证，禁止报名 |
| `registration_closed` | 403 | 报名未开放/已结束 |
| `deadline_passed` | 403 | 超过证据/申诉截止时间 |
| `bad_signature` / `stale_timestamp` / `nonce_reused` | 401 | 服务器上报认证失败 |
| `conflict` | 409 | 重复/状态冲突 |
| `rate_limited` | 429 | 频率限制 |
