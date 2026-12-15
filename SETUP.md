# Setup Guide

**English** | [中文](SETUP.zh-CN.md)

---

## Prerequisites

| Tool | Version | Install |
|------|---------|---------|
| **Node.js** | >= 20.0.0 | [nodejs.org](https://nodejs.org/) |
| **pnpm** | >= 9.0.0 | `npm install -g pnpm` |
| **Redis** | >= 7.0 | `brew install redis` (macOS) or [redis.io](https://redis.io/download/) — *optional: use `--memory` flag to skip* |
| **Git** | any recent | Comes with most systems |

## Quick Start

### Choose an Installation Path

For most non-developer users, start with the desktop installer when a release asset is available:

| Platform | Recommended path | Notes |
|----------|------------------|-------|
| Windows | **Recommended:** download the portable ZIP plus `install-clowder.ps1`/`install-clowder.bat` and `SHA256SUMS.txt` from [Releases](https://github.com/zts212653/clowder-ai/releases), keep them together and double-click `install-clowder.bat` | No administrator rights or commercial code signing required; verifies SHA-256, installs under `%LOCALAPPDATA%\ClowderAI` and keeps user data in `%LOCALAPPDATA%\Clowder AI`; bundles the runtime, portable Node.js, Redis, Desktop/Start Menu shortcuts and first-run config generation. A signed `.exe` installer remains available when configured |
| macOS | Download the `.dmg` from [Releases](https://github.com/zts212653/clowder-ai/releases) | Drag to Applications; if the unsigned app is blocked, right-click → **Open** |
| Linux | Source setup or `bash scripts/install.sh` | Desktop AppImage is not available yet |

After launching the desktop app, go to **Hub → System Settings → Account Configuration** to connect provider API keys and CLI accounts. The installer prepares the local runtime; it does not complete your third-party provider login for you.

### Windows desktop data location

The `/DesktopDataRoot` custom-data-location procedures below apply **only to the signed Inno Setup `.exe` installer**. The primary portable installer does not accept `/DIR` or `/DesktopDataRoot`: it installs under `%LOCALAPPDATA%\ClowderAI` by default and always preserves user data in `%LOCALAPPDATA%\Clowder AI`; upgrades only switch version slots and never touch user data. With a Windows EXE installer that supports custom data locations, choose the procedure that matches your installation.

- **Fresh install:** Choose the program directory in Setup. Clowder-managed Redis data, conversations, transcripts, uploads, and desktop state go under `user-state\<Windows user SID>` in that directory. Windows temporary files, system records, and native client logins may still be stored on the system drive.
- **In-place upgrade:** Existing installations keep their current data location, including a legacy Windows user directory or an explicitly configured external root.
- **Reinstall in a different directory:** Your old data stays where it was. Use the procedure below if you need to attach a copy of that data.

#### Attach a copy of legacy data

These steps apply to a desktop install using the default `%LOCALAPPDATA%\Clowder AI` layout with readable old conversations and resources. Have the original Windows user and Clowder owner confirm the source instance, destination, and workspace access being carried forward. Check your current configuration first if the installation already has `desktop-data-root.json` or `desktop-instance.json`, or uses custom Redis, upload, or workspace locations. Upgrade an already configured installation with its existing settings. Setup rejects conflicting settings.

##### Check Redis, the target port, and the installation before copying

In the old app, record the latest message in the conversation. Open the original image and uploaded document. Record the links, source paths, and SHA-256 hashes using PowerShell's `Get-FileHash -Algorithm SHA256 -LiteralPath <file path>`. Ask the source instance administrator to identify the Redis server used by the API from its actual connection and listening process. On that server, an authorized administrator can inspect `INFO persistence`, `CONFIG GET dir`, `CONFIG GET dbfilename`, and `CONFIG GET appendonly`. With AOF enabled, check the configured append filename and whether this Redis version uses a directory containing a manifest and segments. Verify that the copy covers the active persistence files. Redis started by the desktop normally writes to `data\redis` inside its app data directory. A reused external Redis may write elsewhere. For custom persistence or upload paths, confirm with the administrator how the destination layout can restore those files. Keep using the original instance if the source, coverage, or consistency cannot be verified.

The ordinary `/DesktopDataRoot` installation uses Redis port `6399`. Before copying, run `Get-NetTCPConnection -State Listen -LocalPort 6399` in PowerShell and identify the owner of any listening PID. The port must be available when the destination starts. Pause the attachment if another instance needs to keep it. The `REDIS_PORT` environment variable cannot override this path. Setup accepts `/RedisPort` only with `/DesktopInstanceRoot`, which cannot be combined with `/DesktopDataRoot`.

Before copying, record whether the install directory contains `desktop-data-root.json`, `desktop-instance.json` (including the older marker under `desktop-dist`), the `user-state` directory, or `desktop-dist\Clowder AI.exe`, and whether Setup recognizes an existing installation. Save a copy and hash of the working configuration.

| Installation state | Supported action |
| --- | --- |
| No such markers, either on first install or during an upgrade of an unmarked legacy install | Pass `/DesktopDataRoot` on the first run of this Setup. |
| `desktop-data-root.json` already contains `mode: install`, including a marker written before an interrupted installation | Keep the saved configuration. Running Setup in the same directory with a different root is rejected even before the first app launch. Preserve any newly created conversations and the old data. |
| An external root is already saved | Omit the argument or specify the same physical root. A different root is rejected. Maintain an isolated installation using its original instance settings. |

Choose **Quit from the old desktop app's system tray**. Closing a window can leave the app running. Confirm the source API and web services have stopped. Have the Redis administrator verify that recent writes are durable and that the source will have no writers during the copy. A reused Redis server may keep running after Quit. Any shutdown or consistent backup must follow that instance's ownership and operating procedure. Preserve the source files before copying.

If Setup stops, record its log and the actual executable, directories, and markers. If an ordinary fresh install leaves only `user-state`, with no marker or executable and no recognized existing installation, retrying with no arguments reports `The installation data directory already exists without a marker`. Keep that directory and use the previously working installation and data until the administrator has identified the contents and installation state. If Setup already wrote a marker, follow the table above and the rollback steps below.

##### Copy and attach the data

1. Keep the old installer, source data, and original configuration. This example starts from an unmarked default installation.
2. As the original Windows user, prepare an empty, existing directory outside the installation, such as `D:\Clowder-Profile`. Keep it accessible only to that user and the necessary system administrators. In the Windows folder properties, check that the original user owns the directory. Copy the full `%LOCALAPPDATA%\Clowder AI` directory to `D:\Clowder-Profile\Clowder AI`, including Redis persistence, conversations, transcripts, databases, `uploads`, and project settings. Keep the original system-drive copy for rollback and allow space for the full copy on the target drive.
3. Copy the old app data directory's `project\.cat-cafe\workspace\linked-roots.json` **without editing it** to `D:\Clowder-Profile\.cat-cafe\workspace\linked-roots.json`. Keep the source file and the copy already in the app data directory. Verify both mappings have the same SHA-256. Keep the existing root IDs, aliases, and grants. Leave the original workspaces and image files at their original physical paths. Stop and check the source and authorization if a mapping or file is missing or if the new mapping location already contains different bytes.
4. Run Setup from a regular Command Prompt under the original account and approve UAC if prompted. Set `/DesktopDataRoot` to the **outer directory**, `D:\Clowder-Profile`. Substitute your actual old installation directory for `/DIR` in this example. After installation, check that `desktop-data-root.json` in the install directory records the outer directory, with the app data in its `Clowder AI` subdirectory.

   ```cmd
   "ClowderAI-Setup.exe" /DIR="C:\Program Files\ClowderAI" /DesktopDataRoot="D:\Clowder-Profile"
   ```

5. As the original user, open the same conversation and follow its original image and upload links. Save both files to a separate verification directory and compare their hashes using the same `Get-FileHash` command. Quit and restart the app, then check both links again before opening the workspace list or registering a directory. Pause everyday writes until verification has passed so you can return to the pre-attachment history.

Only the Windows account bound to the external data directory uses it. Other accounts launching an installation with a recorded account SID keep their own legacy data location. Older markers that record only the path still work when the app can verify that the folder belongs to the current Windows account. To record that account in an older marker, run Setup normally from the original account and pass the same physical folder to `/DesktopDataRoot`.

#### Recover an external data root

The desktop stops before starting its services if the configured folder is unavailable or its ownership cannot be verified. Reconnect the drive at its original path and launch from the original Windows account. Keep the marker and data if the drive is still unavailable, the marker is damaged, or the account needs permissions repaired.

Both the original account and the elevated Setup process must resolve the path to the same folder and verify the same account. Setup stops before replacing program files if those checks fail. The original account may own the folder directly. A folder owned by the `Administrators` group (`S-1-5-32-544`) is also supported when the original account has an individual Full Control grant for the folder and its descendants. Windows may inherit this grant from the parent. Other ordinary accounts may only have root-level Read attributes permission. Group membership alone does not supply the individual grant.

From a regular PowerShell window under the original account, read the user SID, folder owner and access rules. Ask a Windows administrator to verify or restore the original account's permissions before retrying.

```powershell
whoami /user
(Get-Acl -LiteralPath 'D:\Clowder-Profile').GetOwner([System.Security.Principal.SecurityIdentifier]).Value
icacls 'D:\Clowder-Profile'
```

- **First attachment from the default legacy layout, with no existing install marker.** Keep the original data and any copy already made. From File Explorer running as the original account, create a new empty folder outside the install directory in a location that account can write to, for example `D:\Clowder-Profile-User`. Check that its owner SID matches the original user and that access is limited to that user and necessary system administrators. Repeat the copy and verification steps above from the known-good source. In the Setup command, use `/DesktopDataRoot="D:\Clowder-Profile-User"`. If you cannot prepare a folder that meets these conditions, keep using the original data location.
- **Installation already has a marker.** Setup rejects a different `/DesktopDataRoot` for this installation. Keep the existing folder and its copies, and use the rollback steps below to return to the last known working configuration. If you have no working original configuration to restore, preserve the marker and all data copies while the original account owner and administrator check the setup.

#### Restore the original data location

If attachment fails, quit the app and wait for its services to stop. The ownership check leaves the marker as it was. If the installation already has the last working marker state, leave it in place. If an attachment attempt created or changed `desktop-data-root.json`, have an administrator with access to the install directory back up that file. To restore an originally unmarked default installation, move the new marker outside the install directory. If a working marker was already present before the attachment, restore its original file from your backup. Keep both data copies. Relaunch as the original user and verify the same conversation, image, and upload. Restoring the marker only changes the data location. Restore the old program separately with the old installer if needed.

Use the source setup below if you want to develop Clowder, run from a specific branch, or no desktop installer is available for your platform.

### Source Setup

```bash
# 1. Clone
git clone https://github.com/zts212653/clowder-ai.git
cd clowder-ai

# 2. Install
pnpm install

# 3. Build (required — creates dist/ for workspace packages)
pnpm build

# 4. Configure infrastructure (API keys are added via UI after launch)
cp .env.example .env

# 5. Run (from this checkout, using the .env above)
pnpm start
```

To enable local semantic rerank for the memory system, install the **Embedding** service from Console settings — the installer creates `~/.cat-cafe/embed-venv` with the right backend for your platform (MLX on Apple Silicon, fastembed/ONNX or sentence-transformers elsewhere). On Windows, `pnpm start` / `pnpm start:direct` then auto-launches `scripts/services/embed-server.ps1` when Console reports the service as installed + enabled. Uninstalling or disabling via Console will skip the autostart.

In a fresh clone, `pnpm start` runs from your current checkout and reads its `.env`: it builds, starts Redis, and launches Frontend (port 3003) + API (port 3004). It runs exactly the code you have checked out — it does not switch to `origin/main` or create another worktree. (Upgrading a checkout that already has a runtime worktree? See the note under [Start Commands](#start-commands).)

> **Optional:** if you want a separate runtime that always tracks `origin/main`, use `pnpm runtime:start` — see [Optional: Isolated Runtime Worktree](#optional-isolated-runtime-worktree-pnpm-runtimestart).

Open `http://localhost:3003` and start talking to your team.

> **Alternative — One-line installer (Linux):** `bash scripts/install.sh` handles Node, pnpm, Redis, dependencies, `.env`, and first launch in one step. On **Windows**, use `scripts/install.ps1` then `scripts/start-windows.ps1`.

## Start Commands

| Command | What it does |
|---------|-------------|
| `pnpm start` | Build → start Redis + API + Frontend from the current checkout (reads its `.env`) |
| `pnpm start --memory` | Same, but skip Redis (in-memory store, data lost on restart) |
| `pnpm start --quick` | Same, but skip rebuild (use existing `dist/`) |
| `pnpm start --daemon` | Same, but run in background (logs to `cat-cafe-daemon.log`) |
| `pnpm start:status` | Check the background daemon that `pnpm start` uses |
| `pnpm stop` | Stop a background daemon started from this checkout (stop a runtime worktree with `pnpm runtime:stop`) |
| `pnpm start:direct` | Always start the current checkout directly, even if a runtime worktree exists — use this to pin a version |

A release archive without its own `.git` (for example an unpacked offline bundle) keeps starting in place through the runtime entry.

> **Upgrading from an earlier version?** If this checkout already has a `../cat-cafe-runtime` worktree, `pnpm start` and `pnpm start:status` keep using it, so the members and settings you configured there stay in effect; stop it with `pnpm runtime:stop`. Runtime options (`--dir`, `--branch`, `--remote`, `--sync`, `--no-sync`, `--no-install`, `--expected-target-sha`) and the `CAT_CAFE_RUNTIME_DIR` / `CAT_CAFE_RUNTIME_BRANCH` / `CAT_CAFE_RUNTIME_REMOTE` variables also keep `pnpm start` on the runtime. `pnpm start:direct` starts this checkout instead and uses its own `.cat-cafe/`, `.env` / `.env.local`, `packages/api/uploads` and `data/` — nothing is copied over from the runtime.

## Optional: Isolated Runtime Worktree (`pnpm runtime:start`)

If you want the running instance to stay separate from the checkout you edit, opt into a **runtime worktree**:

```
your-projects/
├── clowder-ai/             # Your development checkout (feature branches, edits)
└── cat-cafe-runtime/       # Created by pnpm runtime:start (tracks origin/main)
```

| Command | What it does |
|---------|-------------|
| `pnpm runtime:start` | Init (first time) → sync to origin/main → build → start Redis + API + Frontend from `../cat-cafe-runtime` |
| `pnpm runtime:restart` | Sync to the latest origin/main and restart the runtime |
| `pnpm runtime:status` | Show worktree path, branch, HEAD, ahead/behind |
| `pnpm runtime:stop` | Stop the runtime daemon |
| `pnpm runtime:init` | Only create the runtime worktree (no start) |

The runtime worktree runs `origin/main`, not your local branch. It reads its own `.env` inside `../cat-cafe-runtime`; only `.cat-cafe/cat-catalog.json`, `accounts.json` and `credentials.json` are copied from your checkout when the worktree is created.

> Runtime contract (ADR-039 passive frozen): `pnpm runtime:start` is the single entry; sync+build+restart are folded into one command. There is no standalone sync — that was removed to prevent stale-dist crashes (see ADR-039).

> **Custom runtime path:** Set `CAT_CAFE_RUNTIME_DIR` to use a different location: `CAT_CAFE_RUNTIME_DIR=../my-clowder-runtime pnpm runtime:start`

## Running a Specific Version (Without Auto-Update)

To **stay on a specific release** — for stability, reproducibility, or because you're not ready to update — check it out and start it with `pnpm start:direct`: it always runs the checked-out commit and never auto-updates. (In a fresh clone `pnpm start` behaves the same, but a checkout that still has a runtime worktree keeps running that runtime, which follows `origin/main`.)

### Option 1: Checkout a Release Tag

Clowder publishes [tagged releases](https://github.com/zts212653/clowder-ai/releases) (`v0.1.0`, `v0.2.0`, `v0.3.0`, `v0.4.0`, etc.). To run a specific version:

```bash
# 1. Clone (or use your existing clone)
git clone https://github.com/zts212653/clowder-ai.git
cd clowder-ai

# 2. Checkout the version you want
git checkout v0.4.0          # or any tag from the Releases page

# 3. Install + build
pnpm install
pnpm build

# 4. Configure infrastructure (API keys are added via UI after launch)
cp .env.example .env

# 5. Start the checked-out version (no auto-update)
pnpm start:direct

# No Redis? Use in-memory mode
pnpm start:direct -- --memory
```

### Option 2: Stay on Your Current Commit

If you've already cloned and are happy with the current version, use `pnpm start:direct` — it always runs your current checkout:

```bash
pnpm start:direct            # Runs from current checkout, no sync
pnpm start:direct -- --quick # Skip rebuild too
```

### `pnpm start`, `pnpm start:direct` and `pnpm runtime:start`

| Command | Auto-syncs to latest? | Creates worktree? | Use case |
|---------|----------------------|-------------------|----------|
| `pnpm start` | **No** in a fresh clone (runs your checkout); keeps an existing runtime worktree | No | Everyday use |
| `pnpm start:direct` | **No** — always runs your current checkout | No | Pin to a specific version or branch |
| `pnpm runtime:start` | **Yes** — syncs to `origin/main` | Yes (`../cat-cafe-runtime`) | A separate runtime that always runs the latest main |

> **Updating later:** When you're ready to update, simply `git fetch && git checkout v0.5.0` (or whichever new tag), then `pnpm install && pnpm build && pnpm start:direct`.

## Background / Daemon Mode

By default `pnpm start` runs in the foreground — if you close the terminal or SSH disconnects, the services stop. Use `--daemon` to run in the background:

```bash
# Start in background
pnpm start --daemon

# Combine with other flags
pnpm start --daemon --memory
pnpm start --daemon --quick

# Check status
pnpm start:status

# View logs
tail -f cat-cafe-daemon.log

# Stop
pnpm stop
```

The daemon writes logs to `cat-cafe-daemon.log` in the project root (or runtime worktree root). A PID file (`~/.cat-cafe/daemon.pid`) tracks the running process.

`pnpm start:status` reports the daemon that `pnpm start` uses. `pnpm stop` stops a daemon started from this checkout; if `pnpm start` is using an existing runtime worktree, stop it with `pnpm runtime:stop`.

> **Alternative approaches** (if you prefer not to use `--daemon`):
> - **tmux / screen**: `tmux new -s cat-cafe` → `pnpm start` → detach with `Ctrl+B D`
> - **nohup**: `nohup pnpm start > cat-cafe.log 2>&1 &`
> - **systemd** (Linux production): create a service file — see below

<details>
<summary>systemd service file example</summary>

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

## Configuration

### Infrastructure (`.env`)

The `.env` file configures **infrastructure only** — ports, Redis, and optional service URLs. Model API keys are managed through the web UI (see below).

**Redis** — persistent store for threads, messages, tasks, and memory:

```bash
REDIS_URL=redis://localhost:6399
```

The `pnpm start` command auto-starts Redis on port 6399. Data persists in `~/.cat-cafe/redis-dev/`.

**No Redis?** Use `pnpm start --memory` for in-memory mode (data lost on restart — fine for trying things out).

**Frontend:**

```bash
NEXT_PUBLIC_API_URL=http://localhost:3004
```

### Model Access (UI)

After launching, open `http://localhost:3003` and navigate to **Hub → System Settings → Account Configuration** to set up your model providers.

There are two types of accounts:

| Type | How It Works | Providers |
|------|-------------|-----------|
| **Built-in (OAuth / CLI subscription)** | Authenticate via the provider's CLI tool (`claude`, `codex`, `gemini`). No API key needed — the CLI subscription handles auth. | Claude, GPT/Codex, Gemini |
| **API Key** | Enter your API key + base URL for direct API access. Works with any OpenAI-compatible or Anthropic-compatible endpoint. | Claude, GPT, Gemini, **Kimi, GLM, MiniMax, Qwen, OpenRouter**, and more |

**Steps:**
1. Click **"Add Account"** in the Account Configuration tab
2. Choose a provider or add a custom one
3. For built-in providers: select OAuth/subscription mode (no key needed if CLI is authenticated)
4. For API key providers: enter your API key and (optionally) a custom base URL
5. Click **Save**

**Adding Chinese / third-party providers (Kimi, GLM, MiniMax, Qwen, OpenRouter):**

These providers are configured as API key accounts with a custom base URL. In the **Account Configuration** UI, add a new account, choose the provider, enter your API key, and set the base URL to the provider's OpenAI-compatible endpoint. Select the appropriate protocol and click **Save**.

**Example — Alibaba Bailian (Qwen):**

![Provider account configuration for Bailian](docs/setup/setup-provider-bailian.png)

> **Legacy `.env` fallback:** The system still reads `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, and `GOOGLE_API_KEY` from `.env` as a fallback, but this path is deprecated. Use the UI for all new setups.

### Member Configuration

To add team members (cats) that use specific providers:

1. Go to **Hub → Member Collaboration → Overview**
2. Each member can be bound to a provider account from your Account Configuration
3. Built-in providers support OAuth; third-party providers use API key accounts

![Member bound to Bailian provider](docs/setup/setup-member-binding.png)

#### OpenCode connection (CLI / ACP)

For OpenCode-backed members such as the Qwen example above, open **Advanced connection → Adapter** in the current member editor to choose CLI or ACP. Older versions may label this CLI/ACP selector **Transport**. It selects the runtime carrier only; it does not change provider authentication or the API key:

- **CLI (default)**: launches `opencode run` with the bound account's API key / base URL. Prefer this for OpenCode-backed OpenAI-compatible providers.
- **ACP**: launches a separate `opencode acp` subprocess. It requires a locally working OpenCode ACP setup; it does not repair provider/key configuration by itself.

When ACP is selected, the separate **Transport** field chooses **stdio / HTTP stream** for ACP. It does not switch the member between CLI and ACP; use **Adapter** for that.

Start with CLI to verify connectivity. If ACP reports `ACP process exited: code=1`, set **Adapter** back to **CLI**, then run `opencode --version` and `opencode acp` in the same project directory and capture the full subprocess exit output.

Use the OpenAI-compatible **root** base URL (usually ending at `/v1`), not the final `/chat/completions` endpoint. If one model fails under CLI while another model succeeds, treat model/provider availability or compatibility as a troubleshooting direction; a single observation is not enough to diagnose the cause, and this is not evidence that the CLI/ACP selector is missing.

> Other clients have their own carriers and authentication requirements; do not apply these OpenCode commands to them. The tutorial screenshot may show older field names; use the current installed member editor.

## Optional Features

Clowder works out of the box with model access and Redis (or `--memory` mode). Everything below is opt-in.

### Design Tooling (Pencil MCP)

For design tasks, UI iteration, screenshots, and design-to-code workflows, install [Pencil](https://marketplace.visualstudio.com/items?itemName=highagency.pencildev) in your editor (VS Code, Cursor, or Antigravity).

Without Pencil: Clowder still runs, coding tasks still work, design tasks degrade to plain text guidance.

**Auto-configuration:** The capability orchestrator automatically detects your Pencil installation by scanning (in order):

1. `PENCIL_MCP_BIN` environment variable (explicit path — highest priority)
2. `~/.antigravity-ide/extensions/highagency.pencildev-*/`
3. `~/.antigravity/extensions/highagency.pencildev-*/` (legacy Antigravity)
4. `~/.vscode/extensions/highagency.pencildev-*/`
5. `~/.cursor/extensions/highagency.pencildev-*/`
6. `~/.vscode-insiders/extensions/highagency.pencildev-*/`

The newest version across all editors is selected. When two editors have the same version, Antigravity is preferred.

**Environment variable overrides:**

| Variable | Purpose | Example |
|----------|---------|---------|
| `PENCIL_MCP_BIN` | Force a specific Pencil binary path | `/path/to/mcp-server-darwin-arm64` |
| `PENCIL_MCP_APP` | Force which editor to connect to | `vscode`, `antigravity`, `cursor`, `vscode-insiders` |

**Diagnostics:** `pnpm mcp:doctor` shows MCP readiness (ready / missing / unresolved).

### Voice Input / Output

Talk to your cats hands-free. Requires local ASR/TTS services.

```bash
ASR_ENABLED=1
TTS_ENABLED=1
LLM_POSTPROCESS_ENABLED=1

# Speech-to-Text (ASR)
WHISPER_URL=http://localhost:9876
NEXT_PUBLIC_WHISPER_URL=http://localhost:9876

# Text-to-Speech (TTS)
TTS_URL=http://localhost:9879
# Optional override; by default Clowder AI uses ~/.cat-cafe/assets/tts
# TTS_CACHE_DIR=/absolute/path/to/tts-cache

# Speech correction (LLM post-processing)
NEXT_PUBLIC_LLM_POSTPROCESS_URL=http://localhost:9878
```

Supported engines: Qwen3-ASR (primary), Whisper (fallback) for input; Kokoro, edge-tts, Qwen3-TTS for output.
These services are disabled by default. Set the corresponding `*_ENABLED=1` flags only after you have installed the local dependencies.

**Starting voice services:**
```bash
# TTS (Text-to-Speech) — requires Python 3, creates venv at ~/.cat-cafe/tts-venv
./scripts/tts-server.sh                    # default: Qwen3-TTS (三猫声线)
TTS_PROVIDER=edge-tts ./scripts/tts-server.sh  # edge-tts fallback (no GPU needed)

# ASR (Speech-to-Text) — requires Python 3 + ffmpeg, unified whisper-stt service
WHISPER_MODEL=mlx-community/Qwen3-ASR-1.7B-8bit ./scripts/services/whisper-server.sh  # Qwen3-ASR
WHISPER_MODEL=mlx-community/whisper-large-v3-turbo ./scripts/services/whisper-server.sh # Whisper
```

> **System dependency**: `ffmpeg` is required for audio processing. Install with `brew install ffmpeg` (macOS) or `apt install ffmpeg` (Linux).

### API Gateway Proxy

Optional reverse proxy for routing API requests through third-party gateways. Useful when you need to route Claude API calls through a custom endpoint.

```bash
ANTHROPIC_PROXY_ENABLED=1          # default: 0 (disabled)
ANTHROPIC_PROXY_PORT=9877          # proxy listen port
```

Configure upstreams in `.cat-cafe/proxy-upstreams.json`:
```json
{ "my-gateway": "https://your-gateway.example.com/api" }
```

### Feishu (飞书 / Lark) Integration

Chat with your team from Feishu. Requires a self-built Feishu app.

**Step 1 — Create a Feishu app:**
Go to [Feishu Open Platform](https://open.feishu.cn/app) → Create Custom App (自建应用).

**Step 2 — Enable permissions:**
Under Permissions & Scopes (权限管理), add:
- `im:message` — read messages
- `im:message:send_as_bot` — send messages as bot
- `im:resource` — read media resources (images, files)
- `im:resource:upload` — upload media (required for native voice bubbles and image display)

> **Why `im:resource:upload`?** Without it, voice messages appear as text URLs and images are sent as links instead of native media. The bot automatically converts WAV audio to Opus format (via ffmpeg) and uploads it to Feishu for playback.

**Step 3 — Configure event subscription:**
Under Event Subscriptions (事件订阅):
- **Request URL**: `http(s)://<your-host>:3004/api/connectors/feishu/webhook`
- Subscribe to event: `im.message.receive_v1`
- The system auto-responds to Feishu's URL verification challenge.

**Step 4 — Set env vars:**
```bash
FEISHU_APP_ID=cli_xxx
FEISHU_APP_SECRET=xxx
FEISHU_VERIFICATION_TOKEN=xxx    # from Event Subscriptions page
```

**Step 5 — Enable the bot:**
In the Feishu app console → Bot (机器人), enable the bot capability. Users can then DM the bot to chat with your AI team.

> Currently supports DM (1:1) only. Group chat support is planned.

### Telegram Integration

> **Status: In Progress** — adapter code exists but not yet deployed/verified in production.

Chat with your team from Telegram. Requires a bot via @BotFather.

```bash
TELEGRAM_BOT_TOKEN=123456:ABC-DEF...
```

### GitHub PR Review Notifications

Get notified when GitHub reviews arrive. Tracked PRs are polled via the GitHub API — no mailbox setup required — and review comments are automatically routed to the right cat and thread.

```bash
# Optional background GitHub API token for review-content fetching.
# Repository operations use authenticated gh CLI; GitHub MCP is retired.
GITHUB_MCP_PAT=ghp_...
```

**How routing works (3-tier):**
1. **PR Registration** (primary): Cats register PRs via `register_pr_tracking` MCP tool when they open a PR. When a review arrives, it routes directly to that cat's thread.
2. **Title Tag** (fallback): If no registration found, the system looks for a cat name tag in the PR title (e.g., `[宪宪🐾]`) and routes to that cat's Review Inbox.
3. **Triage** (last resort): If no cat can be identified, the review goes to a Triage thread for manual assignment.

Review content is fetched via GitHub API (using `GITHUB_MCP_PAT`) for automatic severity extraction (P0/P1/P2 labeling).

### Web Push Notifications

Browser push notifications when cats need your attention.

```bash
VAPID_PUBLIC_KEY=...
VAPID_PRIVATE_KEY=...
VAPID_SUBJECT=mailto:you@example.com
```

Generate keys: `npx web-push generate-vapid-keys`

### Long-Term Memory (Evidence Store)

Project knowledge (decisions, lessons, discussions) is stored locally in SQLite — no external services required.

Each project gets its own `evidence.sqlite` file (auto-created on first run) with FTS5 full-text search. Data stays on your machine.

Cats use `search_evidence` and `reflect` MCP tools to query this store. No configuration needed — it works out of the box.

## Agent CLI Configuration

Each agent CLI (Claude Code, Codex, Gemini CLI) has its own configuration. Clowder provides project-level MCP server configs that connect agents to the platform:

- **Claude Code**: reads `.mcp.json` for MCP servers, `CLAUDE.md` for project instructions
- **Codex CLI**: reads `.codex/config.toml` for MCP servers, `AGENTS.md` for project instructions
- **Gemini CLI**: reads `.gemini/settings.json` for MCP servers, `GEMINI.md` for project instructions

### Codex CLI — "Stuck in a Box" Fix

If Codex (Maine Coon / 缅因猫) reports being unable to access files or tools, it's likely running in sandbox mode. Add these settings to your **user-level** Codex config (`~/.codex/config.toml`):

```toml
approval_policy = "on-request"         # ask before dangerous ops
sandbox_mode = "danger-full-access"    # allow file/network access

[sandbox_workspace_write]
network_access = true
```

> The project-level `.codex/config.toml` only contains MCP server definitions. Runtime settings like `sandbox_mode` and `approval_policy` must be set in `~/.codex/config.toml`.

## Windows Setup

Full Windows support is available via PowerShell scripts.

```powershell
# Install everything (Node.js, pnpm, Redis, CLI tools, auth)
.\scripts\install.ps1

# Start services
.\scripts\start-windows.ps1            # Full start (build + run)
.\scripts\start-windows.ps1 -Quick     # Skip rebuild
.\scripts\start-windows.ps1 -Memory    # No Redis (in-memory mode)

# Stop services
.\scripts\stop-windows.ps1
```

> **Note**: `scripts/install.sh` is Linux-only (Debian/RHEL). macOS users should install prerequisites manually (`brew install node pnpm redis`) and run `pnpm install && pnpm build && pnpm start`.

## Ports Overview

| Service | Port | Required |
|---------|------|----------|
| Frontend (Next.js) | 3003 | Yes |
| API Backend | 3004 | Yes |
| Redis | 6399 | Yes (or use `--memory`) |
| ASR | 9876 | No — voice input |
| TTS | 9879 | No — voice output |
| LLM Post-process | 9878 | No — speech correction |

## Useful Commands

```bash
# === Startup ===
pnpm start              # Start everything (Redis + API + Frontend) from this checkout
pnpm start --memory     # No Redis, in-memory mode
pnpm start --quick      # Skip rebuild, use existing dist/
pnpm start --daemon     # Start in background (daemon mode)
pnpm start:direct       # Always start this checkout directly (even if a runtime worktree exists)

# === Daemon Management ===
pnpm stop               # Stop the background daemon started from this checkout
pnpm start:status       # Check the daemon pnpm start uses
                        # View logs: tail -f cat-cafe-daemon.log

# === Runtime Worktree (optional, ADR-039 passive frozen) ===
pnpm runtime:init       # Create runtime worktree (first time only)
pnpm runtime:start      # Single entry: sync + build + start (no standalone sync)
pnpm runtime:status     # Show worktree status
pnpm runtime:stop       # Stop the runtime daemon

# === Build & Test ===
pnpm build              # Build all packages
pnpm dev                # Run all packages in parallel dev mode
pnpm test               # Run all tests

# === Code Quality ===
pnpm check              # Biome lint + format + feature doc + env-port drift checks
pnpm check:fix          # Auto-fix lint issues
pnpm lint               # TypeScript type check (per-package)
pnpm check:deps         # Dependency graph check (depcruise)
pnpm check:lockfile     # Verify lockfile integrity
pnpm check:features     # Feature doc compliance check
pnpm check:env-ports    # Env-port drift detection

# === Redis ===
pnpm redis:user:start   # Start Redis manually
pnpm redis:user:stop    # Stop Redis
pnpm redis:user:status  # Check Redis status
pnpm redis:user:backup  # Manual backup

# Redis auto-backup (cron-based)
pnpm redis:user:autobackup:install    # Install autobackup cron job
pnpm redis:user:autobackup:run        # Run backup now
pnpm redis:user:autobackup:status     # Check autobackup status
pnpm redis:user:autobackup:uninstall  # Remove autobackup cron job

# === Thread Exports ===
pnpm threads:sync       # Sync thread exports
pnpm threads:status     # Check thread export status
pnpm threads:export:redis              # Export threads from Redis
pnpm threads:export:redis:dry-run      # Dry-run export

# Thread auto-save (cron-based)
pnpm threads:autosave:install          # Install autosave cron job
pnpm threads:autosave:run              # Run autosave now
pnpm threads:autosave:status           # Check autosave status
pnpm threads:autosave:uninstall        # Remove autosave cron job

# === Alpha Worktree (pre-release testing) ===
pnpm alpha:init         # Create alpha worktree (../cat-cafe-alpha)
pnpm alpha:sync         # Sync alpha worktree to origin/main
pnpm alpha:start        # Start alpha environment (ports 3011/3012)
pnpm alpha:status       # Show alpha worktree status
pnpm alpha:test         # Run alpha integration tests
```

## Remote Deployment

All services are configured via environment variables — **no code changes needed** for remote deployment. Add these to your `.env`:

### Required Changes

```bash
# API must listen on all interfaces (default is 127.0.0.1 = localhost only)
API_SERVER_HOST=0.0.0.0

# Frontend URL — used for CORS and redirects
FRONTEND_URL=https://your-domain.com

# API URL — usually not needed behind a reverse proxy (auto-detected).
# Only set if you need a non-standard endpoint (e.g. separate API domain).
# NEXT_PUBLIC_API_URL=https://api.your-domain.com

# Redis — if running on a separate host
REDIS_URL=redis://your-redis-host:6399
```

### Optional: Voice Services

If voice services run on a different machine, update their URLs:

```bash
WHISPER_URL=http://your-asr-host:9876
NEXT_PUBLIC_WHISPER_URL=http://your-asr-host:9876
TTS_URL=http://your-tts-host:9879
NEXT_PUBLIC_LLM_POSTPROCESS_URL=http://your-llm-host:9878
```

> **Python services** (ASR/TTS/embed) bind to `127.0.0.1` by default. Add `--host 0.0.0.0` when starting them on a separate machine.

### CORS

The API automatically accepts requests from:
- `localhost` / `127.0.0.1` (any port)
- The `FRONTEND_URL` you set

If you open Clowder AI directly from a LAN / Tailscale IP (for example `http://192.168.x.x:3003` or `http://100.x.x.x:3003`), also set:

```bash
API_SERVER_HOST=0.0.0.0
CORS_ALLOW_PRIVATE_NETWORK=true
```

This opt-in trusts browsers from RFC 1918 private networks (`10.x.x.x`, `172.16-31.x.x`, `192.168.x.x`) and Tailscale IPs (`100.x.x.x`). If you use a reverse proxy or a fixed `FRONTEND_URL`, you usually do not need the extra flag.

### Owner Identity for LAN/Remote Mode

When the API is accessible from non-localhost addresses (`API_SERVER_HOST=0.0.0.0`), most privileged write operations (sensitive env vars, connector credentials, skill sync, default cat) require `DEFAULT_OWNER_USER_ID` to be set. Without it, these writes are rejected with 403 to prevent unauthorized LAN access. Plugin/capability config writes remain direct-localhost-only regardless of this setting.

```bash
# Required for LAN/Tailscale/remote deployments that need privileged writes
DEFAULT_OWNER_USER_ID=your-user-id
```

Local (localhost) deployments do **not** need this — all privileged writes work without it in single-user mode.

## Troubleshooting

**`pnpm runtime:start` fails with "target path exists"?**
- The runtime worktree path `../cat-cafe-runtime` is already occupied by another project or directory
- **Quick fix:** Use `pnpm start:direct` to run directly in your checkout without a runtime worktree
- **Alternative:** Set a custom runtime path: `CAT_CAFE_RUNTIME_DIR=../my-clowder-runtime pnpm runtime:start`
- If you don't need Redis: `pnpm start:direct -- --memory`

**Redis won't start?**
- Check if port 6399 is in use: `lsof -i :6399`
- Make sure Redis is installed: `redis-server --version`

**No agents responding?**
- Check that you've added at least one provider account in **Hub → System Settings → Account Configuration**
- If using CLI auth, verify it's working (`claude --version`, `codex --version`)
- Check the API logs in terminal for auth errors

**Frontend can't connect to API?**
- For local dev, `NEXT_PUBLIC_API_URL=http://localhost:3004` should be in `.env`
- Behind a reverse proxy, the frontend auto-detects the API at the same origin — make sure Nginx proxies `/api/` and `/socket.io/` to port 3004
- API must be running before frontend loads
