# 小程序发布包许可清单（随实际包含内容更新）

首版实际包含项（含主包与分包）：

| 内容 | 来源/版本 | 许可 | 履行方式 |
|---|---|---|---|
| 上游 Dolce 代码与文档 | lodebar2026/dolce（Fork: Jiyu-666/dolce-choir） | MIT，Copyright (c) 2026 lodebar2026 | 仓库根 LICENSE 全文保留；小程序「关于与开源许可」页展示 |
| 合唱扩展（feat/choir-v1） | 本 Fork | 同上游 MIT | 同上 |
| 音分/音准统计逻辑 | src/choir/comparison.ts 移植 | 同上游 MIT | 同上 |
| 纯本地离线扫描五线谱识别分包 | `src/rasteromr/` + `src/omr/wechat_bridge.ts`（内置字形模板，无网络/无 ONNX）→ `miniprogram/subpackages/omr/rasteromr.js` | 同上游 MIT（Dolce） | 仓库根 LICENSE 全文保留；关于页列名说明 |
| MPM 基频检测算法 | 按 pitchy 4.1.0（Ian Cleary，0BSD）算法重写，MPM 论文 McLeod & Wyvill | 0BSD | 关于页列名与链接；重写代码保留来源注记 |
| 旧版测试曲《四声部练习曲》 | 本仓库自制（public/choir/demo.musicxml 同内容） | CC0 | 显式 ID 回归测试 |
| 示例曲《茉莉花》 | 江苏传统民歌，本仓库原创 SATB 和声与双谱表钢琴伴奏。 | 传统词曲公版，编配 CC0 1.0 | MusicXML 内嵌出处与许可。[传统旋律谱例](https://en.wikipedia.org/wiki/Mo_Li_Hua#Melody) |
| 裁剪版 FluidR3 GM 三角钢琴采样 | `public/redist/soundfont/acoustic_grand_piano-mp3.js` 原样再分发、未改编码；由 `scripts/trim-soundfont.mjs` 裁成 23 键（E2–C6，步长 2 半音，742 KiB）→ `miniprogram/subpackages/practice/piano/samples.js` | **CC BY 3.0**，Frank Wen（FluidR3_GM.sf2），midi-js-soundfonts（Benjamin Gleitzman）转制 | `miniprogram/subpackages/practice/piano/LICENSE.txt` 收录署名原文并随包分发；关于页列名、许可与来源链接；采样文件头注明来源与 sha256 |
| 起音 / 预备拍合成音 | WebAudio 振荡器合成的短音，未分发采样 | 自制 | 无需署名；采样不可用时「试听旋律」明确标注使用合成音，不冒充钢琴音色 |
| fflate 0.8.3（解压/压缩） | 编入 `vendor/performance.js`（`.dolcechoir` 工程打包/解包）、`vendor/inflate.js`（PDF FlateDecode 图片流解压）与 `subpackages/score/pdflib.js`（`zlibSync` PNG 压缩） | **MIT**，Copyright (c) 2026 Arjun Barrett | 关于页列名与来源链接；本清单登记；`node_modules/fflate/LICENSE` 全文在仓库依赖中可查 |
| pdf-lib 1.17.1（离线多页谱面 PDF 导出） | 编入 `miniprogram/subpackages/score/pdflib.js`；含传递运行时依赖 `@pdf-lib/standard-fonts` `1.0.0`、`@pdf-lib/upng` `1.0.1`、`pako` `1.0.11` | **MIT**（Copyright (c) 2019 Andrew Dillon，`https://pdf-lib.js.org`；`@pdf-lib/standard-fonts` / `@pdf-lib/upng` 为 MIT；`pako` 为 MIT AND Zlib） | 关于页列名与来源链接；本清单登记；`node_modules/pdf-lib/LICENSE.md` 全文可查 |
| Bravura / Bravura Text 1.37 矢量轮廓与度量 | 从 `public/redist/Bravura.otf`、`BravuraText.otf` 与 `bravura_metadata.json` 提取字形矢量路径与裁剪度量至 `src/wechat/smufl_paths.ts` → 编入 `miniprogram/subpackages/score/layout.js`（不随包分发 `.otf`/`.woff2` 字体二进制） | **SIL Open Font License 1.1**（Daniel Spreadbury / Steinberg，`https://scripts.sil.org/OFL`） | 仓库根 `LICENSE` 与 `public/redist/` 保留 SIL OFL 1.1 署名与保留字体名称说明；关于页列名与说明 |

后续里程碑涉及、尚未纳入发布包的待核实项（沿用 docs/choir/DEPENDENCIES.md 结论）：

| 内容 | 状态 |
|---|---|
| ~~FluidR3 GM 钢琴采样~~ | **已纳入本版**（见上表），CC BY 3.0 署名已履行；后续 MP3 导出复用同一份采样，不新增义务 |
| ~~Bravura / Bravura Text 音乐字形~~ | **已通过矢量轮廓提取纳入分包 `subpackages/score/layout.js`**（见上表），未随包分发 `.otf` 字体文件，已履行 SIL OFL 1.1 署名与保留名称说明 |
| PaddleOCR / onnxruntime（Apache-2.0） | **未随包分发、未启用**：扫描版五线谱识别在小程序端使用内置纯 JS 字形模板（MIT），不依赖外部模型或云服务 |
| lamejs 1.2.1（LGPL-3.0） | 编入小程序包产生 LGPL 分发义务（提供可重链接模块/源码获取方式）；待后续 MP3 导出里程碑定案，当前未随包分发 |
| musicpp 移植部分注记 | 源码注记待逐处核实；已随 `src/mixed/` 保留 MIT 上游注记 |
| qrcode / supabase-js（均 MIT） | 分享里程碑纳入（首版纯本地离线，当前未随包分发） |

来源未核实的资源不使用、不列入发布包；不代用户作授权承诺。
