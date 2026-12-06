# 微信云端曲库与个人备份

环境为 `dolce-d0g4g643258589ae3`。部署前运行 `node scripts/build-wechat-vendor.mjs` 生成独立云函数解析器、投影器、内置谱和共享校验模块，再按锁文件安装 `cloudfunctions/score-library` 的依赖。云函数运行时使用 Node.js 16.13，`wx-server-sdk` 锁定为 2.6.3。启动和选曲仅访问本地曲库，用户主动打开云端界面时才调用云函数。

## 精选合集 `curated_scores`

文档使用 `_id`、`slug`、`title`、`titleEn`、`composer`、`voicing`、`license`、`status`、`updatedAt`。索引为 `{ status: 1, updatedAt: -1 }` 和唯一索引 `{ slug: 1 }`。管理员核验版权和谱面后才能设置 `status: 'published'`。空集合和未创建集合使用内置曲目，《茉莉花》沿用小程序内的选段与署名，《欢乐颂》为公有领域主题的八小节 SATB 加钢琴 CC0 编配。

下载时校验 `xmlInline` 或 `xmlFileID` 对应的实际字节。MusicXML 根元素必须是 `score-partwise` 或 `score-timewise`，解析结果至少包含一个声部和一个小节。发布记录必须明确提供 `revision = SHA-256(xml)`、`mapping.revision = revision` 及四个确认的 SATB 绑定。草稿、有歧义、低置信计数大于零或含未解决项的记录无法下载。内置曲目用实际分发的乐谱计算修订号并带有已确认的复核状态。

## 个人合集 `user_scores`

| 字段 | 含义 |
| --- | --- |
| `_id`, `_openid`, `localId` | 文档 ID、云函数上下文的 OPENID、曲目 ID |
| `title`, `source`, `revision`, `updatedAt` | 曲名、来源、MusicXML SHA-256、服务端时间 |
| `xmlInline` 或 `xmlFileID` | 内联上限 450 KiB，云存储上限 2 MiB |
| `mapping`, `pianoPartIds` | 绑定与钢琴轨 ID |
| `reviewStatus`, `lowConfidenceCount`, `hasAmbiguity`, `reviewItems` | 复核状态与复核项 |

唯一索引 `{ _openid: 1, localId: 1 }`，另建 `{ _openid: 1, updatedAt: -1 }` 和 `{ _openid: 1, xmlFileID: 1 }`。列表省略正文。`getUserScore` 查验 `_openid === getWXContext().OPENID` 后验证并直接返回 XML 或 `xmlZlibBase64`。小程序通过内置 inflate 解码。保存备份以及下载个人或精选谱时，压缩正文均不得超过 650 KiB（Base64 编码前），超限返回 `LIBRARY_SCORE_TOO_LARGE`。恢复时，如果本地已有不同修订，或相同修订的备份会降级本地已确认的复核或绑定状态，默认另存到 `imp-cloud-*`。删除云备份保留本地曲目。

绑定对象只接受 `revision`、可选 `allowUnison`、可选 `pianoPartIds`、`bindings`。每项绑定接受 `role`、`partId`、`staff`、`voice`、`confirmed` 和可选 `resolvedChoices`。选音项包含 `measure`、`entry`、`signature`、`noteIndex`。复核项包含 `id`、`kind`、`resolved` 和可选 `page`、`partId`、`measure`、`measureIndex`、`beat`、`entry`、`markIndex`、`message`，消息最多 300 字符。小程序和云函数均校验字段和类型，排除录音、音频引用、data URI、二进制和采样数组。原 PDF、页图、本地路径与练唱结果留在本地。

## 上传、清理和权限

1. `reserveUpload` 在 `user_score_uploads` 创建 15 分钟有效的一次性预留，并返回 `user-scores/<openid>/<localId>/<revision>-<nonce>.xml`。在此集合为 `expiresAt` 设置 TTL 索引。
2. `syncUpsertUserScore` 核对环境、OPENID、localId、修订和预留记录。下载并校验原始 UTF-8 字节、大小、SHA-256、MusicXML 和音频内容。校验完成后，无论是否通过，都先删除暂存对象，确认删除成功或对象不存在后再消费预留。存储暂时故障时保留预留以便重试。通过校验的字节由云函数写到 `user-scores-verified/<openid>/<localId>/<revision>.xml`，随后保存数据库记录。小程序无权修改已验证对象。
3. 替换和删除时按 `_openid` 与 `xmlFileID` 检查是否有其他记录引用，引用为零才清理。为 `user-scores/` 设置短期存储生命周期清理断网、取消或函数未收到请求的暂存文件。该生命周期规则只覆盖暂存前缀。

在 CloudBase 控制台将 [cloudbase-security-rules.json](cloudbase-security-rules.json) 的 `database` 下各规则对象应用到对应集合，并把 `storage` 对象应用到存储桶。`user_scores` 的直接读取按 `doc._openid == auth.openid` 限制，直接写入关闭；`omr_jobs` 设为 `{ "read": false, "write": false }`，全部读写均由 `omr-pdf` 校验 `ctx.OPENID` 后代为执行。客户端对 `user-scores/` 与 `omr-tmp/` 的读写均要求 `auth != null && resource.openid == auth.openid`。已验证谱和精选文件仅由服务端读取。`omr-results/` 全面禁止客户端直接读写（`omr-pdf` 通过管理员 SDK 写入 `omr-results/<openid>/<jobId>/result.json`，客户端只能通过 `omr-pdf` 的 `getResult` 动作在校验 `_openid == ctx.OPENID` 且任务未取消后分片获取）。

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
2. **CloudBase 存储桶生命周期规则（控制台配置）**：为存储桶配置三条前缀自动清理规则——`omr-tmp/`（对象创建/修改后 **1 天 / 24 小时**自动删除，兜底清理未入库或客户端中断的孤儿上传）、`omr-results/`（对象创建/修改后 **1 天 / 24 小时**自动删除，作为超大结果文件兜底回收）、`user-scores/`（短期如 **1 天**自动删除暂存上传；严禁作用于 `user-scores-verified/` 与 `curated-scores/`）。

控制台语法参见 [CloudBase 数据库安全规则](https://docs.cloudbase.net/database/security-rules) 和 [CloudBase 存储安全规则](https://docs.cloudbase.net/storage/security-rules)。
