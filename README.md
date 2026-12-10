<div align="center">

# Red Choir · 石榴红练唱器

**中文** | [English](README.en.md)

[![Version](https://img.shields.io/badge/version-v1.1.3-982d3d?style=flat-square)](README.md)
[![License: MIT](https://img.shields.io/badge/license-MIT-2b2420?style=flat-square)](LICENSE)
[![Notation](https://img.shields.io/badge/notation-Pure%20Jianpu%20%2B%20SATB%20Mixed-c0392b?style=flat-square)](#双视图出版级制谱与导出)
[![Privacy](https://img.shields.io/badge/audio-Local--First%20Pitch%20Engine-216e4e?style=flat-square)](#隐私与本地优先设计)

**面向合唱团日常排练的四声部（SATB）制谱、双视图排版、实时跟唱判分与团内协作平台**

同一份乐谱模型，一键切换**中国合唱标准纯简谱**与**五线谱＋简谱混排总谱**；  
支持**一二声部纯黑叠写**、**分部独立实时音准评分**、**四声部混音伴奏**与**矢量 PDF 打印导出**。

</div>

<br/>

![Red Choir v1.1.3 双视图排版对比：专业合唱纯简谱 vs 五线谱简谱混排](docs/images/hero-dual-engraving.png)

<sub>由 Red Choir v1.1.3 实时排版引擎渲染（公版四声部《茉莉花》CC0 演示编配）：左图为专业合唱纯简谱视图，右图为 Bravura 五线谱与简谱同拍混排视图；底部男低声部展示了中国合唱高八度记法与一二声部纯黑上下叠写效果。</sub>

---

## 核心能力全景

![Red Choir 四大核心能力全景](docs/images/workflow-overview.png)

---

## 功能详解

### 1. 双视图出版级制谱与导出

| 能力 | 功能说明 |
| --- | --- |
| **专业合唱纯简谱视图** | 对齐国内正式合唱简谱出版规范：左上角调号拍号、左侧 `S. / A. / T. / B.` 合唱连谱括号、方框小节号、按数字高度裁切的干净小节线与统一歌词基线，自动隐藏钢琴大谱表干扰。 |
| **男低高八度标准记法** | 针对单谱表低音谱号人声（男低）自动采用中国合唱习惯高八度记谱，告别满屏倍低音点；同时放音合成与实时音准判分严格保持真实发声音高。 |
| **一二声部纯黑上下叠写** | 遇到声部分部（如男低一 / 男低二、女高一 / 女高二）时，以纯黑叠写形式同屏直看，连线、延音线、减时线与八度点自动避让防撞，无需来回切换声部页面。 |
| **五线谱＋简谱混排总谱** | 基于 Bravura / SMuFL 矢量音乐字体，将五线谱与简谱数字、歌词按拍点逐音垂直对齐，按真实墨迹包围盒自动计算行距并防重叠分页。 |
| **矢量 PDF 与分声部音轨导出** | 一键导出打印友好的高清矢量 **PDF / PNG**（同时支持纯简谱与混排双视图），并支持本地钢琴采样离线渲染四声部独立 **MP3 + MIDI** 练习音频包。 |

---

### 2. 分声部练唱与实时音准判分

![四声部独立混音与一二声部实时跟唱判分工作台](docs/images/practice-workbench.png)

- **一二声部独立判分与导唱**：看谱与练唱谱面始终保持清晰的双声部纯黑叠写；进入跟唱模式后，分部声部自动提供**一声部 / 二声部**切换，实时音准指针、音分偏差评估、小节准确度与领唱音轨严格跟随所选声部，齐唱小节自动回落一声部不丢音。
- **四声部＋钢琴伴奏混音台**：支持女高、女低、男高、男低与钢琴伴奏五轨独立**静音（M）/ 独奏（S）/ 音量调节**，配合起音提示、预备拍、BPM 自由变速与半音移调，轻松适应不同排练阶段。
- **统一演奏时钟与高效回练**：播放、音频导出与跟唱判分共享同一套反复展开与分段拍秒时钟（`TempoClock`），支持小节书签、**AB 区间循环**、**耳机延迟校准**，唱完自动标出薄弱小节一键回练。

---

### 3. 多格式导谱、智能识谱与原图校对

- **多格式乐谱导入**：支持导入 **MusicXML**、123 简谱、ABC、JP-Word（`.jpwabc`）、番茄 / 诗歌本文本谱、Muse（`.jcx`）以及工程包（`.dolcechoir` / `.dolcepractice`）。
- **离线 OMR 识谱引擎**：支持解析五线谱矢量 PDF、扫描件与简谱图片，支持多页合唱谱断点续传导入。
- **显式 SATB 声部确认**：自动区分女高、女低、男高、男低与钢琴伴奏（自动过滤独立钢琴谱与水印干扰），遇到多速度冲突、未知反复或声部歧义时显式拦截提示，绝不静默瞎猜旋律。
- **逐小节原图对照微调**：识别置信度存疑的小节自动高亮标黄，点击即可对照原始乐谱图像快速修正音高、时值与歌词。

---

### 4. 合唱团排练协作空间

- **分级角色管理**：支持**团长 / 声部长 / 团员**角色协同，清晰呈现所属合唱团与个人声部归属。
- **云端团谱库与自动版本覆盖**：团谱统一发布、置顶与共享分发；当团内修订更新新版乐谱后，团员端自动识别版本变更并覆盖刷新旧缓存，确保全团永远练同一版最新谱子。
- **排练闭环工具**：内置排练签到、分声部作业提交与练唱进度追踪，帮助指挥与声部长直观掌握排练准备情况。

---

## 隐私与本地优先设计

- **人声全程本地计算**：实时基频追踪（MPM 算法）与音准评分完全在设备本地离线执行，日常跟唱不上传麦克风录音。
- **可控分享与版权边界**：支持个人本地曲库、受控团谱与可撤回只读分享链接，按乐谱授权属性自动管控转发与导出权限。

---

## 版本演进（v1.1.3）

| 版本 | 核心更新 |
| --- | --- |
| **v1.1.3** | 上线出版级**专业合唱纯简谱视图**；修正**男低高八度**中国合唱标准记法；统一**一二声部纯黑上下叠写**；新增练唱模式**一二声部独立实时判分**与版本更新公告提示。 |
| **v1.1.2** | 优化合唱团乐谱版本自动覆盖同步、声部分部识别与大谱表钢琴过滤策略。 |
| **v1.0.0** | 完整打通四声部混排总谱、独立混音器、半音移调、耳机延迟校准、多页识谱校对与合唱团排练协作工作流。 |

---

## 本地体验（Web / 桌面端）

需要 Node.js 22+：

```bash
# 安装依赖
npm ci

# 启动本地开发服务（含独立练习界面路由 #/practice/demo）
npm run dev

# 类型检查、核心单测与生产构建
npm run typecheck
npm test
npm run build
```

更多工程架构与数据契约说明见：[架构总览](docs/架构.md) · [数据契约](docs/choir/CONTRACTS.md) · [运行与部署](docs/choir/RUNNING.md)

---

## 开源致谢与许可

本项目采用 **MIT License** 开源（完整文本见 [LICENSE](LICENSE)），基于开源项目 **[悦谱 Dolce](https://github.com/lodebar2026/dolce)**（MIT License，Copyright (c) 2026 lodebar2026）二次开发，特此致谢原作者及以下上游开源项目与资源：

- **[Dolce](https://github.com/lodebar2026/dolce)**（MIT）—— 乐谱统一模型、多格式解析、离线 OMR 与五线谱 / 简谱排版引擎底座
- **[Bravura / SMuFL](https://github.com/steinbergmedia/bravura)**（Steinberg，SIL OFL 1.1）—— 音乐字体与字形元数据（详见 [LICENSE](LICENSE)）
- **FluidR3 GM 钢琴采样**（Frank Wen / midi-js-soundfonts，CC BY 3.0）—— 离线钢琴伴奏与试听采样
- **[Pitchy](https://github.com/ianprime0509/pitchy)**（0BSD）—— MPM 基频检测算法
- **[lamejs](https://github.com/zhuker/lamejs)**（LGPL-3.0）—— 本地 MP3 编码 Worker
- **[fflate](https://github.com/101arrowz/fflate)**（MIT）、**[PaddleOCR](https://github.com/PaddlePaddle/PaddleOCR)**（Apache-2.0）、**[onnxruntime-web](https://github.com/microsoft/onnxruntime)**、**[pdf.js](https://mozilla.github.io/pdf.js/)**、**[CodeMirror 6](https://codemirror.net/)**、**[Tauri 2](https://tauri.app/)**、**[Vite](https://vite.dev/)**、**[TypeScript](https://www.typescriptlang.org/)**

详细第三方依赖许可清单见 [docs/choir/DEPENDENCIES.md](docs/choir/DEPENDENCIES.md)。
