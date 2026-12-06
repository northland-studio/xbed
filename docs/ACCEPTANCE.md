# XBed S1 验收与测试记录

> 更新时间：2026-11-08
> 生产地址：https://xbed.xuanjian.top
> 环境：HK `64.90.13.2`（网站/API）/ S1 比赛服 `189.105.72.119` / 115 服 `115.190.153.44`

## 1. 线上状态

| 项 | 状态 |
|---|---|
| 网站 | https://xbed.xuanjian.top 200（Cloudflare → HK 源站） |
| API | `GET /api/health` → `{"ok":true,"db":"ok"}` |
| 源站 TLS | Let's Encrypt 证书已签发（到期 2027-02-05，certbot 自动续期） |
| 进程 | pm2 `xbed-api`（Node 20，独立目录 /var/www/xbed，独立 SQLite） |
| 数据库 | 40 表 WAL，赛季 S1、14 条段位、服务器 s1/s2 密钥、默认公告 |
| 赛季状态 | **S1 = registration（报名中）**，报名窗口 2026-11-24 ~ 2027-01-07 |
| S1 比赛服（189） | 已重置为原始 zip 初始态 + **仅** XBedSync 1.0.1（serverKey=s1），25 张竞技场加载正常 |
| 115 服（115） | 保持原有配置不变 + **仅** 新增 XBedSync 1.0.1（serverKey=s2），25 张竞技场加载正常 |
| 上报链路 | `GET /api/ingest/ping` 对 s1 / s2 均返回 `{"ok":true}` |

## 2. 关键链路实测证据

### 2.0 个人档案海报 + 玄剑官网皮肤

- 官网新增只读接口：`GET https://www.xuanjian.top/api/skins/lookup?gameId=<游戏ID>`，返回 `{skin, gameId, username, exists}`；64×64 PNG，经 `https://www.xuanjian.top/uploads/skin-*.png` 可直接访问。
- XBed 后端代理：`GET /api/skin/:gameId` → 服务端调用官网（生产走内网 `http://127.0.0.1:3000`）→ 缓存 24h → 返回 `image/png`；查无皮肤返回 404（负缓存 10 分钟）。
  实测：`/api/skin/Morzane123` → 200 image/png 3332 bytes（64×64 RGBA）；未知用户 → 404；非法 ID → 404。
- 前端：玩家档案页与个人中心新增「生成个人海报」，Canvas 生成 1080×1920 竖版 PNG（品牌背景 + 皮肤正面像 + 昵称/游戏ID + 段位积分 + 场次/胜率/胜场/击杀/破床/最高连胜 + 站点信息），支持一键下载；未上传皮肤时用默认 Steve 形象，并区分经典/纤细（Slim）皮肤比例。

### 2.1 玄剑 OAuth 真实登录（已在生产发生）

```
users:    id=1  xuanjian_user_id=2  username=morzane  level=2  email_verified=1
sessions: 3 条（真实浏览器登录产生）
audit:    season.update ×3、settings.smtp ×1（操作者 user 1）
```

说明：OAuth 授权码 → token → verify → 成员校验 → 建会话 → 资料同步 → 管理后台操作，全链路在生产跑通。

### 2.2 服务器上报链路（生产实测，含幂等）

```
POST /api/ingest/match（HMAC-SHA256）
  → 200 {"ok":true,"matchId":N,"state":"pending","seasonId":1}
重复上报同一 matchId
  → 200 {"ok":true,"duplicate":true}        ← 幂等，不重复建单
赛季窗口外上报
  → 200 {"state":"abnormal","abnormal_reason":"no_season"}  ← 异常标记
```

模拟测试数据已在验证后清理（matches / match_players / match_events / server_submissions 均为 0）。

### 2.3 插件到 API 连通（真实插件 → Cloudflare → HK）

```
插件版本: XBedSync 1.0.1（GitHub Actions 构建产物）
配置:     apiBaseUrl=https://xbed.xuanjian.top/api  serverKey=s1  HMAC 密钥已配置
RCON:     xbedsync ping → 请求 https://xbed.xuanjian.top/api/ingest/ping
源站日志: GET /api/ingest/ping 200 59 "-" "XBedSync/1.0.1"
```

### 2.4 联调中发现并修复的真实问题

| 问题 | 影响 | 修复 |
|---|---|---|
| 插件 `apiBaseUrl` 未含 `/api` | 请求打到 `/ingest/ping` → 被 nginx SPA 回退返回 HTML 200 | 配置改为 `https://xbed.xuanjian.top/api` |
| 插件只要 2xx 就判定上报成功 | 若被反代/SPA 返回 HTML 200，会**删除队列并丢数据** | 1.0.1 起要求响应 `Content-Type: json` 且 body 含 `"ok":true`，否则保留队列重试 |
| HK 既有 Node 20 与 better-sqlite3 13 不兼容（段错误） | API 无法启动 | 生产固定 Node 20 + better-sqlite3 11.10.0（已在仓库 engines 声明） |
| 插件队列路径相对目录嵌套错误 | 队列写入 `plugins/XBedSync/plugins/...` | 改为绝对路径 |
| 种子赛季状态为 registration，比赛无法归属赛季 | 上报全部 no_season | 赛季改为 running 验证后，按需求回到 registration（开赛后改 running） |

## 3. 代码与 CI

| 仓库 | 内容 | CI |
|---|---|---|
| [xbed](https://github.com/northland-studio/xbed) | 网站 monorepo（API/Web/deploy/docs） | ✅ 通过（类型检查 + 102 测试 + 构建） |
| [xbed-plugin](https://github.com/northland-studio/xbed-plugin) | XBedSync Paper 插件 | ✅ 通过（Gradle 构建 1.1.0 jar） |

后端测试：**14 个文件 / 102 项全绿**，覆盖 OAuth state、权限矩阵、上报安全（签名/时间戳/nonce/幂等）、审核结算与重复结算防护、排行榜排序、上传限制、申诉期限、审计只读、补录参赛者、客户端设备授权与生命周期事件等。

## 4. 尚待完成

| 项 | 说明 |
|---|---|
| Cloudflare SSL 模式 | 当前 CF → 源站走 80（Flexible）。建议在 CF 面板把 SSL/TLS 改为 **Full (strict)**，源站证书已就绪；改完可把 80 改回 301 跳转（配置在 `deploy/nginx-xbed-live.conf`） |
| 真实比赛闭环 | 需在服务器打一局真实起床战争 → 后台审核 → 积分/排行榜/段位/通知；插件已就绪，等待真实对局 |
| SMTP 发信 | 未配置生产 SMTP_PASS（验证码暂打印日志）；填入后即可真实发信 |
| `.mcpr` 300MB 压测 | 流式上传 + SHA-256 已实现，未做真实大文件压测 |
| 移动端真机 | 断点与卡片化已实现，建议手机复核 |

## 5. 验收对照（规格书第二十三部分）

| 验收项 | 结论 |
|---|---|
| 23.1 身份认证 | ✅ 生产真实 OAuth 登录成功（level=2 账号，审计可查） |
| 23.2 赛事（赛季/报名） | ✅ 赛季 S1 报名中，报名接口与前端就绪 |
| 23.3 服务器（采集/上报/重试/幂等） | ✅ 插件已装、ping 通、上报幂等实测；真实比赛待打 |
| 23.4 证据（日志/回放/截止/隔离） | ✅ 实现 + 单测覆盖 |
| 23.5 审核 | ✅ 工作台与流程实现 + 单测覆盖 |
| 23.6 积分 | ✅ +5/−5/0、幂等、排行榜、段位（单测覆盖） |
| 23.7 申诉 | ✅ 48h 期限与处理记录（单测覆盖） |
| 23.8 生产部署 | ✅ 域名、HTTPS、独立进程/数据库/目录、备份脚本、运维文档 |

## 6. 补录参赛者与海报三维皮肤（2026-11-29）

### 6.1 补录参赛者（比赛结束后才注册 / 补报）

背景：玩家 `cjlzhitong` 在比赛打完后才注册账号并补报，插件上报时 `match_players.game_id` 有行但 `user_id` 为空，因此历史比赛不计成绩。

- 后端新增 `creditLatePlayer()`（`apps/api/src/lib/settlement.ts`）+ `POST /admin/matches/:id/credit-player`（`apps/api/src/routes/admin/matches.ts`）。
- 行为：绑定 `match_players.user_id` → 已结算比赛按胜负规则追溯写 `point_transactions`（幂等）→ 重算 `player_statistics`/`lifetime_statistics`/`rank_history` → 追加 `match_results` 版本 → 站内通知 → 审计 `match.credit_player`。
- 后台「比赛审核」页玩家表新增「账号」列（未关联显示黄色「未关联」徽标）与「补录」按钮（弹窗填备注）。
- 单测 `apps/api/tests/credit-player.test.ts` 6 项（结算后补录、幂等、未结算仅绑定、未报名 409、无该 gameId 404、非管理员 403）。
- 生产实测（match 30，`temple` 3v3v3v3，败方）：`pointsDelta -10`，积分 60 → 50，赛季统计 1 场 1 负、击杀 2、死亡 5，段位「白银」；重复调用 `linkedRows: 0` 不重复加分；玩家端赛事详情、排行榜、通知均已同步。

### 6.2 海报皮肤改为三维渲染（与官网 GMIRS 导出一致）

- 新增 `apps/web/src/lib/skin3d.ts`：动态 `import('skinview3d')`，`SkinViewer` 640×800、`zoom 1.05`、`pixelRatio 2`、`preserveDrawingBuffer`、冻结动画取站姿首帧，`toDataURL` 后转 `HTMLImageElement` 供 Canvas 合成；失败返回 `null` 并回退旧 2D 拼图。
- 依赖：`skinview3d@^3.4.2` + `three@^0.164.1`，独立 chunk `assets/skinview3d-*.js` 约 515 KB（gzip 129 KB），不进入首屏。
- 无皮肤玩家：内置默认形象 `apps/web/public/default-skin.png`（64×64，脚本 `deploy/make-default-skin.ps1` 生成：深紫头发、紫色 XBed 队服、蓝灰牛仔裤、青色鞋底），由 skinview3d 渲染成 3D 站姿。
- 海报布局：皮肤区 770px 高、脚下椭圆光晕 + 紫色外发光，昵称/段位/数据卡顺延；canvas 预览改为按 9:16 等比缩放（原来 `width:100% + maxHeight` 会把预览压扁）。
- 实测：Morzane123（官网有皮肤）三维模型与 GMIRS 导出同款视角；cjlzhitong（无皮肤）渲染默认形象；海报 canvas 1080×1920。

### 6.3 部署路径修正（重要）

pm2 进程 `xbed-api` 实际运行的是 **`/var/www/xbed/apps/api/dist/index.js`**（exec cwd `/var/www/xbed/apps/api`，Node 22.23.4），而不是 `/var/www/xbed/api/dist`。此前只更新后者会导致「部署了但接口 404」。现统一用 `deploy/hk-deploy-live.sh`：先备份 `apps/api/dist` → 解包新 dist → `pm2 restart xbed-api` → 校验 health、vhost、`assets/skinview3d-*.js`、`/api/skin/*`。

另修：`apps/api` 的 `build` 脚本原本指向 `tsconfig.json`（`noEmit: true`）导致构建「成功但不出包」，已改为 `tsc -p tsconfig.build.json`。

## 7. 客户端 Mod 通道（2026-12-06）

### 7.1 服务端已上线能力

- 设备授权：公共客户端 + PKCE(S256) 走玄剑 OAuth；`/api/client/auth/{start,callback,poll,refresh,logout}`；服务端只存令牌 SHA-256 哈希，access 默认 30 分钟、refresh 30 天并轮换，重放触发整族撤销；设备令牌固定 `level=0`。
- 生命周期事件：`match_lifecycle_events` + `POST /api/ingest/events`（HMAC 同签名），五类事件按 `(server_key, event_id)` 幂等；`/ingest/match` 遇到占位比赛时改为补齐赛果（`finalized: true`）。
- 客户端拉取：`GET /api/client/matches/events?cursor=` 按 `seq` 游标增量返回本人相关事件，`cursor=0` 附带进行中比赛快照。
- 证据通道：`/api/client/matches/:id/evidence/{log,replay}` 复用现有证据表，写 `source='client'` 与设备/版本/录制区间/日志完整性元数据；新增证据提交意向与宽限期（`evidence_grace_minutes=30`）。
- 设备管理：`GET/DELETE /api/me/devices` 与前端 `/me/devices` 页面，撤销即时生效。
- 审核台：证据列表展示来源、设备、录制时间、完整性，以及「录制异常」「宽限期提交」标记，并提示「上传成功 ≠ 审核通过」。

### 7.2 生产实测（2026-12-06）

| 项 | 结果 |
|---|---|
| API 部署 | `/api/health` → `{"ok":true,"db":"ok"}`；新表 `client_devices`/`client_refresh_tokens`/`client_access_tokens`/`client_auth_requests`/`match_lifecycle_events`/`evidence_intents` 均已建 |
| `/api/client/auth/start` | 200（返回 `state` 与 `authorizeUrl`） |
| `/api/ingest/events`（HMAC） | 200 `{"ok":true,"accepted":1,"duplicates":0,"matches":[{"matchId":35,"state":"live"}]}`，占位比赛 `state=live`、`season_id=1` |
| 设备令牌拉取事件 | `GET /api/client/me` 200；`GET /api/client/matches/events?cursor=0` 返回 `snapshot:true` 与本人事件 |
| 清理 | 冒烟数据（比赛、事件、临时设备与令牌）已全部删除，`matches` 总数回到 27 |
| 前端 | `/me/devices` 200，入口页 `assets/index-DsUUoTk9.js` 200 |
| 插件 | 189 服 `XBedSync 1.1.0` 启动：`生命周期事件上报已启动：每 5 秒 flush 一次，单批上限 20 条`，`lifecycle=on`，队列目录 `plugins/XBedSync/queue/events/{,failed}` 已建 |

### 7.3 待办

- 真实对局验证：需打一局真实起床战争，确认 `match.started → participant.* → match.finished` 全链路落库并被客户端拉到。
- 客户端 Mod 本身（Fabric 1.8.9）尚未开始，协议见 `docs/CLIENT-PROTOCOL.md`。
- `.mcpr` 300MB 经 Cloudflare 上传的实际限制待压测（CF 免费版请求体上限 100MB，必要时把上传走灰云子域）。

