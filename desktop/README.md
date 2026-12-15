# Clowder AI Desktop

基于 Electron 的桌面应用壳层，为 Clowder AI 提供一键启动、系统托盘和独立窗口体验。
当前支持 **Windows 便携 ZIP + `install-clowder.ps1`/`.bat`（主推，免商业签名、免管理员）**、可选的 **Windows Inno 安装器** 和 **macOS DMG 安装器**。

## 设计哲学

Electron 在此项目中充当**"服务编排器 + 浏览器壳"**，而非将后端逻辑编译进 Electron 内部：

- ✅ Electron 启动时拉起后端进程（Redis / API / Web），加载 `localhost:3003`
- ✅ 托盘图标、右键菜单、任务栏独立身份
- ✅ 单实例锁：防止重复启动导致端口冲突
- ❌ Electron 壳不内嵌 Node.js 依赖安装、环境检测、版本升级逻辑

后端（Redis / API / Web）仍然作为独立 Node.js 子进程运行，通过 `loadURL` 加载本地前端。这种设计保持了原有 Web 架构的完整性，同时提供了桌面级的托盘体验和一键启动能力。

## 目录结构

```
desktop/
├── main.js              # Electron 主进程：窗口管理、托盘、生命周期
├── preload.js           # 安全的 IPC 桥接（Splash 页面状态通信）
├── service-manager.js   # 子进程管理：启动 Redis、API、Next.js
├── afterPack.js         # electron-builder afterPack hook（补拷 node_modules）
├── splash.html          # 启动画面（显示服务启动状态）
├── package.json         # Electron 包配置与 electron-builder 构建设置
├── scripts/
│   ├── build-mac.sh     # macOS DMG 构建脚本（6 步流水线）
│   ├── build-desktop.ps1 # Windows 完整打包脚本（安装 EXE + 便携 ZIP）
│   ├── build-release.ps1 # 隔离 worktree 发布入口（纯便携 / 双产出 / 仅 EXE）
│   ├── install-clowder.ps1 # 用户侧便携安装/升级器（PS 5.1 + pwsh）
│   └── install-clowder.bat # 双击启动入口（兼容中文/空格/括号路径）
└── assets/
    ├── icon.ico         # Windows 图标
    ├── icon.icns        # macOS 图标（由 icon.png 自动生成）
    └── icon.png         # 通用图标源文件
```

## 前置要求

1. **Node.js** ≥ 24（与仓库 `engines.node` 及 Windows 便携 Node 锁定一致）
2. **pnpm** ≥ 8（主项目依赖管理）
3. **desktop 子包依赖已安装**：
   ```bash
   npm --prefix ./desktop install --include=dev
   ```
4. 主项目已完成构建：
   ```bash
   pnpm install
   pnpm build
   ```

## 快速开始

### 开发模式（直接从源码启动）

```bash
# 1. 安装主项目依赖
pnpm install

# 2. 安装 desktop 子包依赖（Electron / electron-builder）
npm --prefix ./desktop install --include=dev

# 3. 构建主项目
pnpm build

# 4. 启动桌面应用（Windows）
pnpm desktop:dev

# macOS / Linux
pnpm desktop:dev:unix
```

> **注意**：如果从 VSCode 等基于 Electron 的编辑器内置终端启动，可能会遇到 `ELECTRON_RUN_AS_NODE` 环境变量污染问题。Unix 环境优先用 `pnpm desktop:dev:unix`。

### 根目录快捷脚本

```bash
# 安装/更新 desktop 子包依赖
pnpm desktop:prepare

# 开发启动（Windows）
pnpm desktop:dev

# 开发启动（Unix）
pnpm desktop:dev:unix

# 构建可分发的桌面应用（输出到 desktop/dist/）
pnpm desktop:build

# 仅打包目录结构（不解压，用于调试）
pnpm desktop:pack

# 构建完整的 macOS DMG
pnpm desktop:build:mac

# 主推：Windows 纯便携发布（便携 ZIP + install-clowder 脚本 + SHA256SUMS.txt；免商业签名、免管理员、无需 Inno Setup）
pwsh -NoProfile -ExecutionPolicy Bypass -File .\desktop\scripts\build-release.ps1 `
  -Ref HEAD -OfflineCacheDir <offline-cache> -SkipInstaller -OutDir <release-out>

# 默认双产出（Inno 安装 EXE + 便携 ZIP，需要 Inno Setup 6）
pwsh -NoProfile -ExecutionPolicy Bypass -File .\desktop\scripts\build-desktop.ps1
```

> 正式 Windows 发布主推 `build-release.ps1 -SkipInstaller`；企业受限终端或无商业签名环境不要使用仅 EXE 的 `-SkipPortableZip` 老路。正式包必须走完整流水线，不要用 `-SkipWebBuild`、`-SkipBundleDeps` 等诊断开关生成发布包。完整入口、中间件锁定、离线缓存、产物核对与便携安装升级见 [WINDOWS-PACKAGING.md](WINDOWS-PACKAGING.md)。

## 打包分发

### electron-builder 打包

```bash
pnpm desktop:pack
```

打包产物位于 `desktop/dist/win-unpacked/`（Windows）或 `desktop/dist/mac-arm64/`（macOS），包含可直接运行的应用。

---

### macOS DMG 安装包

构建独立的 `.dmg` 安装镜像。安装完成后可直接启动，无需额外依赖。

#### 前置要求

- macOS 13+（需要 Xcode Command Line Tools：`xcode-select --install`）
- pnpm、node（任意 LTS）、bash、curl、tar、make
- 构建 x64 Redis 需要 Rosetta 2：`softwareupdate --install-rosetta`

#### 构建命令

```bash
# 完整构建（arm64 + x64 双架构 DMG）
./desktop/scripts/build-mac.sh

# 仅构建当前架构（Apple Silicon 机器推荐，速度更快）
./desktop/scripts/build-mac.sh --arch arm64

# 跳过已有缓存步骤（增量构建）
./desktop/scripts/build-mac.sh --skip-web --skip-deploy --skip-node --skip-redis
```

#### 构建流程（6 步）

| 步骤 | 内容 | 产物 |
|------|------|------|
| 1/6 | `pnpm install && pnpm build` 构建 Web 应用 | `packages/web/.next/` |
| 2/6 | 冻结生产依赖导出 导出 api/web/mcp-server 运行时包 | `bundled/deploy/{api,web,mcp-server}/` |
| 3/6 | 下载 Node.js 便携版（匹配构建机 ABI 版本） | `bundled/node-darwin-{arm64,x64}/` |
| 4/6 | 从源码编译 Redis（~30s/架构） | `bundled/redis-darwin-{arm64,x64}/` |
| 5/6 | 跳过（macOS DMG 无 post-install 阶段，不捆绑 CLI 工具；用户自行安装） | — |
| 6/6 | 生成 icon.icns + electron-builder 构建 DMG | `dist/ClowderAI-{version}-{arch}.dmg` |

#### 已知注意事项

- **node_modules 补拷**：electron-builder 从 v20.15.2 起不再将 `node_modules` 目录包含在 `extraResources` 中（[electron-builder#3104](https://github.com/electron-userland/electron-builder/issues/3104)）。项目通过 `desktop/afterPack.js` hook 在打包后手动拷贝 `node_modules` 解决此问题。
- **未签名应用**：代码签名已禁用（`identity=null`）。首次启动需右键 → 打开，或执行：
  ```bash
  xattr -cr "/Applications/Clowder AI.app"
  ```
- **支持的安装位置（macOS）**：packaged 版本仅支持从 `/Applications/Clowder AI.app` 启动。
  - 启动时 `desktop/main.js` 的 `ensureValidMacInstallLocation()` guard 会拒绝从 DMG 卷
    （`/Volumes/...`）直接运行，并弹出"必须先安装"对话框。
  - **范围外**：`~/Applications`（用户级 Applications）、外部卷（USB / 网络盘）、企业
    MDM 管理路径目前不在支持范围内 —— `app.isInApplicationsFolder()` 仅认 `/Applications`。
    如果你的运行场景需要这些路径，请先开 issue 讨论而不是直接绕过 guard。
  - clowder-ai#1004 硬化点 4：把"仅 `/Applications`"作为显式支持策略落到文档，而不是
    隐式约束。（如果将来要扩展支持 `~/Applications`，需要同步改 main.js 的 guard +
    本文档 + 引导用户在哪个位置安装的 onboarding 文案。）

#### 产物位置

```
dist/ClowderAI-{version}-arm64.dmg   # Apple Silicon
dist/ClowderAI-{version}-x64.dmg     # Intel Mac
```

---

### Windows 分发与安装包

**主推：便携 ZIP + `install-clowder.ps1` / `install-clowder.bat` + `SHA256SUMS.txt`**。适用于企业受限终端、无商业代码签名、免管理员权限的 Windows x64 机器；不依赖 Inno Setup，也不使用 `%TEMP%\is-*.tmp` 自解压 EXE。正式发布从隔离 worktree 构建：

```powershell
pwsh -NoProfile -ExecutionPolicy Bypass -File .\desktop\scripts\build-release.ps1 `
  -Ref HEAD -OfflineCacheDir <offline-cache> -FeedbackVariant intern `
  -SkipInstaller -OutDir <release-out>
```

产物包含 `ClowderAI-<version>.zip`（ZIP 内 `scripts\` 也带两个安装器脚本）、`install-clowder.ps1`、`install-clowder.bat`、`SHA256SUMS.txt`、`build-manifest.json`、`release-summary.json`（`installer: null`）。安装器默认安装到 `%LOCALAPPDATA%\ClowderAI`，把用户数据保留在 `%LOCALAPPDATA%\Clowder AI`，校验失败即拒绝安装；详见 [WINDOWS-PACKAGING.md](WINDOWS-PACKAGING.md) 第 1、3、4.2 节。

需要安装向导和系统卸载入口、且已配置代码签名时，使用默认双产出（不加 `-SkipInstaller`，需要 Inno Setup 6）：

```powershell
pwsh -NoProfile -ExecutionPolicy Bypass -File .\desktop\scripts\build-release.ps1 `
  -Ref HEAD -OfflineCacheDir <offline-cache> -OutDir <release-out>
# 或本地直接运行完整流水线
pwsh -NoProfile -ExecutionPolicy Bypass -File .\desktop\scripts\build-desktop.ps1
```

仅 EXE 的 `-SkipPortableZip` 路径只保留给已配置代码签名的环境，不是企业受限/无签名环境的推荐路径；`-SkipInstaller` 与 `-SkipPortableZip` 同时传入会 fail-closed。正式发布请严格按 [WINDOWS-PACKAGING.md](WINDOWS-PACKAGING.md) 核对 Redis/Node/Electron 锁定、反馈插件与版本一致性；诊断开关不得用于正式包。

构建流程（`desktop/scripts/build-desktop.ps1`）：
1. 构建 Web 应用（`pnpm build`）
2. 冻结生产依赖导出 api / web / mcp-server 运行时包（扁平化 node_modules，无 Windows junction）
3. 打包 Node.js 24 便携版（主版本与构建机一致，确保 native 模块 ABI 兼容）
4. 校验并打包锁定的 Windows 便携版 Redis 8.12.2（版本、SHA256、重复 `--save` 启动冒烟）
5. 构建 Electron 壳（`electron-builder --win --dir`）
6. 校验 `.build-commit` 与 API 必含文件；仅未传 `-SkipInstaller` 时为 Inno 生成 `bundled/archives/*.tar.gz`
7. 编译 Inno Setup 安装包（`dist/ClowderAI-Setup-x.x.x.exe`；`-SkipInstaller` 时跳过，体检也不要求 Inno）
8. 组装便携 ZIP（含 `scripts\stop-installed-desktop.ps1`、`resolve-install-path.ps1`、`configure-desktop-instance.ps1`、`uninstall-cleanup.cjs`、`install-clowder.ps1`、`install-clowder.bat` 等）并写 `build-manifest.json`
9. `build-release.ps1` 归档便携 ZIP、安装器脚本、EXE（若有）与清单，生成 `SHA256SUMS.txt` 并逐文件复核

便携安装器在目标机器上执行（免管理员）：
- 校验 SHA-256 与 ZIP 条目安全，解压到版本槽/`current`，核心载荷不齐或长路径预检失败即阻断
- 静默停止旧便携槽与旧 Inno 安装目录的归属进程（绝不误杀无关 `node`/`redis-server`）
- 创建 `scripts\node_modules` 免管理员目录联接，运行 `post-install-offline.ps1` 与 `generate-desktop-config.ps1 -InstallType portable`
- 升级时自动把 Clowder 拥有的 skills Junction 重绑到新槽；用户自建目录与其他工具链接不动
- 创建/更新桌面与开始菜单快捷方式，必要时干净环境启动；用户数据目录完全保留
- 便携版默认不自动检查/弹窗拉取公网 GitHub `Setup.exe`，保留手动检查更新

Inno 安装包在目标机器上执行：
- 复制运行时包 + 构建产物 + Electron 壳 + 便携 Node.js + 便携 Redis
- 运行 `post-install-offline.ps1`：生成 `.env`、挂载/重绑 skills 链接
- 创建桌面/开始菜单快捷方式
- 注册表启用 Windows 长路径支持（便携版不改 HKLM，检测到长路径风险时要求更短目标目录）

### 离线安装包特性

| 特性 | 状态 | 说明 |
|------|------|------|
| 零网络安装 | ✅ | 运行时包（冻结依赖导出）+ Node.js + Redis + 构建产物全部预打包 |
| 长路径支持 | ✅ | Inno 安装时启用 Windows LongPathsEnabled；免管理员便携版预检该开关与投影路径，必要时要求改用 `C:\ClowderAI` |
| 单实例运行 | ✅ | 重复启动会聚焦已有窗口 |
| 系统托盘 | ✅ | 最小化到托盘，右键菜单 |
| AI CLI 工具 | ⚠️ 部分 | 优先从 bundled tarball 离线安装；无缓存时尝试联网；均失败则提示手动安装 |
| 自动更新 | ❌ | 便携版默认禁用自动拉取公网 GitHub EXE，保留手动检查更新；升级需下载新版便携发布目录后运行 `install-clowder.bat` |

## 安装后首次启动（Windows）

安装完成 ≠ 立刻可聊。安装器会完成环境部署，但 **不会替用户完成 provider 认证和账号绑定**。

### 步骤

1. **运行安装入口** — 主推：把发布目录中的 ZIP、`install-clowder.ps1`、`install-clowder.bat`、`SHA256SUMS.txt` 放在一起，双击 `install-clowder.bat`（免管理员、默认装到 `%LOCALAPPDATA%\ClowderAI`）；已配置签名的安装版可双击 `ClowderAI-Setup-x.x.x.exe`，选择 `Full` 或 `Minimal`
2. **等待安装完成** — 便携安装器校验哈希与 ZIP 安全 → 解包应用 + 便携 Node.js + 便携 Redis → 停旧进程 → 生成 `.env`、挂载/重绑 skills → 写回执与快捷方式；Inno 安装器执行对应安装步骤
3. **启动 Clowder AI** — 便携版默认安装后自动启动，或从桌面/开始菜单快捷方式启动；Inno 安装结束后勾选“Launch Clowder AI”
4. **配置 Provider** — 打开 Hub → 账号配置，为你要使用的 AI 服务完成认证：
   - **Claude** — 运行 `claude` 命令完成 Anthropic 登录
   - **Codex** — 运行 `codex` 命令完成 OpenAI 登录
   - **Gemini / Antigravity CLI** — 运行 `agy` 完成 Google 登录，并用 `/model` 选择账号侧默认模型
   - **Kimi** — 运行 `kimi` 命令完成 Moonshot 登录
5. **补装 CLI（如有需要）** — 如果某个 CLI 工具在安装阶段未成功安装，可手动补装。
   需要系统已安装对应运行时（Node.js/npm 用于 Claude/Codex，Python/pip 用于 Kimi）：
   ```powershell
   npm install -g @anthropic-ai/claude-code        # Claude
   npm install -g @openai/codex                     # Codex
   irm https://antigravity.google/cli/install.cmd | iex  # Antigravity CLI / Gemini 默认
   npm install -g @moonshot-ai/kimi-code             # Kimi Code
   ```
   > 安装包内已 bundle 便携 Node.js，安装过程中会自动使用。手动补装时需确保系统 PATH 中有 Node.js 或 Python。

> 便携版安装/升级/回滚与回执字段详见 [WINDOWS-PACKAGING.md](WINDOWS-PACKAGING.md) 第 4.2 节；升级后旧版本槽仍保留，用户数据始终位于 `%LOCALAPPDATA%\Clowder AI`。

## 调试

桌面应用的运行日志集中在用户数据目录：

- **Windows**：`%LOCALAPPDATA%\Clowder AI\data\logs\` (`main.log` / `desktop.log` / `api\api.log`)
- **macOS**：`~/Library/Application Support/Clowder AI/data/logs/` (`main.log` / `desktop.log` / `api/api.log`)

Windows 的活动日志仍用 `desktop.log`，通常每段最多 32 MiB。归档与活动日志同目录，命名为 `desktop.log.<序号>.<标识>.log`，首行带时间戳和本段标识。右键 Windows 系统托盘图标，打开「桌面日志保留」，可选 **7 天（默认）、10 天、30 天、90 天**。选择即时保存到实例，重启后沿用。

首次成功写日志、切换保留天数，以及后续有日志写入时每小时检查一次。只有同目录下常规归档的文件名与首行标识吻合，且最后写入时间早于保留截止点（每天按 24 小时），才会清理。缩短周期后已过期的归档会被移除。活动段、链接、业务日志、认证和数据库文件、崩溃证据及普通用户文件在清理范围之外。单条超限记录完整保存。文件被占用时继续向活动段写入并记录轮转延后告警，解占后自动重试；活动段写入失败时，诊断写到 `main.log`。

已有未纳管的 `desktop.log` 会继续追加。要启用轮转，在约定的停写窗口保全原件并确认归档可读，然后移走原件，让下一次启动创建新文件。窗口内已备份并腾空的活动文件也可从零字节开始纳管。把未纳管的历史放回活动路径会保留原内容，超限时在同一文件记录延后告警。

反馈诊断现有的 15 分钟采样仍从 `main.log` 和活动 `desktop.log` 各读取最多 128 KiB。轮转前的故障或启动标记可能在上一个归档段。切换日用版本前，在隔离实例验证反馈采样和启动标记的跨段读取。手动排查跨段故障时，从活动日志开始，按归档序号从新到旧读尾部。

## 故障排查

| 问题 | 可能原因 | 解决方式 |
|------|---------|---------|
| `app` 为 undefined | `ELECTRON_RUN_AS_NODE=1` 被继承 | Windows 用 `pnpm desktop:dev`；Unix 用 `pnpm desktop:dev:unix`，或手动清理该环境变量 |
| API 启动失败（Redis PING failed） | Redis 未找到且环境变量冲突 | 检查 `cat-cafe-desktop.log`，确认 `MEMORY_STORE=1` 已正确设置 |
| Next.js 启动超时 | `.cmd` 批处理在 spawn 中静默失败 | `service-manager.js` 已自动绕过 `.cmd`，直接调用 `node next/dist/bin/next` |
| 找不到 `node` | PATH 未包含 Node.js | 安装包已 bundle 便携版 Node.js；开发模式确保 Node.js 在系统 PATH 中 |
| 安装包过大 | 包含完整运行时环境 | 正常，冻结生产依赖导出 扁平化包 + Electron + Node.js + Redis |

## 平台支持

| 平台 | 状态 | 说明 |
|------|------|------|
| Windows | ✅ 已验证 | 主推便携 ZIP + `install-clowder.ps1`/`.bat` + `SHA256SUMS.txt`（`build-release.ps1 -SkipInstaller`）；已配置签名环境可选 Inno Setup 安装器（`ClowderAI-Setup-x.x.x.exe`） |
| macOS | ✅ 已验证 | DMG 安装器（`dist/ClowderAI-{version}-{arch}.dmg`），2026-04-23 已补齐 clean macOS build/首启证据 |
| Linux | ❌ 暂不支持 | 尚无 Linux 安装包 |

## 相关文档

- [PR #540: Electron Desktop 桌面化](https://github.com/zts212653/clowder-ai/pull/540)
