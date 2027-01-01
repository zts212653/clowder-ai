# 发版与官方中继部署指南

> 本文档为低频按需操作手册；日常代码合入 `main` 后的本机自更新见根目录 [AGENTS.md](../AGENTS.md)。

## 硬红线

- **发版禁止更新或重启用户本机版本**：本机用于开发，发版仅交付远端 GitHub Release（及按需更新官方中继），除非用户明确要求更新本机。
- **严禁空白或纯自动更新日志**：正式版与 Beta 版都必须在 `changelog.json` 顶部手写面向用户的中文条目，禁止只放 `Full Changelog` 或依赖 `--generate-notes`。

## 1. 补充更新日志（`changelog.json`）

在仓库根目录 `changelog.json` 顶部添加本次版本条目：
- 分类使用 `feature` / `improvement` / `fix`（面向用户的中文描述，与小黑笔记同构）。
- 版本频道约定：
  - 正式版：`vX.Y.Z`
  - Beta 预发布版：`vX.Y.Z-beta.N`（含 `-` 后缀时发布脚本自动标记 GitHub `Pre-release`，不抢占 `Latest`）。
- **Beta 转正式版必须收口 `changelog.json`**：Beta 期间按需追加 `X.Y.Z-beta.1`、`X.Y.Z-beta.2` 的简明中文要点；转正发布 `vX.Y.Z` 时，须将同基础版本的 `X.Y.Z-beta.*` 原地合并并删除，只保留面向正式用户的唯一汇总条目 `X.Y.Z`（`scripts/gen-changelog.mjs --check` 与 `--release-notes vX.Y.Z --strict` 硬拦未收口的残留 Beta 条目）。

## 2. Beta 安全气囊与自动退役规范

Beta 频道定位为面向作者多机与少量内测桌面端用户的 **1–3 天发版前安全气囊**，遵循零长期分支、到期即清原则：

- **单线 `main` + 占下一 patch 号**：所有改动合入 `main`，日常发版节奏为 `vX.Y.Z-beta.1` →（按需修补）`vX.Y.Z-beta.2` → 跑稳 1–3 天后原地转正 `vX.Y.Z`（重大改版再自然升 minor 为 `vX.(Y+1).0-beta.1` → `vX.(Y+1).0`）。
- **轻验发 Beta，全验转正式**：
  - **Beta 版（`vX.Y.Z-beta.N`）**：发布后由 [`.github/workflows/public-install.yml`](../.github/workflows/public-install.yml) 在 `ubuntu-latest` 与 `windows-latest` 自动执行公网匿名 6 步验收，配合在作者其他设备切换「Beta 版」走一次应用内更新自验；发版机无需再串行执行本地 `make verify-release`（仅在云端验收失败或经云端 `release.yml` 兜底未触发自动验收时手动补跑）。
  - **正式版（`vX.Y.Z`）**：收口 `changelog.json` 并发布后，除云端自动验收外，在本机补跑 `make verify-release TAG=vX.Y.Z` 完成本地强验收。
- **Beta 远端自动退役**：正式版 `vX.Y.Z` 发布并公开后，`scripts/release-local.sh` 自动删除 GitHub 上同基础版本的历史 `vX.Y.Z-*` Pre-release（保留底层 Git tag，传 `--keep-prereleases` 可跳过）；停在旧 Beta 的客户端直接升级至正式版 `vX.Y.Z`，无依赖风险。
- **Beta 客户端 14 天保质期提醒**：预发布版基于内嵌 `buildDate` 计算构建天数；超过 **14 天**仍未升级时，界面展示温和过期提醒引导检查更新（不阻断正常使用，正式版与源码开发版永不触发）。
- **翻车止血与回退**：若某 Beta 存在严重缺陷，立即在 GitHub 将该 Pre-release 改回 Draft 或删除以阻断新用户拉取，修复后直接向前发 `-beta.(N+1)` 覆盖；确需退回旧正式版时，桌面端下载上一正式版安装包覆盖，CLI 执行 `clowder update --version vX.Y.(Z-1) --force`。
- **历史兼容代码自然日退役（`compat(sunset: YYYY-MM-DD)`）**：
  - Beta 之间及 Beta 退回正式版不承诺永久兼容；正式版历史兼容代码、旧迁移分支与旧协议适配统一添加注释标记 `// compat(sunset: YYYY-MM-DD)`（Shell 脚本用 `# compat(sunset: YYYY-MM-DD)`），便于检索并按期清理历史包袱。
  - 需大范围清理远古 SQLite 历史迁移时，配合 `PRAGMA user_version` 校验最低支持世代，对超期古董库明确提示先经最后过渡版打开一次再升级，禁止静默损坏数据。

## 3. 本机一键发布全平台产物

**受保护的 `main`**：先提交 PR 更新 `changelog.json` 和 5 个版本文件（`build/desktop/windows/` 下的 `info.json`、`nsis/project.nsi`、`nsis/wails_tools.nsh`、`wails.exe.manifest`，以及 `web/package.json`；若本地还有待同步改动需一并发版，合并进同一笔准备 PR 一次过 CI，不拆成两轮串行 PR）。
合入后在干净的 `main` 上执行 `git pull --ff-only origin main`，核对发布提交，直接运行：

```bash
bash scripts/release-local.sh vX.Y.Z --skip-bump --skip-tests
# 本次发版同时需要更新官方中继时，附 --deploy-relay 与 GitHub 资产上传并行部署：
bash scripts/release-local.sh vX.Y.Z-beta.N --skip-bump --skip-tests --deploy-relay <relay-host>
```

- `--skip-tests` 校验门禁：认可 `HEAD` 已通过的 `main` push CI，或 `HEAD` 本身即为刚通过 `pull_request` CI 合入 `main` 且实测代码树（`ci-tested-tree`）与 `HEAD^{tree}` 一致的 PR 提交（且 `main` push CI 未失败；打标签前还会无等待复查一次 `main` push CI 结果），无需等待 `main` 重复跑第二轮 CI；未通过 CI 或树哈希不一致的提交一律拒放。脚本仍会执行 `gen-changelog.mjs --strict` 校验、构建内嵌前端并校验全部 13 个资产，仅推送标签并发布 Release，无需绕过分支保护。
- 发布后验收分流：正式版补跑本地 `make verify-release TAG=vX.Y.Z`；Beta 版以自动触发的 `public-install.yml` 与作者设备更新自验为准。

允许直推 `main` 的仓库可用以下命令自动更新版本：

```bash
make release-local TAG=vX.Y.Z
# 或 Beta 预发布版：
make release-local TAG=vX.Y.Z-beta.N
```

- `scripts/release-local.sh` 会自动通过 `scripts/gen-changelog.mjs` 渲染下载表与更新内容，并行构建全套 13 个发布资产（macOS Apple Silicon `.dmg`、Windows `amd64` 安装器与便携版、已正式签名的 Android `.apk`（自动读取 `~/.config/clowder/android-signing.env`，缺失时阻断防 debug 签名泄漏）、以及 `darwin/arm64` / `linux/amd64` / `linux/arm64` / `windows/amd64` 四个独立 CLI）并推送 GitHub Release；发布正式版后自动清理同版本历史 Pre-release。
- `.github/workflows/release.yml` 仅保留手动 `workflow_dispatch` 兜底，日常不依赖云端 CI 慢跑。

## 4. 发布后公网匿名验收

- **正式版（`vX.Y.Z`）**：发布后在 macOS / Linux / Windows 任一端补跑一次本地匿名验收，确认普通用户不依赖登录凭据即可下载、校验、安装并正常启动。
- **Beta 预发布版（`vX.Y.Z-beta.N`）**：由 `release: published` 自动触发的 [`.github/workflows/public-install.yml`](../.github/workflows/public-install.yml) 在 `ubuntu-latest` 与 `windows-latest` 执行同一 6 步匿名验收，发版机无需再串行执行本地 `make verify-release`；仅当云端验收失败，或经 `release.yml` 兜底发布未自动触发时，再手动运行以下命令补验：

```bash
make verify-release TAG=vX.Y.Z       # 指定 tag（如 v2.0.47 / v2.1.0-beta.1）
node scripts/verify-public-release.mjs --tag vX.Y.Z
make verify-release                  # 省略 TAG 时按 GitHub /releases/latest 重定向解析最新正式版
node scripts/verify-public-release.mjs
```

- 脚本全程清空 `CLOWDER_*`、`GH_TOKEN` / `GITHUB_TOKEN`，把 `HOME`、`USERPROFILE`、`APPDATA`、`LOCALAPPDATA`、`XDG_*`、`TEMP/TMP/TMPDIR` 与 `CURL_HOME`（避免 `install.sh` 的 `curl` 加载宿主 `.curlrc`）指向独立临时目录；不触碰本机运行中的猫咖与 `~/.clowder-l`。
- 下载严格约束：Node 下载器仅接受 `https://`，拒绝 URL 内嵌凭据，重定向只允许 `github.com` / `api.github.com` / `*.githubusercontent.com` 且最多 5 跳，并同时限制单次空闲超时（180s）与整体期限（300s）；`scripts/install.sh` 的 `curl` 同样加了 `--proto '=https' --proto-redir '=https'` 禁止降级到明文 HTTP；不调用 `gh`，不注入任何下载凭据。
- 回环烟测请求（`/api/v1/health`、`/`、`/assets/*`、`/api/v1/projects`）使用独立直连 HTTP Agent，不受 `HTTP_PROXY` / `HTTPS_PROXY` / `NODE_USE_ENV_PROXY=1` 环境变量接管；公网 HTTPS 下载仍保留系统代理能力，脚本不清空代理环境变量。
- Windows 侧仅调用系统自带 `tar.exe`、.NET Framework `csc.exe`（运行时在临时目录编译无窗隐藏控制台/信号助手）与隐藏 `taskkill` 异常回收，无三方依赖，全程不弹安装向导或控制台窗口。
- 6 步覆盖范围：
  1. 匿名 HTTPS 下载并解析 `checksums.txt`；Windows 同时下载并解析便携版 `Clowder-AI_<TAG>_windows_amd64.zip.sha256`；
  2. Windows 下载 `clowder_<TAG>_windows_amd64.zip` 与 `Clowder-AI_<TAG>_windows_amd64.zip`，逐个核对 SHA256 后解压，校验根目录含 `clowder.exe` / `clowder-desktop.exe`；Linux / macOS 在隔离 `CLOWDER_INSTALL_DIR` 实跑 `scripts/install.sh`；
  3. 实跑 `clowder version`，要求版本字段与目标 tag 全等（防 `v2.0.4` 误匹配 `v2.0.47`）；
  4. 隔离启动 `clowder serve --addr 127.0.0.1:0 --data <临时 smoke.db>`，核对 `server.json` 的 pid / dataPath / 回环地址，验证 `/api/v1/health` 200、首页 HTML 200，以及首页引用的全部 `/assets/*.js` 与 `/assets/*.css` 均返回 200 且 `Content-Type` 非 `text/html`；
  5. 在临时目录创建独立项目，调用 `POST /api/v1/projects`（要求 201）并用 `GET /api/v1/projects` 读回核对 `id` / `name` / `path`；
  6. 优雅停服（Unix 发 `SIGTERM`；Windows 通过隐藏独立控制台发送 `CTRL_BREAK_EVENT`，确认控制台进程仅含目标与助手，不走 `clowder stop` 强杀退路），以同一临时 SQLite 二次启服，复验 `/api/v1/health` 与刚才的项目记录仍可读回，最后回收进程并删除临时目录。
- 异常回收：Unix 子进程使用独立进程组，超时/失败时按 `-pid` 清理整棵进程树；Windows 先隐藏执行 `taskkill /F /T /PID` 再确认退出（不先杀根进程导致子树丢失），所有隐藏辅助调用（`taskkill` 等）显式传入隔离后的 `env` 与 `cwd`；Windows 助手持有目标句柄并用 `try/finally` 保护，状态文件写入失败或启动未上报 PID 时会清理已启动目标，清理失败会保留明确错误并令验收失败。
- 失败处理：任一步校验失败、进程未以退出码 0 优雅退出或临时目录未能清理，脚本以非 0 退出并在 `[verify-release] FAIL:` 输出具体原因；禁止跳过校验或强杀伪造通过，请查看失败日志（`server.log` / 哈希对比）修复后重跑。
- 独立工作流 [`.github/workflows/public-install.yml`](../.github/workflows/public-install.yml) 在 `ubuntu-latest` 与 `windows-latest` 上运行同一脚本：权限仅 `contents: read`，checkout 关闭凭据持久化，验证步骤不注入任何下载 Token。
- **自动触发边界**：本地 `make release-local` 用 `gh` 用户身份发布，可正常触发 `release: published`；云端兜底 [`.github/workflows/release.yml`](../.github/workflows/release.yml) 使用 `GITHUB_TOKEN` 发布时，GitHub 可能不会自动触发后续 `release: published` 工作流。遇到该情况请在 Actions 页手动运行 **Public Install Verify** 的 `workflow_dispatch` 并传入目标 `tag`（留空则验证 `latest`）。

## 5. 按需更新官方中继

若本次发版（含 Beta）包含以下任一改动，须保持协议向后兼容当前正式版，并在发版时同步更新官方中继（`clowder.shrc.babelgo.cn`）：
- 中继服务端（`internal/relay/`）
- 手机端远程界面或协议（`MobileRelayApp` / `relayClient`）
- 跨机猫猫好友中继盲转 op（`peer_send` / `peer_recv` / `peer_ack`）

- **发版时并行部署（推荐）**：在 `scripts/release-local.sh` 传入 `--deploy-relay <relay-host>`（或 `make release-local TAG=... FLAGS="--skip-bump --skip-tests --deploy-relay relay-host"`），直接复用刚构建好的 `linux/amd64` 二进制，在上传 13 个 GitHub Release 资产的同时并行部署并校验 `/relay/health`。
- **独立部署中继**：

```bash
make deploy-relay RELAY_HOST=relay-host
# 已有刚构建好的 linux/amd64 二进制时，传 PREBUILT_BIN 跳过前端与 Go 重编：
make deploy-relay RELAY_HOST=relay-host PREBUILT_BIN=/path/to/clowder
```

中继前面的 Nginx / Caddy 须把真实来源 IP 写进 `X-Forwarded-For`（追加或覆盖均可）；否则单来源连接上限（`--max-conns-per-ip`）会失准：代理在本机时不生效，只剩全中继总上限；代理在另一台机器或容器时，所有人会共用同一份名额。每条长连接占 Nginx 两个 `worker_connections`（1024 时单进程实测约 500 条就满），所有 worker 合计宜不低于 16384，并同步放宽 `worker_rlimit_nofile`，否则 Nginx 会先于中继满员。
