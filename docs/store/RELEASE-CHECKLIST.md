# Red Choir v1.1.3 — 海内外应用商店发布清单（路线 A：离线专业版）

本清单面向 **Apple App Store（海外优先，备案后可开中国区）**、**Google Play** 及 **macOS / Windows 桌面端（Tauri）**。

## 1. 应用基本信息（已写入原生工程）

| 字段 | 配置值 |
| --- | --- |
| App Name | Red Choir（中文副名：石榴红练唱器） |
| Bundle ID / Application ID | `io.github.jiyu666.redchoir` |
| Version / Build | `1.1.3` / `1` |
| 离线隐私策略页 | `public/privacy.html`（构建后位于 `out/dist/privacy.html`，可随 GitHub Pages 发布为 `https://jiyu-666.github.io/red-choir/privacy.html`） |
| iOS 麦克风说明 | `NSMicrophoneUsageDescription` 已写入 `ios/App/App/Info.plist` |
| iOS 免加密出口申报 | `ITSAppUsesNonExemptEncryption = false` 已写入 `Info.plist` |
| Android 权限声明 | `RECORD_AUDIO`、`MODIFY_AUDIO_SETTINGS` 已写入 `AndroidManifest.xml`（麦克风设为非强制硬件，兼容平板） |

---

## 2. 商店隐私问卷填报口径（零账号离线版）

- **Apple App Store — App Privacy**：选择 **Data Not Collected（不收集任何数据）**。审核备注写明麦克风仅用于本机实时音准检测，不录存、不上传、无账号体系。
- **Google Play — Data Safety**：选择 **No（不收集、不共享用户数据）**；声明无广告 SDK、无定位、无第三方追踪。
- **应用分类**：Music（音乐）。年龄分级：4+ / Everyone。

---

## 3. 打包与上传步骤

### A. 同步最新网页构建到 iOS 与 Android 原生壳

```bash
npm run mobile:sync
```

### B. iOS App Store（需在 Mac 上安装完整 Xcode）

1. 在 Mac App Store 安装完整 **Xcode**，并执行 `sudo xcode-select -s /Applications/Xcode.app/Contents/Developer`。
2. 拉取本仓库并执行 `npm ci && npm run mobile:sync && npm run mobile:ios`（无需安装 CocoaPods，工程已配置原生 Swift Package Manager）。
3. 在 Xcode 中选中 `App` Target → **Signing & Capabilities** → 选择你的 Apple Developer Team（\$99/年）。
4. 顶部设备选 **Any iOS Device (arm64)** → 菜单 **Product → Archive** → **Distribute App → App Store Connect** 上传。
5. 如需同步开放 **中国区 App Store**，在工信部 / 阿里云 / 腾讯云完成 App ICP 备案后，将备案号填入 App Store Connect 的合规信息即可勾选中国大陆地区。

### C. Google Play（Android AAB）

1. 安装 **Android Studio**（含 JDK 17+ 与 Android SDK），执行 `npm run mobile:android`。
2. 生成发布签名密钥（仅生成一次，妥善离线保管，**切勿提交到 git**）：
   ```bash
   keytool -genkeypair -v -keystore redchoir-upload.jks -keyalg RSA -keysize 2048 -validity 10000 -alias upload
   ```
3. 在 Android Studio 中选 **Build → Generate Signed App Bundle / APK → Android App Bundle (AAB)** 输出 `app-release.aab`。
4. 上传至 Google Play Console（\$25 一次性注册费）。注意：2023 年 11 月后注册的个人开发者账号需先经过 **12 名测试员连续 14 天封闭测试** 方可申请正式版发布。

### D. 桌面端（macOS / Windows，GitHub Releases）

- 工程 `src-tauri/tauri.conf.json` 已更新为 `Red Choir v1.1.3`（`io.github.jiyu666.redchoir`）。
- 在安装 Rust 工具链的 macOS / Windows 机器上执行 `npm run tauri build`，即可生成 `.dmg` / `.msi` / `.exe` 安装包直接挂到 GitHub Releases。

---

## 4. 上架前最后待办（仅需你准备的素材）

- [x] 准备一张 1024×1024 无透明底 App 图标（已生成并替换）（替换 `ios/App/App/Assets.xcassets/AppIcon.appiconset/` 与 `android/app/src/main/res/mipmap-*/` 默认图标）
- [ ] 在 Mac 安装完整 Xcode 并登录 Apple Developer 账号（\$99/年）
- [ ] 注册 Google Play Console 账号（\$25 一次性）
- [ ] 用 iPhone 6.7" 模拟器 / 真机截 3–5 张实机功能截图上传商店详情页
