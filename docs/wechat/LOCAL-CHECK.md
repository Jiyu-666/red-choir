# 小程序本地静态自检报告

> 由 `node scripts/verify-wechat.mjs` 生成，每次复跑覆盖本文件。
> 生成时间：2026-12-06T12:20:51.052Z
> **范围声明**：这是源码与配置的静态检查，**不等于**微信开发者工具原生编译、模拟器运行、真机运行或性能验证；后者见 `SPIKE-RESULTS.md` 与 `RUNNING.md` 的真机清单，当前仍未执行。

## 结果总览

| 项 | 结果 |
| --- | --- |
| 检查通过项 | 725 |
| 失败 | 0 |
| 警告（外部条件 / 可选文件） | 1 |
| 主包体积（不含已注册分包） | 577045 B (0.55 MiB) / < 2 MiB |
| 分包数 / 分包总体积 | 4 个 / 3.12 MiB |
| 总包体积（主包 + 全部分包） | 3.67 MiB / 30 MiB |
| JS / JSON / WXML / WXSS 文件数 | 66 / 18 / 11 / 12 |
| app.json 注册页面数 | 4（主包）+ 7（分包） |

## 分包体积明细

| 分包名称 | 根目录 | 页面数 | 体积 |
| --- | --- | --- | --- |
| score | `subpackages/score` | 1 | 1275401 B (1.22 MiB) / < 2 MiB |
| practice | `subpackages/practice` | 2 | 902505 B (0.86 MiB) / < 2 MiB |
| omr | `subpackages/omr` | 2 | 1043825 B (1.00 MiB) / < 2 MiB |
| choir | `subpackages/choir` | 2 | 46700 B (0.04 MiB) / < 2 MiB |

| 检查项 | 通过数 | 失败数 |
| --- | --- | --- |
| JS 语法 | 66 | 0 |
| JSON 解析 | 18 | 0 |
| 页面文件 | 22 | 0 |
| 工程根 | 4 | 0 |
| 分包配置 | 4 | 0 |
| WXML 标签配对 | 11 | 0 |
| WXML 事件绑定 | 224 | 0 |
| WXML 资源 | 0 | 0 |
| require 路径 | 148 | 0 |
| require.async 路径 | 20 | 0 |
| 分包隔离 | 148 | 0 |
| tabBar | 4 | 0 |
| tabBar 跳转 | 9 | 0 |
| 跳转目标 | 39 | 0 |
| 自定义组件 | 0 | 0 |
| 主包体积 | 1 | 0 |
| 分包体积 | 4 | 0 |
| 总包体积 | 1 | 0 |
| 许可 | 1 | 0 |
| 品牌文案 | 1 | 0 |

## 失败明细

无。

## 警告（未覆盖 / 外部条件）

- **IDE**：未检测到微信开发者工具 CLI（/Applications 与 ~/Applications 默认位置）；未执行原生编译、模拟器与真机调试
- **运行时能力**：录音 PCM 帧、WebAudio MP3 解码、`canvas type="2d"` 同层渲染与滚动、`wx.loadFontFace`、`WXWebAssembly` 外部 `.wasm`、分包与下载域名、真机音频延迟，静态检查均无法判定，状态见 `SPIKE-RESULTS.md`。
- **原生编译**：未检测到微信开发者工具 CLI，未执行 WXML/WXSS 编译、模拟器与真机调试。

## 复跑

```bash
node scripts/verify-wechat.mjs
node --test "tests/wechat/*.test.cjs"
npm test
```

