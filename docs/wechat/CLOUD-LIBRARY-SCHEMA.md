# 微信云端曲库与个人备份

环境为 `dolce-d0g4g643258589ae3`（AppID `wx9142fc0ff112bdba`）。部署前运行 `node scripts/build-wechat-vendor.mjs` 生成独立云函数解析器、投影器、内置谱和共享校验模块，再按锁文件安装 `cloudfunctions/score-library` 的依赖。云函数运行时使用 Node.js 16.13，`wx-server-sdk` 锁定为 2.6.3，并在 `cloudfunctions/score-library/config.json` 中启用 `permissions.openapi: ["security.msgSecCheck"]`。启动和选曲仅访问本地曲库，用户主动打开云端界面时才调用云函数。

## 精选合集 `curated_scores`

文档使用 `_id`、`slug`、`title`、`titleEn`、`composer`、`voicing`、`license`、`status`、`contentStatus`、`updatedAt`。索引为 `{ status: 1, updatedAt: -1 }` 和唯一索引 `{ slug: 1 }`。管理员核验版权和谱面后才能设置 `status: 'published'` 且 `contentStatus: 'active'`。空集合和未创建集合使用内置曲目，《茉莉花》沿用小程序内的选段与署名，《欢乐颂》为公有领域主题的八小节 SATB 加钢琴 CC0 编配。

下载时校验 `xmlInline` 或 `xmlFileID` 对应的实际字节。MusicXML 根元素必须是 `score-partwise` 或 `score-timewise`，解析结果至少包含一个声部和一个小节。发布记录必须明确提供 `revision = SHA-256(xml)`、`mapping.revision = revision` 及四个确认的 SATB 绑定。草稿、有歧义、低置信计数大于零、含未解决项或 `contentStatus !== 'active'` 的记录无法下载。内置曲目用实际分发的乐谱计算修订号并带有已确认的复核状态。

## 个人合集 `user_scores`（Contract A 授权矩阵 Exit 2）

| 字段 | 含义 |
| --- | --- |
| `_id`, `_openid`, `localId` | 文档 ID、云函数上下文的 OPENID、曲目 ID |
| `title`, `source`, `revision`, `updatedAt` | 曲名、来源、MusicXML SHA-256、服务端时间 |
| `xmlInline` 或 `xmlFileID` | 内联上限 450 KiB，云存储上限 2 MiB |
| `mapping`, `pianoPartIds` | 绑定与钢琴轨 ID |
| `reviewStatus`, `lowConfidenceCount`, `hasAmbiguity`, `reviewItems` | 复核状态与复核项（兼容 Wave 2 `severity` / `dismissed` 与本地定位字段剥离） |
| `licenseSource`, `visibility`, `allowForwardAndBackup`, `allowVectorPdfExport`, `choirId`, `ownerOpenId`, `contentStatus` | Contract A 授权元数据；`ownerOpenId` 由服务端强制绑定为 `ctx.OPENID`，禁止信任客户端传入 |

唯一索引 `{ _openid: 1, localId: 1 }`，另建 `{ _openid: 1, updatedAt: -1 }` 和 `{ _openid: 1, xmlFileID: 1 }`。列表省略正文，仅返回 `contentStatus === 'active'`（或未标记旧记录）。`syncUpsertUserScore` 强制校验 Exit 2：拒绝 `choir_authorized`、`share_readonly`、`private_rehearsal`、`choir_only` 或 `allowForwardAndBackup !== true`（返回 `LIBRARY_RIGHTS_FORBIDDEN`）；若原记录已处于 `takedown` / `revoked`，拒绝覆盖与删除（返回 `LIBRARY_RIGHTS_REVOKED`）。

`getUserScore` 查验 `_openid === getWXContext().OPENID` 与 `contentStatus === 'active'` 后验证并直接返回 XML 或 `xmlZlibBase64`。保存备份以及下载个人、合唱团、分享或精选谱时，压缩正文均不得超过 650 KiB（Base64 编码前），超限返回 `LIBRARY_SCORE_TOO_LARGE`。

## 私有排练工作区与单曲分享（Wave 3 Tier 1 / Tier 2 / Tier 3）

所有 Wave 3 集合的客户端直接读写权限在 [cloudbase-security-rules.json](cloudbase-security-rules.json) 中一律锁定为 `{ "read": false, "write": false }`，全部增删改查必须经 `score-library` 校验 `APPID === 'wx9142fc0ff112bdba'`、`ENV === 'dolce-d0g4g643258589ae3'` 与 `ctx.OPENID` 后代为执行。所有跨用户可见文本写入前必须同步通过 `cloud.openapi.security.msgSecCheck`（`version: 2`，严格校验 `result.suggest === 'pass'`，任何 `risky` / `review` / 接口异常均 fail-closed）。

### 1. 排练工作区 `choirs` 与成员 `choir_members`（Tier 1）

- **`choirs`**：`choirId`（唯一索引 `{ choirId: 1 }`）、`name`（<= 64 字，经 `msgSecCheck v2`）、`description`（<= 200 字，经 `msgSecCheck v2`）、`leaderOpenId`、`inviteCode`（唯一索引 `{ inviteCode: 1 }`，8 位随机邀请码）、`inviteCodeExpiresAt`（+7 天，支持 `rotateInviteCode` 轮换失效）、`memberCount`（上限 200）、`status`、`contentStatus`（`active | takedown`）、`reportCount`、`createdAt`、`updatedAt`。
- **`choir_members`**：`_id` 为 `sha256(choirId + "\0" + openid).slice(0, 32)`，索引 `{ choirId: 1, _openid: 1 }` 与 `{ _openid: 1, status: 1 }`；包含 `memberId`、`choirId`、`_openid`、`role`（`leader | member`）、`partRole`（`S | A | T | B | null`）、`alias`（<= 16 字，经 `msgSecCheck v2`；默认匿名 `成员 #N`，无头像/私信/公开广场）、`status`（`active | revoked | left`）、`joinedAt`、`updatedAt`。团长可通过 `revokeChoirMember` 立即吊销成员，被吊销后即时阻断 `getChoirScore`、`verifyExportRights` 与重入团。

### 2. 排练曲目 `choir_scores`（Tier 1 + 乐观并发控制）

- 字段：`scoreId`、`choirId`（唯一索引 `{ choirId: 1, scoreId: 1 }`，查询索引 `{ choirId: 1, contentStatus: 1, updatedAt: -1 }`）、`title`、`source`、`revision`、`version`（自增正整数，从 `1` 起）、`xmlInline` 或管理员上传的 `xmlFileID`（路径 `choir-scores/<choirId>/<scoreId>/<revision>.xml`）、已确认的 `mapping` / `reviewItems`、`licenseSource: 'choir_authorized'`、`visibility: 'choir_only'`、`allowForwardAndBackup: false`、`allowVectorPdfExport`（团长开关）、`ownerOpenId`、`contentStatus`（`active | revoked | takedown`）、`reportCount`、`createdAt`、`updatedAt`。
- `publishChoirScore` / `updateChoirScore` 仅限活跃团长调用，强制校验零录音载荷、XXE 与 MusicXML 合规、SATB 确认态、`msgSecCheck v2`（曲名 + 提取自 XML 的歌词/标题/标注文本）。`updateChoirScore` 必须携带 `expectedVersion` 或 `expectedRevision` 执行条件更新，版本冲突返回 `LIBRARY_VERSION_CONFLICT`。

### 3. 跨用户分享令牌 `share_tokens`（Tier 1）与单次领取快照 `share_snapshots`（Tier 1 / Tier 2）

- **`share_tokens`**：`_id = token`（唯一索引 `{ token: 1 }`，TTL 索引 `{ expireAt: 1 }` `expireAfterSeconds: 0`）。最长有效期 7 天（168 小时），支持 `revokeShareToken` 主动吊销。仅允许 `reviewStatus === 'confirmed'`、`lowConfidenceCount === 0`、`contentStatus === 'active'` 且 `allowForwardAndBackup === true` 的非团内/非私人排练曲目创建；创建前对 `title`、`note` 及 XML 文本执行 `msgSecCheck v2`。领取时强制下发只读权限（`licenseSource: 'share_readonly'`、`visibility: 'share_readonly'`、`allowForwardAndBackup: false`）。
- **`share_snapshots`**：`_id = token`（唯一索引 `{ token: 1 }`，TTL 索引 `{ expireAt: 1 }` `expireAfterSeconds: 0`）。固定 24 小时有效期（`expiresAt = now + 24h`，`expireAt = expiresAt + 24h` 供 MongoDB TTL 兜底清理），且 `claimShareToken` 通过原子条件更新 `{ _id, contentStatus: 'active' } -> { contentStatus: 'claimed', claimedBy, claimedAt }` 严格保证仅可单次领取，重复领取返回 `LIBRARY_SHARE_CLAIMED`。
- **档位切换策略（`TIER_MODE`）**：`tier1` 开放全部团空间与 `share_tokens` / `share_snapshots`；`tier2` 禁用团空间与长期 `share_tokens`，仅保留 24 小时单次领取 `share_snapshots`；`tier3`（纯单机终态）彻底拒绝所有新建团、加团、发布、勘误与全部新旧 `share_tokens` / `share_snapshots`（统一返回 `LIBRARY_TIER_DISABLED`），仅保留个人 `user_scores`、精选 `curated_scores` 与举报下架通道。

### 4. 团长勘误箱 `errata_inbox` 与独立举报下架 `abuse_reports`

- **`errata_inbox`**：`errataId`、`choirId`、`scoreId`（索引 `{ choirId: 1, createdAt: -1 }`、`{ choirId: 1, scoreId: 1 }`）、`scoreRevision`、`reporterOpenId`、`reporterLabel`、`partRole`、`measureNumber`、`occurrenceIndex`、`issueKind`（`wrong-pitch | wrong-rhythm | missing-note | lyrics-typo | repeat-order | tempo-mark | other`）、`note`（<= 200 字，经 `msgSecCheck v2`）、`status`（`open | resolved | dismissed`）、`resolutionNote`（<= 200 字，经 `msgSecCheck v2`）、`resolvedBy`、`resolvedAt`、`createdAt`、`updatedAt`。
- **`abuse_reports`**：`reportId`（按 `sha256(reporterOpenId + targetType + targetId)` 去重）、`reporterOpenId`、`targetType`（`choir | choir_score | share_token | share_snapshot | user_score | curated_score | errata`）、`targetId`（索引 `{ targetType: 1, targetId: 1 }`）、`choirId`、`reasonCode`（`copyright | pornography | violence | harassment | illegal | spam | other`）、`detail`（<= 500 字，仅管理员审核留存，**严禁经 `msgSecCheck` 拦截**，确保违规文本引用可正常举报）、`status`、`createdAt`、`updatedAt`。独立去重举报人数达到阈值（默认 `3`）即自动触发 `contentStatus: 'takedown'`，立即阻断后续读取、分享、备份与 `verifyExportRights`。

## 上传、清理和权限

1. `reserveUpload` 在 `user_score_uploads` 创建 15 分钟有效的一次性预留，并返回 `user-scores/<openid>/<localId>/<revision>-<nonce>.xml`。在此集合为 `expiresAt` 设置 TTL 索引。
2. `syncUpsertUserScore` 核对环境、OPENID、localId、修订、Contract A 授权（Exit 2）和预留记录。下载并校验原始 UTF-8 字节、大小、SHA-256、MusicXML 和音频内容。校验完成后，无论是否通过，都先删除暂存对象，确认删除成功或对象不存在后再消费预留。存储暂时故障时保留预留以便重试。通过校验的字节由云函数写到 `user-scores-verified/<openid>/<localId>/<revision>.xml`，随后保存数据库记录。小程序无权修改已验证对象。
3. 替换和删除时按 `_openid` 与 `xmlFileID` 检查是否有其他记录引用，引用为零才清理。为 `user-scores/` 设置短期存储生命周期清理断网、取消或函数未收到请求的暂存文件。该生命周期规则只覆盖暂存前缀。

在 CloudBase 控制台将 [cloudbase-security-rules.json](cloudbase-security-rules.json) 的 `database` 下各规则对象应用到对应集合，并把 `storage` 对象应用到存储桶。`user_scores` 的直接读取按 `doc._openid == auth.openid` 限制，直接写入关闭；`omr_jobs`、`choirs`、`choir_members`、`choir_scores`、`share_tokens`、`share_snapshots`、`errata_inbox` 与 `abuse_reports` 均设为 `{ "read": false, "write": false }`，全部读写均由云函数校验 `ctx.OPENID` 后代为执行。客户端对 `user-scores/` 与 `omr-tmp/` 的读写均要求 `auth != null && resource.openid == auth.openid`。`choir-scores/`、`share-scores/`、`user-scores-verified/`、`curated-scores/` 与 `omr-results/` 全面禁止客户端直接读写（仅由云函数管理员 SDK 访问并在鉴权后返回）。

## 云端 PDF 识谱任务 `omr_jobs` 与存储清理

| 字段 | 含义 |
| --- | --- |
| `_id`, `_openid`, `jobId` | 任务文档 ID、调用者 OPENID、任务 ID |
| `status`, `mode`, `pageCount` | 状态（`running` / `completed` / `cancelled`）、路由模式、总页数 |
| `inputFileID`, `manifestFileID`, `resultFileID` | 输入 PDF、任务清单、超大结果文件 ID |
| `completedPages`, `fileIDs`, `pendingDeletes` | 已完成页检查点、关联云存储文件集合、待重试删除文件集合 |
| `createdAt`, `updatedAt`, `expiresAt`, `expireAt`, `sweepStartedAt` | 创建时间、更新时间、任务有效期（`+24h`）、MongoDB TTL 截止时间（`expiresAt + 24h`）、清理租约时间戳 |

建议在 `omr_jobs` 建立以下索引（与 `cloudfunctions/omr-pdf/lib/job-store.js` 查询对齐）：
- `{ _openid: 1, status: 1, expiresAt: 1 }`（并发运行配额 `MAX_ACTIVE_JOBS = 3` 查询）
- `{ _openid: 1, createdAt: 1 }`（24 小时每日配额 `MAX_DAILY_JOBS = 20` 查询）
- `{ expiresAt: 1 }`（`sweepExpired` 过期扫描查询）
- **MongoDB TTL 索引**：在 `expireAt` 字段建立单字段升序索引 `{ expireAt: 1 }`，并设置 `expireAfterSeconds: 0`。`expireAt` 设为 `expiresAt + 24h`（即创建后 48 小时），确保每小时触发一次的 `sweepExpired` 定时任务在 TTL 自动删库前有充足窗口先行删除对应的 `omr-tmp/` 与 `omr-results/` 云存储对象，TTL 仅作数据库兜底清理。

存储清理与生命周期双保险：
1. **定时清理（`sweepExpired`）**：`cloudfunctions/omr-pdf/config.json` 配置每小时定时触发器（`0 0 * * * * *`），批量扫描 `expiresAt <= now` 的任务（带 2 分钟 `sweepStartedAt` 租约防止并发重复清理），统一删除 `omr-tmp/` 暂存文件与 `omr-results/` 结果文件（对 `-503003` / `STORAGE_FILE_NONEXIST` 按已删除幂等处理），全部清理完成后删除 `omr_jobs` 记录。
2. **CloudBase 存储桶生命周期规则（控制台配置）**：为存储桶配置三条前缀自动清理规则——`omr-tmp/`（对象创建/修改后 **1 天 / 24 小时**自动删除，兜底清理未入库或客户端中断的孤儿上传）、`omr-results/`（对象创建/修改后 **1 天 / 24 小时**自动删除，作为超大结果文件兜底回收）、`user-scores/`（短期如 **1 天**自动删除暂存上传；严禁作用于 `user-scores-verified/`、`choir-scores/`、`share-scores/` 与 `curated-scores/`）。

控制台语法参见 [CloudBase 数据库安全规则](https://docs.cloudbase.net/database/security-rules) 和 [CloudBase 存储安全规则](https://docs.cloudbase.net/storage/security-rules)。
