# Clowder Android Shell (`ai.clowder.app`)

极薄原生 Kotlin 壳，直接内嵌并复用 `web/dist` 中的 `MobileRelayApp` 前端，保持端到端加密与会话状态单一真源。

## 核心架构

- **虚拟本地托管（`LocalAssetServer`）**：将 APK 内 `assets/web/` 托管在固定安全源 `http://clowder.localhost/`：
  - 满足 Chromium Secure Context 要求，`crypto.subtle`（ECDSA/ECDH P-256 + AES-256-GCM）与 `IndexedDB` 持久稳定；
  - 协议为 `http:`，天然允许同一局域网下的 `ws://<LAN-IP>:18991/friends/v1/tunnel` 直连（无需降级 WebView 混合内容策略）；
  - 仅在 `http://clowder.localhost` 下加载站内内容，外部链接统一交由 Chrome Custom Tabs / 系统浏览器打开。
- **原生能力桥（`AndroidBridge` ↔ `web/src/lib/androidBridge.ts`）**：
  - 离线原生扫码（CameraX + ZXing，无 Google Play Services 依赖）；
  - 系统返回手势逐层退栈（灯箱 → 弹窗/抽屉 → 话题 → 子页 → 主 Tab）；
  - 系统分享接收（`ACTION_SEND` / `ACTION_SEND_MULTIPLE`），经一次性 token 流式回传给当前或选定话题输入框；
  - 下载文件分块直写系统 `Download/Clowder/`（`MediaStore`）；
  - 网络类型变化监听（Wi-Fi ↔ 蜂窝自动探活与直连/中继切换）；
  - 用户可开关的轻量前台保活服务（`RelayKeepAliveService`）与高优先级系统通知（点击直跳原主机与原话题）。

## 构建与安装

需准备 JDK 17、Gradle 8.11+ 与 Android SDK（`platforms;android-35`、`build-tools;35.0.0`）：

```bash
# 编译 Debug APK（自动构建并同步 web/dist）
make android-apk

# 直接安装到已连接 ADB 的安卓手机
make android-install

# 编译 Release APK（自动加载 ~/.config/clowder/android-signing.env，缺失时本地回退 debug 签名）
make android-apk ANDROID_VARIANT=release

# 发版强校验签名模式（未配置正式 keystore 时直接失败，scripts/release-local.sh 默认启用）
make android-apk ANDROID_VARIANT=release ANDROID_REQUIRE_SIGNING=1 ANDROID_VERSION_NAME=2.1.3-beta.1
```

Release 签名配置（优先读环境变量，其次自动读取 `~/.config/clowder/android-signing.env`，均不提交进仓库）：
- `CLOWDER_ANDROID_KEYSTORE`（推荐放 `~/.config/clowder/android-release.jks`，权限 `0600`）
- `CLOWDER_ANDROID_KEYSTORE_PASSWORD`
- `CLOWDER_ANDROID_KEY_ALIAS`
- `CLOWDER_ANDROID_KEY_PASSWORD`
