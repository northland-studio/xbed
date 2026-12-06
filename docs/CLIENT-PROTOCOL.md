# XBed Client Protocol（XBed Mod ↔ 服务端）

> 面向 XBed 客户端 Mod（Fabric / Forge，Minecraft 1.8.9 优先）与排障人员的协议说明。
> 服务端实现见 `apps/api/src/routes/client.ts`、`apps/api/src/lib/{deviceAuth,lifecycle}.ts`；
> HTTP 契约逐字段版本见 [`docs/API.md`](./API.md) 的「客户端（XBed Client Mod）」一节。

## 1. 设计约束

| 约束 | 做法 |
|---|---|
| 客户端不携带任何密钥 | 玄剑 OAuth **公共客户端**（Authorization Code + PKCE S256），JAR 里没有 `client_secret` |
| 身份唯一来源 | 玄剑 OAuth；客户端不自行收集账号密码 |
| 令牌最小化 | 服务端只下发 opaque 令牌，库里仅存 SHA-256 哈希；access 默认 30 分钟 |
| 不继承管理员权限 | 设备令牌固定 `level = 0`，只能访问本人赛事与证据 |
| 不信任客户端时间与身份 | 逾期判定用服务端 `matches.ended_at`；事件归属用服务端 `match_players` 关联结果 |
| 上传成功 ≠ 审核通过 | 客户端证据只作为审核材料，不触发自动发布、结算或积分变更 |

## 2. 授权时序

```
Mod                   系统浏览器                 XBed 服务端              玄剑 OAuth
 |  1. 生成 verifier/challenge                    |                       |
 |-- POST /api/client/auth/start ---------------->|                       |
 |<-- { state, authorizeUrl } --------------------|                       |
 |  2. 打开 authorizeUrl ------------------------>|-- 302 授权页 -------->|
 |                                               |<-- code（回调）-------|
 |                         3. 用户确认授权 ------->| 存 code（加密），状态置 authorized
 |  4. 轮询 POST /api/client/auth/poll ---------->|                       |
 |                                               |-- code + verifier --->|
 |                                               |<-- access_token ------|
 |<-- { accessToken, refreshToken, deviceId } ----|                       |
```

要点：

- `state` 一次有效、10 分钟过期；回调页**只**告诉用户「已确认」，不返回令牌。
- 客户端必须自己保存 `code_verifier`，只在 poll 时提交；服务端只存 `code_challenge`。
- poll 并发安全：`client_auth_requests.status` 由 `authorized → claimed` 原子切换，重复 poll 返回 409。

## 3. 令牌与续期

| 令牌 | 存放 | 有效期 | 轮换 |
|---|---|---|---|
| access | 客户端内存 | `client_access_ttl_minutes`（默认 30） | 过期后 401，需 refresh |
| refresh | 客户端本地（建议 DPAPI / Keychain） | `client_refresh_ttl_days`（默认 30） | 每次 refresh 换新，旧的立即作废 |

- **重放检测**：已使用的 refresh 再次出现 → 撤销该设备所属 `family` 的全部 refresh，并撤销该设备所有 access，返回 401，客户端必须重新授权。
- 单设备撤销（`DELETE /me/devices/:id` 或 `POST /api/client/auth/logout`）后，access 立即失效（服务端每次校验都查 `revoked_at`）。
- 设备元数据（客户端版本、MC 版本、ReplayMod 版本）在每次 refresh 时可刷新。

## 4. 生命周期事件

五类事件，全部由服务端插件（XBedSync ≥ 1.1.0）产生并经 HMAC 上报到 `POST /api/ingest/events`：

| type | 触发时机 | 说明 |
|---|---|---|
| `match.started` | 竞技场进入 `playing` | 带开赛时参赛者快照 `participants`，建立 `state='live'` 占位比赛 |
| `participant.joined` | 开赛后玩家进入/重连 | 等待厅进出不上报 |
| `participant.left` | 开赛后玩家离开 | 含观战者过滤；`data.reason = quit` |
| `match.finished` | 比赛结束（含 40 tick 兜底） | 只补 `ended_at`，不改状态 |
| `match.abnormal` | 紧随 finished 且判定异常 | 只打标记，`abnormalReason` |

顺序约定：**异常场先 `match.finished`（`abnormal: true`）再 `match.abnormal`**，保证 abnormal 丢包也不会让比赛悬挂。

客户端通过 `GET /api/client/matches/events?cursor=` 拉取：

- 服务端按 `seq` 单调递增分配游标，可重复读、顺序稳定；
- 只返回与本人相关的事件（参赛者名单命中，或该比赛已关联到本人账号）；
- 首次连接（`cursor=0`）额外返回进行中比赛的快照伪事件（`seq=0`），用于断线重连后补状态；
- 事件保留 `lifecycle_event_retention_hours`（默认 72 小时）；客户端应持久化 `cursor`，断网恢复后从上次位置继续。

## 5. 证据上传

复用网页端同一套证据表与业务规则，只换鉴权方式（Bearer 设备令牌）。

```
POST /api/client/matches/:id/evidence/log      # latest.log ≤ 20MB，.log/.txt
POST /api/client/matches/:id/evidence/replay   # .mcpr ≤ 300MB
```

- 服务端校验：设备有效且未撤销 → 是否参赛者 → 比赛未作废 → 类型/大小 → 边写边算 SHA-256 → 落 `match_evidence`（`source='client'` + 设备与版本元数据）。
- **逾期判定**只用 `matches.ended_at + evidence_deadline_minutes`（默认 60），客户端自报的 `X-XBed-Captured-*` 仅作展示。
- ReplayMod 切片/压缩来不及时：先调 `POST /api/client/matches/:id/evidence-intent` 登记意向，宽限期（`evidence_grace_minutes`，默认 30 分钟）内补交记 `grace_used=1`，不算逾期。
- 同一类型重复上传按「覆盖当前版本」处理（旧文件保留在私有目录，不对外暴露）。

## 6. 审核可见性

管理后台比赛详情中，每条证据额外展示：来源（网页/客户端）、设备名与客户端/MC/ReplayMod 版本、录制时间区间、日志完整性（`ok` / `truncated` / `missing_headers`）、录制异常标记、宽限期标记。

这些字段**只作为参考信息**：审核通过、发布、结算仍由管理员逐场操作。

## 7. 服务端配置项

| key | 默认 | 含义 |
|---|---|---|
| `evidence_deadline_minutes` | 60 | 比赛结束到证据截止的分钟数 |
| `evidence_grace_minutes` | 30 | 已登记意向的宽限分钟数 |
| `client_access_ttl_minutes` | 30 | access 令牌有效期（5–1440） |
| `client_refresh_ttl_days` | 30 | refresh 令牌有效期（1–365） |
| `lifecycle_event_retention_hours` | 72 | 生命周期事件保留小时数（清理任务按 3 天执行） |

## 8. 客户端对接清单

1. 生成 `code_verifier`（43–128 字符 base64url）与 `code_challenge = base64url(sha256(verifier))`。
2. 打开系统浏览器完成授权；回调页提示成功后回到客户端。
3. poll 拿令牌 → 本地安全存储 refresh；access 过期前主动 refresh。
4. 启动时 `GET /api/client/matches/events?cursor=0` 拉快照，随后按游标增量拉取。
5. 比赛结束后按类型上传 `latest.log` 与 `.mcpr`；ReplayMod 未渲染完先报意向。
6. 401 时区分：`刷新令牌已被使用…` → 清本地令牌重新授权；其他 401 → 先尝试一次 refresh。
