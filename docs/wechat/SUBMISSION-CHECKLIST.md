# Red Choir（Dolce）微信小程序提审与上线核验清单

> **目标小程序**：`wx9142fc0ff112bdba`（个人主体）
> **云开发环境**：`dolce-d0g4g643258589ae3`（上海，运行时 `Nodejs16.13`，`wx-server-sdk ~2.6.3`）
> **依据文档**：`WAVE0_COMPLIANCE.md`、`docs/wechat/CLOUD-LIBRARY-SCHEMA.md`、`docs/wechat/cloudbase-security-rules.json`、`docs/wechat/LICENSES.md`

---

## 一、微信公众平台（`mp.weixin.qq.com`）账号持有者前置必办项

正式提交微信审核前，必须由 `wx9142fc0ff112bdba` 账号持有者在公众平台后台完成以下 4 项配置：

- [ ] **1. 小程序备案（ICP 备案）**：确认 `wx9142fc0ff112bdba` 已完成工信部小程序备案并处于审核通过状态（中国大陆主体公开发布硬性前提）。
- [ ] **2. 服务类目配置**：仅配置个人主体开放的工具类目 **`工具 -> 效率`**（如平台额外开放，仅可补充 `工具 -> 信息查询` 或 `工具 -> 备忘录`）。
  - **严禁配置或触碰**：`社交`（社区/论坛/聊天/笔记）、`文娱`（音频/视频/音乐/网络视听）、`教育`（在线教育/培训）等需企业主体及前置许可证的类目。
- [ ] **3. 基础库最低版本设置**：在「开发管理 -> 开发设置 -> 基础库最低版本设置」中将线上最低基础库设为 **`2.32.3`**（确保 `wx.getPrivacySetting`、`wx.requirePrivacyAuthorize`、`wx.onNeedPrivacyAuthorization` 与 `wx.setInnerAudioOption({ speakerOn })` 完整可用；本地 `miniprogram/project.config.json` 保持 `touristappid` 不入库，真机预览/提审前在本地临时配置 `wx9142fc0ff112bdba`）。
- [ ] **4. 用户隐私保护指引配置（合规声明）**：在「设置 -> 服务内容声明 -> 用户隐私保护指引」中如实申报并审核通过以下三项权限：
  - **`scope.record`（麦克风）**：说明仅在用户点击「开始练唱」或「耳机延迟校准」时申请，录音 PCM 帧仅在本机内存中实时计算基频与音准，**绝不落盘、绝不向云端上传任何音频**。
  - **`chooseMessageFile` / `chooseMedia`（选中的聊天文件或照片）**：说明仅在用户主动导入本地 MusicXML / MXL / `.dolcechoir` / 乐谱照片或 PDF 时读取所选文件。
  - **可选云开发能力（`cloud`）**：说明仅用于用户主动发起的云端 PDF 识谱、个人曲谱元数据/XML 备份，以及经安全校验的私有排练同步工作区（本地练习历史 `dolce_practice_history_v1` 与小节书签 `dolce_bookmarks_v1` 永不上传）。

---

## 二、上海 CloudBase（`dolce-d0g4g643258589ae3`）就绪核验

在执行体验版上传与提审前，逐项核对上海云开发环境状态（绝不与 `bird-d7gv0ug76d3a7f68f` 混用环境或覆盖全局登录态）：

### 1. 安全规则落地（`docs/wechat/cloudbase-security-rules.json`）
- [ ] **数据库安全规则**：已在控制台逐集合应用 `cloudbase-security-rules.json` 的 `database` 规则：
  - `user_scores`：`{ "read": "doc._openid == auth.openid", "write": false }`
  - `curated_scores`、`user_score_uploads`、`omr_jobs`、`choirs`、`choir_members`、`choir_scores`、`share_tokens`、`share_snapshots`、`errata_inbox`、`abuse_reports`：全部设为 `{ "read": false, "write": false }`（全部经云函数校验 `ctx.OPENID` 后代为读写）。
- [ ] **云存储安全规则**：已在控制台应用 `storage` 规则：
  - `read` 与 `write` 仅对 `user-scores/`（限 `.xml` 正则）与 `omr-tmp/` 开放，且强制 `auth != null && resource.openid == auth.openid`。
  - `omr-results/`、`choir-scores/`、`share-scores/`、`user-scores-verified/`、`curated-scores/` 全前缀禁止客户端直接读写（仅允许云函数管理员 SDK 在鉴权后返回）。

### 2. 云函数部署与校验（`Nodejs16.13` + `wx-server-sdk ~2.6.3`）
- [ ] 前置构建已运行：`node scripts/build-wechat-vendor.mjs` 与 `node scripts/build-cloud-omr.mjs`，且两端依赖按锁文件安装。
- [ ] **`omr-pdf` 已部署**：运行时 `Nodejs16.13`、内存 `3072 MB`、超时 `60s`、定时触发器 `sweepExpired`（`0 0 * * * * *` 每小时清理过期任务与云存储对象）；`config.json` 已开启 `"permissions": { "openapi": ["security.msgSecCheck"] }`；代码强校验 `APPID === 'wx9142fc0ff112bdba'` 与 `ENV === 'dolce-d0g4g643258589ae3'`。
- [ ] **`score-library` 已部署**：运行时 `Nodejs16.13`、内存 `512 MB`、超时 `15s`；`config.json` 已开启 `"permissions": { "openapi": ["security.msgSecCheck"] }`；代码强校验 `APPID === 'wx9142fc0ff112bdba'` 与 `ENV === 'dolce-d0g4g643258589ae3'`；所有跨用户可见文本均通过 `security.msgSecCheck` v2（严格要求 `res.result.suggest === 'pass'`，失败即拦截），且 `reportAbuse` 独立举报通道不被内容审查反拦截。

### 3. MongoDB 索引与 TTL 自动清理
- [ ] **`omr_jobs`**：
  - TTL 索引：`{ expireAt: 1 }`，`expireAfterSeconds: 0`（文档写入 `expiresAt + 24h`，确保 `sweepExpired` 定时任务先删除云存储对象后再由 TTL 兜底删库）。
  - 查询索引：`{ _openid: 1, status: 1, expiresAt: 1 }`、`{ _openid: 1, createdAt: 1 }`、`{ expiresAt: 1 }`。
- [ ] **`user_score_uploads`**：TTL 索引 `{ expiresAt: 1 }`，`expireAfterSeconds: 0`（15 分钟上传预留过期清理）。
- [ ] **`share_tokens`**：唯一索引 `{ token: 1 }` + TTL 索引 `{ expireAt: 1 }`，`expireAfterSeconds: 0`。
- [ ] **`share_snapshots`**：唯一索引 `{ token: 1 }` + TTL 索引 `{ expireAt: 1 }`，`expireAfterSeconds: 0`（24 小时单次领取快照，TTL 为 `expiresAt + 24h`）。
- [ ] **`curated_scores` / `choirs` / `choir_members` / `choir_scores` / `errata_inbox` / `abuse_reports`**：按 `docs/wechat/CLOUD-LIBRARY-SCHEMA.md` 建齐唯一索引与查询索引。

### 4. 云存储 24 小时生命周期规则（控制台配置）
- [ ] 已为存储桶以下 3 条**暂存前缀**配置 **1 天（24 小时）自动删除**生命周期规则（兜底回收客户端断网/强杀遗留的孤儿文件）：
  - `omr-tmp/` -> 创建/修改后 24 小时（1 天）自动删除
  - `omr-results/` -> 创建/修改后 24 小时（1 天）自动删除
  - `user-scores/` -> 创建/修改后 24 小时（1 天）自动删除
- [ ] **确认未误配至持久前缀**：`user-scores-verified/`、`choir-scores/`、`share-scores/`、`curated-scores/` 严禁设置自动过期删除规则。

---

## 三、档位配置（Tier 1 / 降级开关）与审核员测试路径

### 1. 当前激活档位与秒切降级开关（`miniprogram/utils/cloud-config.js`）
当前提审默认配置为 **Tier 1（工具型私有排练同步工作区）**：
```js
const CLOUD_ENV_ID = 'dolce-d0g4g643258589ae3';
const TIER_MODE = 'tier1';
const ENABLE_CHOIR_WORKSPACE = true;
const ENABLE_CLOUD_SHARE = true;
```
- **去社交化核验**：无公开团广场、无公开搜索目录、无成员头像/个人主页、无成员私信或开放评论墙；团内仅展示声部标签与匿名排练代号；全部跨用户文本经 `msgSecCheck v2` 校验，并内置独立 `举报违规内容`（`reportAbuse`）自动下架通道。
- **应急一键降级开关**（如公众平台类目或审校要求收紧，无需重写页面逻辑即可秒切）：
  - **切至 Tier 2（仅 24 小时单次领取点对点快照，关闭合唱团与成员列表）**：修改 `miniprogram/utils/cloud-config.js` 为 `TIER_MODE = 'tier2'`、`ENABLE_CHOIR_WORKSPACE = false`、`ENABLE_CLOUD_SHARE = true`（云端 `score-library` 环境变量同步设为 `TIER_MODE=tier2`）。
  - **切至 Tier 3（纯单机 + 个人云备份终态，零跨用户分发）**：修改 `miniprogram/utils/cloud-config.js` 为 `TIER_MODE = 'tier3'`、`ENABLE_CHOIR_WORKSPACE = false`、`ENABLE_CLOUD_SHARE = false`（云端同步设为 `TIER_MODE=tier3`，同时禁用所有旧分享令牌与合唱团接口）。

### 2. 版权隔离与审核员测试路径（提审备注参考）
- [ ] **零版权排练谱确认**：已核验 `miniprogram/data/rehearsal-pack.js` 不存在，`miniprogram/`、`cloudfunctions/`、`public/` 及 Git 提交历史均不含任何非公版排练谱（《七律·长征》《今朝》《身骑白马》仅存在于 `.gitignore` 忽略的本地 `testdata/choir/`）；`docs/wechat/LICENSES.md` 与 `pages/about` 完整同步《茉莉花》《四声部练习曲》《欢乐颂》、FluidR3（CC BY 3.0）、Bravura（SIL OFL 1.1）、`fflate`（MIT）、`pdf-lib`/`pako`（MIT / MIT AND Zlib）、`pitchy`（0BSD）。
- [ ] **审核员演示路径（全部基于 CC0 / 公版曲目）**：
  1. **曲库与练唱闭环**：首页（`pages/select/select`）打开内置公版 CC0 示例曲《茉莉花》（或云端精选《欢乐颂》），进入横屏/竖屏曲谱工作台查看五线谱与简谱混排、切换声部试听与声部混音、体验「耳机延迟校准」与本机实时音准测唱（若拒绝麦克风授权，自动无阻降级为纯看谱听音跟随模式）。
  2. **导入与 PDF 导出**：在「导入」Tab 导入本地 MusicXML / MXL / `.dolcechoir` 或 CC0 PDF 乐谱，确认声部后于工作台导出离线矢量 PDF。
  3. **Tier 1 私有排练同步演示（仅 Tier 1 开启时）**：新建 CC0 测试排练团（不设公开广场），发布 CC0 示例谱并生成一次性邀请码；用第二个测试微信号通过邀请码入团、查看只读团谱、提交结构化音准勘误并体验 `举报违规内容` 自动拦截机制。

---

## 四、包体积红线与上线前实测登记

微信官方单包硬上限为 **严格小于 `2,097,152` 字节（`< 2.00 MiB`，恰好 `2,097,152 B` 即判失败）**，全包总量上限 `<= 30 MiB`（`31,457,280 B`）。

### 1. 最新静态检查基线（`node scripts/verify-wechat.mjs` -> `LOCAL-CHECK.md`，725/725 项通过）

| 包名 | 根目录 | 静态体积 | 硬上限（严格 `<`） |
|---|---|---|---|
| 主包 | `miniprogram/`（不含已注册分包） | `573,994 B` (`0.55 MiB`) | `< 2,097,152 B` (`< 2.00 MiB`) |
| `score` 分包 | `subpackages/score` | `1,274,717 B` (`1.22 MiB`) | `< 2,097,152 B` (`< 2.00 MiB`) |
| `practice` 分包 | `subpackages/practice` | `902,086 B` (`0.86 MiB`) | `< 2,097,152 B` (`< 2.00 MiB`) |
| `omr` 分包 | `subpackages/omr` | `1,043,085 B` (`0.99 MiB`) | `< 2,097,152 B` (`< 2.00 MiB`) |
| `choir` 分包 | `subpackages/choir` | `46,700 B` (`0.04 MiB`) | `< 2,097,152 B` (`< 2.00 MiB`) |
| **合计总包** | 主包 + 4 分包 | `3,840,582 B` (`3.66 MiB`) | `<= 30 MiB` (`31,457,280 B`) |

### 2. 微信开发者工具实际上传包体积与真机门禁（提审前实测填写）

> 说明：静态文件大小不等于微信开发者工具压缩编译后的实际分包上传体积。提审前必须在 Mac 端执行 `./scripts/sync-preview.sh dolce` 并用 `wechatide` 针对 `wx9142fc0ff112bdba` 核对实际编译产物大小：

- [ ] 开发者工具编译无报错、Console 零未捕获异常、Network 零越权请求
- [ ] 开发者工具实测主包上传体积：`______ B`（必须 `< 2,097,152 B`）
- [ ] 开发者工具实测各分包上传体积：`score ______ B`、`practice ______ B`、`omr ______ B`、`choir ______ B`（每包必须 `< 2,097,152 B`）
- [ ] `node --test tests/wechat/e2e/outbound-privacy.test.cjs` 5 条路径出站零音频/零书签/零练唱历史审计通过
- [ ] iOS + Android 真机体验版走查通过（`SPIKE-RESULTS.md` 已登记机型、微信版本、基础库版本与 3 组基线核验）
- [ ] 账号持有者最终拍板批准上传体验版 / 提交微信审核
