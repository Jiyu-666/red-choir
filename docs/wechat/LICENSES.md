# 小程序发布包与云端内置曲库许可清单（随实际包含内容更新）

本清单覆盖微信小程序（AppID `wx9142fc0ff112bdba`）主包、四个分包（`score`、`practice`、`omr`、`choir`）及云端精选内置曲库（`cloudfunctions/score-library/curated-seed.js`）实际包含与分发的全部代码、曲谱、采样与字体轮廓资产，并与 `miniprogram/pages/about/about`（`branding.about`）保持同步。

## 一、首版实际包含项（主包、分包与云端内置精选）

| 内容 | 来源 / 版本 / 位置 | 许可 | 履行方式 |
|---|---|---|---|
| 上游 Dolce 与 Red Choir 代码及文档 | `lodebar2026/dolce`（Fork: `Jiyu-666/red-choir` / `dolce-choir`） | **MIT**，Copyright (c) 2026 lodebar2026 | 仓库根 `LICENSE` 全文保留；小程序「关于与开源许可」页展示 |
| 合唱扩展与音准对比逻辑 | `feat/choir-v1`、`src/choir/comparison.ts` 移植 | **MIT**（同上游 Dolce） | 同上 |
| 纯本地离线扫描五线谱识别分包 | `src/rasteromr/` + `src/omr/wechat_bridge.ts`（内置纯 JS 字形模板，无网络/无 ONNX）→ `miniprogram/subpackages/omr/rasteromr.js` | **MIT**（同上游 Dolce） | 仓库根 `LICENSE` 全文保留；关于页列名说明 |
| MPM 基频检测算法（`pitchy` 4.1.0） | `miniprogram/subpackages/practice/utils/pitch.js`（按 `pitchy` 4.1.0，Ian Cleary 算法重写；MPM 论文 McLeod & Wyvill） | **0BSD** | 关于页列名与说明；源码头部保留 `pitchy 4.1.0` / `0BSD` 来源注记 |
| 示例曲《茉莉花》 | `public/choir/jasmine-flower.musicxml` → `miniprogram/data/demo-catalog.js` & `cloudfunctions/score-library/curated-seed.js`（江苏传统民歌，本仓库原创 SATB 和声与双谱表钢琴伴奏） | 传统词曲公有领域（PD）+ 编配 **CC0 1.0** | MusicXML 内嵌出处与许可；关于页署名说明。[传统旋律谱例](https://en.wikipedia.org/wiki/Mo_Li_Hua#Melody) |
| 旧版测试曲《四声部练习曲》 | `public/choir/demo.musicxml` → `miniprogram/data/demo-xml.js`（Dolce Choir 原创 4 小节 SATB 热身练习） | **CC0 1.0** | MusicXML 内嵌 CC0 声明；显式 ID 回归测试 |
| 云端精选《欢乐颂》（Ode to Joy） | `cloudfunctions/score-library/curated-seed.js`（Beethoven Symphony No. 9 Op. 125，1824 年终乐章主题；8 小节 SATB + Piano 纯器乐/唱名编配，不含任何受版权保护译词） | 公有领域主题（PD）+ **CC0** 编配 | `curated-seed.js` 内嵌 `<rights>Public-domain theme; CC0 arrangement</rights>` 声明；本清单与关于页同步登记 |
| 裁剪版 FluidR3 GM 三角钢琴采样 | `public/redist/soundfont/acoustic_grand_piano-mp3.js` 原样再分发、未改编码；经 `scripts/trim-soundfont.mjs` 裁为 23 键（E2–C6，步长 2 半音，742 KiB）→ `miniprogram/subpackages/practice/piano/samples.js` | **CC BY 3.0**（Frank Wen `FluidR3_GM.sf2`；`midi-js-soundfonts` Benjamin Gleitzman 转制，`https://creativecommons.org/licenses/by/3.0/us/`） | `miniprogram/subpackages/practice/piano/LICENSE.txt` 收录署名原文并随 `practice` 分包分发；关于页列名、作者、许可与来源链接；采样文件头注明来源与 sha256 |
| 起音 / 预备拍合成音 | WebAudio 振荡器实时合成短音，未分发采样 | 自制（**MIT**） | 无需第三方署名；采样不可用时界面明确标注使用合成音 |
| `fflate` 0.8.3（解压 / 压缩） | 编入 `miniprogram/vendor/performance.js`（`.dolcechoir` 打包解包）、`miniprogram/vendor/inflate.js`（PDF FlateDecode / MXL 解压）与 `miniprogram/subpackages/score/pdflib.js`（`zlibSync` PNG 压缩） | **MIT**，Copyright (c) 2026 Arjun Barrett | 关于页列名与来源链接；本清单登记；`node_modules/fflate/LICENSE` 全文可在仓库依赖中查验 |
| `pdf-lib` 1.17.1 及其传递依赖 | 编入 `miniprogram/subpackages/score/pdflib.js`（离线多页矢量谱面 PDF 导出），含传递运行时依赖 `@pdf-lib/standard-fonts` `1.0.0`、`@pdf-lib/upng` `1.0.1`、`pako` `1.0.11` | **MIT**（`pdf-lib` Copyright (c) 2019 Andrew Dillon，`https://pdf-lib.js.org`；`@pdf-lib/standard-fonts` 与 `@pdf-lib/upng` 为 **MIT**；`pako` 为 **MIT AND Zlib**） | 关于页列名与来源链接；本清单登记；`node_modules/pdf-lib/LICENSE.md` 全文可查 |
| Bravura / Bravura Text 1.37 矢量轮廓与度量 | 从 `public/redist/Bravura.otf`、`BravuraText.otf` 与 `bravura_metadata.json` 提取字形矢量路径与裁剪度量至 `src/wechat/smufl_paths.ts` → 编入 `miniprogram/subpackages/score/layout.js`（小程序包内**不随包分发** `.otf` / `.woff2` 字体二进制） | **SIL Open Font License 1.1**（**SIL OFL 1.1**，Daniel Spreadbury / Steinberg，`https://scripts.sil.org/OFL`；Reserved Font Name: `Bravura`、`Bravura Text`） | 仓库根 `LICENSE` 与 `public/redist/` 保留 SIL OFL 1.1 署名与保留字体名称说明；关于页列名与保留名称声明 |

## 二、未随包分发 / 严格隔离项

| 内容 | 状态 |
|---|---|
| 排练非公版曲谱（`testdata/choir/`） | **严禁入包与入库**：`miniprogram/`、`cloudfunctions/`、`public/` 及 Git 历史中均不包含任何受版权保护排练谱（如《七律·长征》《今朝》《身骑白马》）；仅在 `.gitignore` 排除的 `testdata/choir/` 中保留本地离线测试夹具 |
| `PaddleOCR` / `onnxruntime`（Apache-2.0） | **未随包分发、未启用**：扫描版五线谱识别在小程序端使用内置纯 JS 字形模板（MIT），不依赖外部模型或原生引擎 |
| `lamejs` 1.2.1（LGPL-3.0） | **未随包分发**：待后续 MP3 导出里程碑定案后，再按 LGPL-3.0 履行可重链接模块与源码获取义务 |
| `public/og-image.png` | **未随包分发**：仅上游 Web 静态目录留存，小程序包不引用 |

来源未核实的资源不使用、不列入发布包；不代用户作授权承诺。
