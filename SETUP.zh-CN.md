# 安装指南

[English](SETUP.md) | **中文**

---

## 前置要求

| 工具 | 版本 | 安装方式 |
|------|------|---------|
| **Node.js** | >= 20.0.0 | [nodejs.org](https://nodejs.org/) |
| **pnpm** | >= 9.0.0 | `npm install -g pnpm` |
| **Redis** | >= 7.0 | `brew install redis`（macOS）或 [redis.io](https://redis.io/download/) — *可选：用 `--memory` 标志跳过* |
| **Git** | 任意近期版本 | 大多数系统自带 |

## 快速开始

### 先选安装路径

对大多数非开发者用户，如果 Releases 里已经有桌面安装包，优先走安装包：

| 平台 | 推荐路径 | 说明 |
|------|----------|------|
| Windows | **主推**：从 [Releases](https://github.com/zts212653/clowder-ai/releases) 下载便携 ZIP + `install-clowder.ps1`/`install-clowder.bat` + `SHA256SUMS.txt`，放在同一目录后双击 `install-clowder.bat` | 免管理员、无商业签名可用；校验 SHA-256 后解压并安装到 `%LOCALAPPDATA%\ClowderAI`，自带运行时、便携 Node.js、Redis、桌面/开始菜单快捷方式和首次启动配置生成；用户数据保留在 `%LOCALAPPDATA%\Clowder AI`。已配置代码签名的 `.exe` 安装版仍可从 Releases 使用 |
| macOS | 从 [Releases](https://github.com/zts212653/clowder-ai/releases) 下载 `.dmg` | 拖到 Applications；如果未签名应用被拦截，右键 → **打开** |
| Linux | 源码安装或 `bash scripts/install.sh` | 暂时没有桌面 AppImage |

启动桌面应用后，进入 **Hub → 系统配置 → 账号配置**，连接 provider API key 和 CLI 账号。安装包负责准备本地运行时，但不会替你完成第三方 provider 登录。

### Windows 桌面数据目录

以下 `/DesktopDataRoot` 等自定义数据位置流程**仅适用于已配置代码签名的 Inno Setup `.exe` 安装版**。主推的免管理员便携安装器不接受 `/DIR` 或 `/DesktopDataRoot`：它默认安装到 `%LOCALAPPDATA%\ClowderAI`，始终把用户数据保留在 `%LOCALAPPDATA%\Clowder AI`，升级只切换版本槽，不触碰用户数据。使用带自定义数据位置的 Windows EXE 安装包时，按下面的情形选择操作。

- **普通新装**：在向导中选择安装目录，Clowder 管理的 Redis、会话、转录、附件和桌面状态将写入该目录下的 `user-state\<Windows 用户 SID>`。Windows 的临时文件、系统记录和原生客户端的登录数据可能仍在系统盘。
- **同目录升级**：继续使用现有数据位置。原来使用 Windows 默认用户目录的安装保持原位，已配置外置数据根的安装沿用原配置。
- **换目录重装**：原数据保留在旧位置。需要继续使用同一份旧会话时，请先确认下面的手动接入条件。

#### 手动接入旧数据

以下步骤适用于使用 `%LOCALAPPDATA%\Clowder AI` 默认布局、且仍能读取旧会话和资源的桌面安装。由原 Windows 用户和 Clowder 所有者确认源实例、目标目录和继续使用的工作区授权。若安装已有 `desktop-data-root.json` 或 `desktop-instance.json`，或旧实例使用自定义 Redis、上传目录或工作区根位置，请先核对现有配置。已有标记的安装用原配置升级，安装器会拒绝冲突的接入参数。

##### 复制前核对 Redis、端口与安装状态

先在旧应用记录同一条会话的最新消息。打开原图片和上传文档，记录链接、原文件位置和 SHA-256，可用 PowerShell 的 `Get-FileHash -Algorithm SHA256 -LiteralPath <文件路径>`。请原实例管理员根据 API 的实际 Redis 连接和监听进程核对实例。由有权限的管理员在该实例上查看 Redis 的 `INFO persistence` 以及 `CONFIG GET dir`、`CONFIG GET dbfilename`、`CONFIG GET appendonly`。启用了 AOF 时还要核对追加文件名，以及该版本是否使用包含清单和分段文件的 AOF 目录。逐项确认副本包括生效的持久文件。桌面自行启动的 Redis 默认写入业务目录的 `data\redis`，复用的外部 Redis 可能另有位置。使用自定义持久化或上传位置时，先由实例管理员确认这些文件如何通过目标布局恢复。来源、覆盖范围或一致性无法核实时，继续使用原实例。

普通 `/DesktopDataRoot` 入口使用 Redis 端口 `6399`。复制前在 PowerShell 运行 `Get-NetTCPConnection -State Listen -LocalPort 6399`，记录监听进程 PID 及其归属。目标启动时此端口必须可用；若其他实例需要继续占用，请暂停接入。环境变量 `REDIS_PORT` 无法更改这个入口。`/RedisPort` 只适用于 `/DesktopInstanceRoot` 隔离实例，两种根参数互斥。

在复制前记录安装目录中的 `desktop-data-root.json`、`desktop-instance.json`（包括旧版 `desktop-dist` 下的标记）、`user-state` 目录、`desktop-dist\Clowder AI.exe` 和 Setup 是否识别为已有安装。保留原配置的副本和哈希。

| 实际安装状态 | 支持的操作 |
| --- | --- |
| 尚无上述标记，准备首装或升级原有旧安装 | 首次运行本次 Setup 时就传 `/DesktopDataRoot`。 |
| `desktop-data-root.json` 为 `mode: install`，包括中断后已经写入此配置的安装 | 沿用已保存配置；同目录重跑并传另一根会被拒绝，即使从未启动应用。保留其中的新会话和旧库。 |
| 已保存外置根 | 不传新根，或传原来同一物理根。其他位置会被拒绝。已有隔离实例按其原配置维护。 |

在旧版**系统托盘选“退出”**。关闭窗口可能仅隐藏应用。核对该实例 API/Web 已停止，再由 Redis 管理员确认最近写入已持久化、复制期间没有写入；复用的 Redis 可能在托盘退出后继续工作。需停机或一致性备份时，按原实例的授权和流程操作。确认源文件可保留后开始复制。

若 Setup 中断，先记录日志、EXE、目录和标记。默认首装若仅留下 `user-state`、没有任何标记或 EXE、Setup 也未识别已有安装，无参数重试会报告 `The installation data directory already exists without a marker`。保留该目录，回到原来可用的安装及资料；管理员核实残留内容和安装识别结果后再决定后续操作。已经写入标记时，按上表和下文的回退步骤处理。

##### 复制并接入

1. 保留旧安装包、源数据和源配置。本例从没有任何标记的默认布局开始。
2. 由原 Windows 用户准备一个安装目录之外、已存在且仅允许原用户和必要系统管理员访问的空目录，例如 `D:\Clowder-Profile`。确认 Windows 文件属性里的目录所有者是原用户。复制整个 `%LOCALAPPDATA%\Clowder AI` 到 `D:\Clowder-Profile\Clowder AI`，包括 Redis 持久文件、会话和转录、数据库、`uploads` 与项目配置。保留系统盘原副本用于回退，目标盘需预留整份副本的空间。
3. 将旧业务目录中的 `project\.cat-cafe\workspace\linked-roots.json` **原样复制**到 `D:\Clowder-Profile\.cat-cafe\workspace\linked-roots.json`，保留源文件及业务目录副本里的原路径。复制后核对两份映射的 SHA-256 一致。保留映射里的 ID、别名和授权，原工作区目录与图片继续留在原物理位置。如果旧会话依赖的映射或原文件找不到，或目标映射已经存在且内容不同，请先停下来确认来源和授权。
4. 从原账号打开普通命令提示符并运行安装包。如需 UAC，按提示授权。把 `/DesktopDataRoot` 指向**外层目录** `D:\Clowder-Profile`。下面的 `/DIR` 为旧应用的实际安装目录示例。安装后确认该安装目录的 `desktop-data-root.json` 记录的是外层目录，业务数据仍在其下的 `Clowder AI` 子目录。

   ```cmd
   "ClowderAI-Setup.exe" /DIR="C:\Program Files\ClowderAI" /DesktopDataRoot="D:\Clowder-Profile"
   ```

5. 用原账号打开同一条会话，直接点击原工作区图片和原上传文档。将两份文件另存到核对目录，用同一条 `Get-FileHash` 命令与原摘要比较。完全退出应用后重启，先回到原会话复查这两个链接，再打开工作区列表或进行目录登记。确认前暂停日常写入，以便切回源库时保留接入前的历史。

外置目录只由已绑定的 Windows 账号使用。安装标记已记录账号 SID 时，同机其他账号继续读各自的旧资料目录。只记录路径的旧标记在应用能确认当前 Windows 账号有权绑定该目录时仍可使用。要补录完整绑定，请用原账号正常启动 Setup，并用 `/DesktopDataRoot` 传入同一物理目录。

#### 恢复外置数据根

若配置的目录不可用或归属无法验证，桌面会在启动服务前停止。请把数据盘接回原路径，再从原 Windows 账号启动。数据盘仍不可用、标记损坏或账号权限有问题时，请先保留标记和原数据。

原账号与通过 UAC 提升权限的安装程序必须解析到同一目录，并验证同一个绑定账号。校验失败时，Setup 会在替换程序文件前停止。目录可以由原账号直接拥有，也可以由 `Administrators` 组（`S-1-5-32-544`）拥有。后者要求原账号对目录及其子目录、文件具有单独的完全控制授权，该授权可以继承自父目录。其他普通账号仅可有根目录上的「读取属性」权限。仅属于管理员组无法证明该目录归属。

请用原账号打开普通 PowerShell，读取用户 SID、目录所有者与访问规则。权限需要修复时，请 Windows 管理员先核对或恢复原账号授权，再重试。

```powershell
whoami /user
(Get-Acl -LiteralPath 'D:\Clowder-Profile').GetOwner([System.Security.Principal.SecurityIdentifier]).Value
icacls 'D:\Clowder-Profile'
```

- **旧默认布局首次接入，安装原先没有标记。** 保留原数据和已复制的资料。由原账号用资源管理器在自己可写的位置新建一个安装目录之外的空目录，例如 `D:\Clowder-Profile-User`。确认所有者 SID 与原账号一致，并且只有原账号和必要的系统管理员可访问。用已知可正常读取的源数据按上文复制、核对，安装命令中用 `/DesktopDataRoot="D:\Clowder-Profile-User"`。无法准备符合条件的目录时，继续使用原数据位置。
- **安装已有标记。** 安装程序会拒绝用不同的 `/DesktopDataRoot` 覆盖现有配置。保留现有目录及其副本，按下文回到上一次已知可用的配置。如果没有可恢复的原配置，保留标记和所有数据副本，由原账号持有人和管理员核对。

#### 回退到原数据目录

接入失败时先完全退出应用并等其后台服务关闭。归属校验本身不改动标记。如果安装仍处于上一次可用的标记状态，保持原样。如果某次接入已生成或改写 `desktop-data-root.json`，请有安装目录权限的管理员先备份该文件。原先使用无标记的默认布局时，将新标记移到安装目录之外。接入前已有可用标记时，从备份恢复原文件。保留两套业务数据，再以原账号启动并核对原会话、图片和上传文档。恢复标记只切回数据目录，恢复旧版程序需另外使用已保留的旧安装包。

如果你要开发 Clowder、运行指定分支，或者你的平台暂时没有桌面安装包，再走下面的源码安装。

### 源码安装

```bash
# 1. 克隆
git clone https://github.com/zts212653/clowder-ai.git
cd clowder-ai

# 2. 安装依赖
pnpm install

# 3. 构建（必需 — 为工作区包生成 dist/）
pnpm build

# 4. 配置基础设施（API key 在启动后通过前端 UI 添加）
cp .env.example .env

# 5. 启动（从当前目录启动，读取上面的 .env）
pnpm start
```

如果要给记忆系统开启本地语义 rerank，请在 Console 设置里安装并启用 **Embedding** 服务。安装器会在 `~/.cat-cafe/embed-venv` 创建与你平台匹配的后端（Apple Silicon 用 MLX，其它平台用 fastembed/ONNX 或 `sentence-transformers`）。在 Windows 上，当 Console 记录该服务已安装且已启用后，`pnpm start` / `pnpm start:direct` 会自动拉起 `scripts/services/embed-server.ps1`；如果你在 Console 里卸载或禁用该服务，就不会自动启动。

在全新 clone 中，`pnpm start` 直接在当前目录启动，读取这里的 `.env`：构建，启动 Redis，然后启动前端（端口 3003）+ API（端口 3004）。它运行的就是你检出的代码 —— 不会切换到 `origin/main`，也不会另建 worktree。（如果这个目录已经有旧版本的运行时 worktree，请看[启动命令](#启动命令)下方的升级说明。）

> **可选：** 如果你想要一个始终跟踪 `origin/main` 的独立运行实例，用 `pnpm runtime:start` —— 见[可选：独立运行时 Worktree](#可选独立运行时-worktreepnpm-runtimestart)。

打开 `http://localhost:3003`，开始和你的团队对话。

> **替代方案 — 一键安装（Linux）：** `bash scripts/install.sh` 一步搞定 Node、pnpm、Redis、依赖、`.env` 和首次启动。**Windows** 用户请使用 `scripts/install.ps1`，然后 `scripts/start-windows.ps1`。

## 启动命令

| 命令 | 作用 |
|------|------|
| `pnpm start` | 构建 → 从当前目录启动 Redis + API + 前端（读取这里的 `.env`） |
| `pnpm start --memory` | 同上，但跳过 Redis（纯内存，重启数据丢失） |
| `pnpm start --quick` | 同上，但跳过重编译（用已有 `dist/`） |
| `pnpm start --daemon` | 同上，但后台运行（日志输出到 `cat-cafe-daemon.log`） |
| `pnpm start:status` | 查看 `pnpm start` 所用的后台 daemon |
| `pnpm stop` | 停止从当前目录启动的后台 daemon（运行时 worktree 用 `pnpm runtime:stop` 停止） |
| `pnpm start:direct` | 始终直接从当前目录启动，即使已有运行时 worktree —— 固定版本时用它 |

没有自带 `.git` 的发布包（例如解压后的离线包）仍按运行时入口原地启动。

> **从旧版本升级？** 如果这个目录已经有 `../cat-cafe-runtime` worktree，`pnpm start` 和 `pnpm start:status` 会继续使用它，你在那里配置的成员和设置保持生效；停止它请用 `pnpm runtime:stop`。运行时参数（`--dir`、`--branch`、`--remote`、`--sync`、`--no-sync`、`--no-install`、`--expected-target-sha`）以及 `CAT_CAFE_RUNTIME_DIR` / `CAT_CAFE_RUNTIME_BRANCH` / `CAT_CAFE_RUNTIME_REMOTE` 环境变量，同样会让 `pnpm start` 继续走运行时。`pnpm start:direct` 则改为从当前目录启动，使用这里自己的 `.cat-cafe/`、`.env` / `.env.local`、`packages/api/uploads` 和 `data/` —— 不会从运行时复制任何东西。

## 可选：独立运行时 Worktree（`pnpm runtime:start`）

如果你希望运行实例和你编辑的目录分开，可以选择使用**运行时 worktree**：

```
your-projects/
├── clowder-ai/             # 你的开发目录（feature 分支、编辑）
└── cat-cafe-runtime/       # 由 pnpm runtime:start 创建（跟踪 origin/main）
```

| 命令 | 作用 |
|------|------|
| `pnpm runtime:start` | 初始化（首次）→ 同步到 origin/main → 构建 → 从 `../cat-cafe-runtime` 启动 Redis + API + 前端 |
| `pnpm runtime:restart` | 同步到最新的 origin/main 并重启运行时 |
| `pnpm runtime:status` | 显示 worktree 路径、分支、HEAD、ahead/behind |
| `pnpm runtime:stop` | 停止运行时 daemon |
| `pnpm runtime:init` | 只创建运行时 worktree（不启动） |

运行时 worktree 运行的是 `origin/main`，而不是你的本地分支。它读取 `../cat-cafe-runtime` 里自己的 `.env`；创建时只会从你的目录复制 `.cat-cafe/cat-catalog.json`、`accounts.json` 和 `credentials.json`。

> 运行时契约（ADR-039 被动冻结）：`pnpm runtime:start` 是单一入口，sync+build+restart 一次完成。已移除独立 sync 命令以防止 stale-dist 崩溃（详见 ADR-039）。

> **自定义运行时路径：** 设置 `CAT_CAFE_RUNTIME_DIR` 使用不同位置：`CAT_CAFE_RUNTIME_DIR=../my-clowder-runtime pnpm runtime:start`

## 运行指定版本（不自动更新）

如果你想**停留在某个特定版本** — 为了稳定性、可复现性，或者暂时不想更新 — checkout 过去后用 `pnpm start:direct` 启动：它始终运行检出的那个 commit，从不自动更新。（在全新 clone 中 `pnpm start` 也是如此；但如果目录里还留着运行时 worktree，`pnpm start` 会继续运行那个跟随 `origin/main` 的运行时。）

### 方式一：Checkout 到某个 Release Tag

Clowder 在 [Releases 页面](https://github.com/zts212653/clowder-ai/releases)发布带标签的版本（`v0.1.0`、`v0.2.0`、`v0.3.0`、`v0.4.0` 等）。运行指定版本：

```bash
# 1. 克隆（或用你已有的 clone）
git clone https://github.com/zts212653/clowder-ai.git
cd clowder-ai

# 2. 切换到你想要的版本
git checkout v0.4.0          # 或者 Releases 页面上的任意 tag

# 3. 安装 + 构建
pnpm install
pnpm build

# 4. 配置基础设施（API key 在启动后通过 UI 添加）
cp .env.example .env

# 5. 启动检出的版本（不会自动更新）
pnpm start:direct

# 不需要 Redis？用内存模式
pnpm start:direct -- --memory
```

### 方式二：停留在当前 commit

如果你已经 clone 好了并且对当前版本满意，用 `pnpm start:direct` —— 它始终运行你当前的 checkout：

```bash
pnpm start:direct            # 从当前 checkout 启动，不同步
pnpm start:direct -- --quick # 也跳过重编译
```

### `pnpm start`、`pnpm start:direct` 和 `pnpm runtime:start` 的区别

| 命令 | 自动同步到最新？ | 创建 worktree？ | 适用场景 |
|------|----------------|----------------|---------|
| `pnpm start` | 全新 clone 中**否**（运行你的 checkout）；已有运行时 worktree 则继续用它 | 否 | 日常使用 |
| `pnpm start:direct` | **否** — 始终运行你当前的 checkout | 否 | 固定在特定版本或分支 |
| `pnpm runtime:start` | **是** — 同步到 `origin/main` | 是（`../cat-cafe-runtime`） | 始终运行最新 main 的独立实例 |

> **后续更新：** 准备好更新时，执行 `git fetch && git checkout v0.5.0`（或者新版本 tag），然后 `pnpm install && pnpm build && pnpm start:direct` 即可。

## 后台 / Daemon 模式

默认情况下 `pnpm start` 在前台运行 — 关闭终端或 SSH 断开后服务会停止。使用 `--daemon` 可以在后台运行：

```bash
# 后台启动
pnpm start --daemon

# 可以和其他参数组合
pnpm start --daemon --memory
pnpm start --daemon --quick

# 查看状态
pnpm start:status

# 查看日志
tail -f cat-cafe-daemon.log

# 停止
pnpm stop
```

Daemon 模式将日志输出到项目根目录（或运行时 worktree 根目录）的 `cat-cafe-daemon.log`。PID 文件（`~/.cat-cafe/daemon.pid`）用于追踪运行中的进程。

`pnpm start:status` 显示 `pnpm start` 所用的 daemon。`pnpm stop` 停止从当前目录启动的 daemon；如果 `pnpm start` 正在使用已有的运行时 worktree，请用 `pnpm runtime:stop` 停止。

> **其他后台运行方式**（如果你不想用 `--daemon`）：
> - **tmux / screen**：`tmux new -s cat-cafe` → `pnpm start` → 按 `Ctrl+B D` 脱离
> - **nohup**：`nohup pnpm start > cat-cafe.log 2>&1 &`
> - **systemd**（Linux 生产环境）：创建 service 文件 — 见下方

<details>
<summary>systemd service 文件示例</summary>

```ini
# /etc/systemd/system/clowder-ai.service
[Unit]
Description=Clowder AI
After=network.target

[Service]
Type=simple
User=your-user
WorkingDirectory=/path/to/clowder-ai
ExecStart=/usr/bin/pnpm start:direct
Restart=on-failure
RestartSec=5
Environment=NODE_ENV=production

[Install]
WantedBy=multi-user.target
```

```bash
sudo systemctl enable --now clowder-ai
sudo journalctl -u clowder-ai -f
```

</details>

## 配置

### 基础设施（`.env`）

`.env` 文件只配置**基础设施** — 端口、Redis 和可选的服务 URL。模型 API key 通过 Web UI 管理（见下方）。

**Redis** — 线程、消息、任务和记忆的持久化存储：

```bash
REDIS_URL=redis://localhost:6399
```

`pnpm start` 会自动启动 Redis（端口 6399）。数据持久化在 `~/.cat-cafe/redis-dev/`。

**没有 Redis？** 用 `pnpm start --memory` 启动纯内存模式（重启后数据丢失 — 试玩够用了）。

**前端：**

```bash
NEXT_PUBLIC_API_URL=http://localhost:3004
```

### 模型接入（UI）

启动后，打开 `http://localhost:3003`，进入 **Hub → 系统配置 → 账号配置** 来配置模型 provider。

账号分两种类型：

| 类型 | 工作方式 | 适用 Provider |
|------|---------|--------------|
| **内置（OAuth / CLI 订阅）** | 通过 provider 的 CLI 工具认证（`claude`、`codex`、`gemini`），无需 API key — CLI 订阅自动处理认证 | Claude、GPT/Codex、Gemini |
| **API Key** | 输入 API key + base URL 直接调用 API。兼容任何 OpenAI 或 Anthropic 协议的端点 | Claude、GPT、Gemini、**Kimi、GLM、MiniMax、Qwen、OpenRouter** 等 |

**步骤：**
1. 在账号配置页点击 **"添加账号"**
2. 选择一个 provider 或添加自定义 provider
3. 内置 provider：选择 OAuth/订阅模式（CLI 已认证则无需 key）
4. API key provider：输入 API key，可选填自定义 base URL
5. 点击 **保存**

**添加国产 / 第三方 provider（Kimi、GLM、MiniMax、Qwen、OpenRouter）：**

这些 provider 以 API key 账号形式配置，需要填写自定义 base URL。在**账号配置** UI 中添加新账号，选择 provider，输入 API key，填入该 provider 的 OpenAI 兼容端点 URL，选择对应协议，点击**保存**。

**示例 — 阿里百炼（Qwen）：**

![百炼 Provider 账号配置](docs/setup/setup-provider-bailian.png)

> **兼容模式：** 系统仍会从 `.env` 读取 `ANTHROPIC_API_KEY`、`OPENAI_API_KEY`、`GOOGLE_API_KEY` 作为兜底，但这条路径已不推荐。新安装请统一用 UI 配置。

### 成员配置

给团队成员（猫猫）绑定特定的 provider：

1. 进入 **Hub → 成员协作 → 总览**
2. 每个成员可以绑定账号配置中的一个 provider 账号
3. 内置 provider 支持 OAuth；第三方 provider 使用 API key 账号

![成员绑定百炼 Provider](docs/setup/setup-member-binding.png)

#### OpenCode 接入方式（CLI / ACP）

以下内容适用于使用 OpenCode 的成员（如上面的 Qwen 示例）。在当前成员编辑器中，进入 **高级接入 → 接入方式** 选择 CLI 或 ACP；旧版本可能将这个 CLI/ACP 选择项标为 **Transport**。它只决定“通过哪种运行载体执行”，不改变 provider 的认证或 API Key：

- **CLI（默认）**：启动 `opencode run`，使用绑定账号的 API Key / Base URL。使用 OpenCode 接入的 OpenAI-compatible provider 优先用这个。
- **ACP**：启动独立的 `opencode acp` 子进程，需要本机 OpenCode 支持 ACP 并能正常启动；它不会自动修复 provider/key 配置。

选中 ACP 后，另一个 **传输 / Transport** 字段选择的是 ACP 使用的 **stdio / HTTP stream**；它不能切换 CLI 和 ACP，切换时应使用 **接入方式**。

建议先用 CLI 验证连通性。如果 ACP 报 `ACP process exited: code=1`，先在 **接入方式** 中切回 **CLI**，再在同一个项目目录运行 `opencode --version` 和 `opencode acp`，查看子进程的完整退出信息。

Base URL 填 OpenAI-compatible **根地址**（通常到 `/v1`），不要填最终的 `/chat/completions` 接口。若 CLI 下某个模型失败、换一个模型正常，可把模型/provider 的可用性或兼容性作为排查方向；单次观察不足以定性，也不能据此认定 CLI/ACP 选择项缺失。

> 其他 client 有各自的 carrier 和认证要求，不要把这里的 OpenCode 命令套用到它们。教程截图可能使用旧字段名，请以当前安装的成员编辑器为准。

## 可选功能

只要有模型访问 + Redis（或 `--memory` 模式），Clowder 就能开箱即用。以下功能全是可选的。

### 设计工具（Pencil MCP）

设计任务、UI 迭代、截图、设计转代码等工作流需要在编辑器（VS Code、Cursor 或 Antigravity）中安装 [Pencil](https://marketplace.visualstudio.com/items?itemName=highagency.pencildev)。

不装 Pencil：Clowder 照常运行，编码任务不受影响，设计任务退化为纯文本指导。

**自动配置：** 能力编排器会自动检测你的 Pencil 安装，按以下顺序扫描：

1. `PENCIL_MCP_BIN` 环境变量（显式路径 — 最高优先级）
2. `~/.antigravity-ide/extensions/highagency.pencildev-*/`
3. `~/.antigravity/extensions/highagency.pencildev-*/`（旧版 Antigravity）
4. `~/.vscode/extensions/highagency.pencildev-*/`
5. `~/.cursor/extensions/highagency.pencildev-*/`
6. `~/.vscode-insiders/extensions/highagency.pencildev-*/`

自动选择所有编辑器中最新的版本。当两个编辑器安装了相同版本时，优先选择 Antigravity。

**环境变量覆盖：**

| 变量 | 用途 | 示例 |
|------|------|------|
| `PENCIL_MCP_BIN` | 强制指定 Pencil 二进制路径 | `/path/to/mcp-server-darwin-arm64` |
| `PENCIL_MCP_APP` | 强制连接到指定编辑器 | `vscode`、`antigravity`、`cursor`、`vscode-insiders` |

**诊断：** `pnpm mcp:doctor` 显示 MCP 就绪状态（ready / missing / unresolved）。

### 语音输入 / 输出

解放双手跟猫猫对话。需要本地 ASR/TTS 服务。

```bash
ASR_ENABLED=1
TTS_ENABLED=1
LLM_POSTPROCESS_ENABLED=1

# 语音转文字（ASR）
WHISPER_URL=http://localhost:9876
NEXT_PUBLIC_WHISPER_URL=http://localhost:9876

# 文字转语音（TTS）
TTS_URL=http://localhost:9879
# 可选覆盖；默认使用 ~/.cat-cafe/assets/tts
# TTS_CACHE_DIR=/绝对路径/tts-cache

# 语音纠正（LLM 后处理）
NEXT_PUBLIC_LLM_POSTPROCESS_URL=http://localhost:9878
```

支持引擎：输入用 Qwen3-ASR（主）/ Whisper（备）；输出用 Kokoro / edge-tts / Qwen3-TTS。
这些服务默认关闭。只有在本地依赖安装完成后，再把对应的 `*_ENABLED=1` 打开。

**启动语音服务：**
```bash
# TTS（文字转语音）— 需要 Python 3，自动创建 venv 到 ~/.cat-cafe/tts-venv
./scripts/tts-server.sh                    # 默认: Qwen3-TTS（三猫声线）
TTS_PROVIDER=edge-tts ./scripts/tts-server.sh  # edge-tts 备选（无需 GPU）

# ASR（语音转文字）— 需要 Python 3 + ffmpeg，统一 whisper-stt 服务
WHISPER_MODEL=mlx-community/Qwen3-ASR-1.7B-8bit ./scripts/services/whisper-server.sh  # Qwen3-ASR
WHISPER_MODEL=mlx-community/whisper-large-v3-turbo ./scripts/services/whisper-server.sh # Whisper
```

> **系统依赖**：音频处理需要 `ffmpeg`。安装方式：`brew install ffmpeg`（macOS）或 `apt install ffmpeg`（Linux）。

### API 网关代理

可选的反向代理，用于将 API 请求路由到第三方网关。适用于需要通过自定义端点调用 Claude API 的场景。

```bash
ANTHROPIC_PROXY_ENABLED=1          # 默认: 0（关闭）
ANTHROPIC_PROXY_PORT=9877          # 代理监听端口
```

在 `.cat-cafe/proxy-upstreams.json` 中配置上游：
```json
{ "my-gateway": "https://your-gateway.example.com/api" }
```

### 飞书接入

在飞书里直接跟猫猫团队聊天。需要创建一个飞书自建应用。

**第 1 步 — 创建飞书应用：**
前往 [飞书开放平台](https://open.feishu.cn/app) → 创建自建应用。

**第 2 步 — 开通权限：**
在权限管理中，添加以下权限：
- `im:message` — 读取消息
- `im:message:send_as_bot` — 以机器人身份发消息
- `im:resource` — 读取媒体资源（图片、文件）
- `im:resource:upload` — 上传媒体（语音气泡和图片原生显示必需）

> **为什么需要 `im:resource:upload`？** 如果不开通，语音消息会以文本链接形式显示，图片也只会发送 URL 而非原生媒体。机器人会自动将 WAV 音频通过 ffmpeg 转码为 Opus 格式，上传到飞书后以语音气泡播放。

**第 3 步 — 配置事件订阅：**
在事件订阅中：
- **请求地址**：`http(s)://<你的域名或IP>:3004/api/connectors/feishu/webhook`
- 订阅事件：`im.message.receive_v1`
- 系统会自动响应飞书的 URL 验证 challenge。

**第 4 步 — 设置环境变量：**
```bash
FEISHU_APP_ID=cli_xxx
FEISHU_APP_SECRET=xxx
FEISHU_VERIFICATION_TOKEN=xxx    # 在事件订阅页面获取
```

**第 5 步 — 启用机器人：**
在飞书应用控制台 → 机器人，启用机器人能力。之后用户可以直接 DM 机器人和 AI 团队聊天。

> 目前仅支持私聊（1:1），群聊支持计划中。

### Telegram 接入

> **状态：进行中** — 适配器代码已存在，但尚未在生产环境部署/验证。

在 Telegram 里跟猫猫聊天。需要通过 @BotFather 创建一个 bot。

```bash
TELEGRAM_BOT_TOKEN=123456:ABC-DEF...
```

### GitHub PR Review 通知

当 GitHub review 到达时自动通知。已注册跟踪的 PR 通过 GitHub API 轮询——无需配置邮箱——review 评论自动路由到对应的猫和线程。

```bash
# 可选的后台 GitHub API token，仅用于获取 review 内容。
# 仓库操作统一使用已认证的 gh CLI；GitHub MCP 已退休。
GITHUB_MCP_PAT=ghp_...
```

**路由机制（三层）：**
1. **PR 注册**（首选）：猫猫在开 PR 时通过 `register_pr_tracking` MCP 工具注册。收到 review 后，直接路由到该猫的线程。
2. **标题标签**（备选）：如果没有注册记录，系统从 PR 标题中查找猫名标签（如 `[宪宪🐾]`），路由到该猫的 Review 收件箱。
3. **分诊**（兜底）：如果无法识别猫，review 进入分诊线程等待手动分配。

Review 内容通过 GitHub API（使用 `GITHUB_MCP_PAT`）获取，自动提取严重等级（P0/P1/P2 标签）。

### Web Push 通知

浏览器推送通知 — 猫猫需要你注意时会提醒。

```bash
VAPID_PUBLIC_KEY=...
VAPID_PRIVATE_KEY=...
VAPID_SUBJECT=mailto:you@example.com
```

生成密钥：`npx web-push generate-vapid-keys`

### 长期记忆（Evidence Store）

项目知识（决策、教训、讨论）存储在本地 SQLite — 不需要外部服务。

每个项目有自己的 `evidence.sqlite` 文件（首次启动自动创建），支持 FTS5 全文检索。数据留在你的机器上。

猫猫通过 `search_evidence` 和 `reflect` MCP 工具查询这个存储。开箱即用，无需配置。

## Agent CLI 配置

每个 Agent CLI（Claude Code、Codex、Gemini CLI）有自己的配置。Clowder 提供项目级 MCP server 配置，将 agent 连接到平台：

- **Claude Code**：读取 `.mcp.json` 获取 MCP 服务器，`CLAUDE.md` 获取项目指令
- **Codex CLI**：读取 `.codex/config.toml` 获取 MCP 服务器，`AGENTS.md` 获取项目指令
- **Gemini CLI**：读取 `.gemini/settings.json` 获取 MCP 服务器，`GEMINI.md` 获取项目指令

### Codex CLI — "困在箱子里"修复

如果 Codex（缅因猫/砚砚）报告无法访问文件或工具，可能是因为在沙箱模式中运行。在**用户级** Codex 配置（`~/.codex/config.toml`）中添加以下设置：

```toml
approval_policy = "on-request"         # 危险操作前询问
sandbox_mode = "danger-full-access"    # 允许文件/网络访问

[sandbox_workspace_write]
network_access = true
```

> 项目级 `.codex/config.toml` 只包含 MCP 服务器定义。`sandbox_mode` 和 `approval_policy` 等运行时设置必须在 `~/.codex/config.toml` 中配置。

## Windows 安装

Windows 通过 PowerShell 脚本完整支持。

```powershell
# 安装一切（Node.js、pnpm、Redis、CLI 工具、认证）
.\scripts\install.ps1

# 启动服务
.\scripts\start-windows.ps1            # 完整启动（构建 + 运行）
.\scripts\start-windows.ps1 -Quick     # 跳过重编译
.\scripts\start-windows.ps1 -Memory    # 无 Redis（内存模式）

# 停止服务
.\scripts\stop-windows.ps1
```

> **注意**：`scripts/install.sh` 仅适用于 Linux（Debian/RHEL）。macOS 用户请手动安装依赖（`brew install node pnpm redis`）后运行 `pnpm install && pnpm build && pnpm start`。

## 端口概览

| 服务 | 端口 | 必需 |
|------|------|------|
| 前端（Next.js） | 3003 | 是 |
| API 后端 | 3004 | 是 |
| Redis | 6399 | 是（或用 `--memory`） |
| ASR | 9876 | 否 — 语音输入 |
| TTS | 9879 | 否 — 语音输出 |
| LLM 后处理 | 9878 | 否 — 语音纠正 |

## 常用命令

```bash
# === 启动 ===
pnpm start              # 从当前目录启动全部（Redis + API + 前端）
pnpm start --memory     # 无 Redis，纯内存模式
pnpm start --quick      # 跳过重编译，用已有 dist/
pnpm start --daemon     # 后台运行（daemon 模式）
pnpm start:direct       # 始终直接从当前目录启动（即使已有运行时 worktree）

# === Daemon 管理 ===
pnpm stop               # 停止从当前目录启动的后台 daemon
pnpm start:status       # 查看 pnpm start 所用的 daemon
                        # 查看日志: tail -f cat-cafe-daemon.log

# === 运行时 Worktree（可选，ADR-039 被动冻结） ===
pnpm runtime:init       # 创建运行时 worktree（仅首次）
pnpm runtime:start      # 单一入口：sync + build + start（无独立 sync）
pnpm runtime:status     # 查看 worktree 状态
pnpm runtime:stop       # 停止运行时 daemon

# === 构建和测试 ===
pnpm build              # 构建所有包
pnpm dev                # 所有包并行 dev 模式
pnpm test               # 运行所有测试

# === 代码质量 ===
pnpm check              # Biome lint + 格式检查 + Feature 文档 + 端口漂移检测
pnpm check:fix          # 自动修复 lint 问题
pnpm lint               # TypeScript 类型检查（按包）
pnpm check:deps         # 依赖图检查（depcruise）
pnpm check:lockfile     # 校验 lockfile 完整性
pnpm check:features     # Feature 文档合规检查
pnpm check:env-ports    # 环境变量端口漂移检测

# === Redis ===
pnpm redis:user:start   # 手动启动 Redis
pnpm redis:user:stop    # 停止 Redis
pnpm redis:user:status  # 检查 Redis 状态
pnpm redis:user:backup  # 手动备份

# Redis 自动备份（cron 方式）
pnpm redis:user:autobackup:install    # 安装自动备份定时任务
pnpm redis:user:autobackup:run        # 立即执行备份
pnpm redis:user:autobackup:status     # 查看自动备份状态
pnpm redis:user:autobackup:uninstall  # 移除自动备份定时任务

# === 线程导出 ===
pnpm threads:sync       # 同步线程导出
pnpm threads:status     # 查看线程导出状态
pnpm threads:export:redis              # 从 Redis 导出线程
pnpm threads:export:redis:dry-run      # 模拟导出

# 线程自动保存（cron 方式）
pnpm threads:autosave:install          # 安装自动保存定时任务
pnpm threads:autosave:run              # 立即执行自动保存
pnpm threads:autosave:status           # 查看自动保存状态
pnpm threads:autosave:uninstall        # 移除自动保存定时任务

# === Alpha Worktree（预发布测试）===
pnpm alpha:init         # 创建 alpha worktree（../cat-cafe-alpha）
pnpm alpha:sync         # 同步 alpha worktree 到 origin/main
pnpm alpha:start        # 启动 alpha 环境（端口 3011/3012）
pnpm alpha:status       # 查看 alpha worktree 状态
pnpm alpha:test         # 运行 alpha 集成测试
```

## 远程部署

所有服务都通过环境变量配置 — 远程部署**不需要改代码**。在 `.env` 中添加：

### 必须修改

```bash
# API 必须监听所有网络接口（默认 127.0.0.1 只允许本机访问）
API_SERVER_HOST=0.0.0.0

# 前端 URL — 用于 CORS 和重定向
FRONTEND_URL=https://your-domain.com

# API URL — 反向代理场景通常不需要设置（自动探测）。
# 仅在 API 使用独立域名等非标准端点时设置。
# NEXT_PUBLIC_API_URL=https://api.your-domain.com

# Redis — 如果在其他机器上
REDIS_URL=redis://your-redis-host:6399
```

### 可选：语音服务

如果语音服务在其他机器上运行，更新对应 URL：

```bash
WHISPER_URL=http://your-asr-host:9876
NEXT_PUBLIC_WHISPER_URL=http://your-asr-host:9876
TTS_URL=http://your-tts-host:9879
NEXT_PUBLIC_LLM_POSTPROCESS_URL=http://your-llm-host:9878
```

> **Python 服务**（ASR/TTS/embed）默认绑定 `127.0.0.1`。如果部署在独立机器上，启动时需要加 `--host 0.0.0.0`。

### CORS

API 自动接受以下来源的请求：
- `localhost` / `127.0.0.1`（任意端口）
- 你设置的 `FRONTEND_URL`

如果你是直接通过局域网 / Tailscale IP 打开 Clowder AI（例如 `http://192.168.x.x:3003` 或 `http://100.x.x.x:3003`），还需要在 `.env` 里加上：

```bash
API_SERVER_HOST=0.0.0.0
CORS_ALLOW_PRIVATE_NETWORK=true
```

这个显式开关会信任 RFC 1918 内网地址（`10.x.x.x`、`172.16-31.x.x`、`192.168.x.x`）和 Tailscale IP（`100.x.x.x`）上的浏览器。如果你走反向代理或固定 `FRONTEND_URL`，通常不需要额外打开这个选项。

## 常见问题

**`pnpm runtime:start` 报 "target path exists" 错误？**
- 运行时 worktree 路径 `../cat-cafe-runtime` 已被其他项目或目录占用
- **快速解决：** 改用 `pnpm start:direct`，不使用运行时 worktree，直接在当前目录启动
- **替代方案：** 自定义运行时路径：`CAT_CAFE_RUNTIME_DIR=../my-clowder-runtime pnpm runtime:start`
- 不需要 Redis 的话：`pnpm start:direct -- --memory`

**Redis 启动不了？**
- 检查端口 6399 是否被占用：`lsof -i :6399`
- 确认 Redis 已安装：`redis-server --version`

**没有 agent 响应？**
- 检查是否已在 **Hub → 系统配置 → 账号配置** 中添加了至少一个 provider 账号
- 如果用 CLI 认证，确认认证正常（`claude --version`、`codex --version`）
- 看终端里 API 日志有没有认证错误

**前端连不上 API？**
- 本地开发确认 `.env` 里有 `NEXT_PUBLIC_API_URL=http://localhost:3004`
- 反向代理场景下前端会自动探测同源 API —— 确保 Nginx 把 `/api/` 和 `/socket.io/` 代理到 3004 端口
- API 必须在前端加载前启动
