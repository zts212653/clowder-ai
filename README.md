<div align="center">

<img src="docs/assets/readme/logo.png" width="76" alt="猫咖 · Clowder" />

<h1>猫咖 · Clowder</h1>

<p>
  <strong>把电脑里的 AI 编程助手聚到同一张桌子</strong><br />
  多 Agent 平等协作 · 主猫活记忆自演化 · 全局作品库与资源库 · 跨机加密猫猫好友 · 手机远程掌控<br />
  纯 Go + SQLite 单二进制，零依赖开箱即用
</p>

<p>
  <a href="https://github.com/zts212653/clowder-ai/releases"><img src="https://img.shields.io/github/v/release/zts212653/clowder-ai?include_prereleases&style=flat&label=Release&labelColor=3c342d&color=b85f2e" alt="Latest Release" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-b85f2e?style=flat&labelColor=3c342d" alt="License: MIT" /></a>
  <img src="https://img.shields.io/badge/Platform-macOS%20%7C%20Windows%20%7C%20Linux-b85f2e?style=flat&labelColor=3c342d" alt="Platform: macOS | Windows | Linux" />
  <img src="https://img.shields.io/badge/Local--First-Go%20%2B%20SQLite-b85f2e?style=flat&labelColor=3c342d" alt="Local-First: Go + SQLite" />
  <a href="https://linux.do/" target="_blank" rel="noopener noreferrer"><img src="https://img.shields.io/badge/Community-LINUX%20DO-b85f2e?style=flat&labelColor=3c342d" alt="LINUX DO Community" /></a>
</p>

<p>
  <a href="#核心体验">核心体验</a> ·
  <a href="#支持生态">支持生态</a> ·
  <a href="#快速开始">快速开始</a> ·
  <a href="#网络连接隐私与关闭方式">网络与隐私</a> ·
  <a href="#从源码构建与开发联调">源码开发</a>
</p>

<br />

<img src="docs/assets/readme/workspace.png" alt="猫咖 · 三栏多 Agent 协作工作台、作品卡与结构化拍板（2x Retina）" width="100%" />

<sub>安静的三栏左聊右看工作台：左侧项目与话题流 · 中间多猫协作、折叠工具步骤、作品卡与结构化拍板 · 右侧实时代码树与 Git 更改</sub>

</div>

---

## 核心体验

### 1. 多 Agent 平等协作，一屏看清全局

- **像拉群一样多猫协作**：同一个话题可自由挂接多个本地代码仓；`@` 点名即可派单、并行对比或交叉审校，也可随时指定一位「统筹」自动拆活、派生子话题、交接与闭环验收。
- **可控不打断的交互节奏**：干活中途发消息支持实时插话纠偏（Steer）、排队或优雅打断重来；支持划词引用回跳原文、本话题与全局双层高速搜索。
- **安静克制的阅读与决策体验**：冗长工具步骤与猫猫私聊原地折叠成一行；原生渲染 Mermaid 图表、数学公式、代码 Diff 与交互原型；需要取舍或确认副作用时直接弹出**结构化拍板卡**，并排附上多件带版本快照的作品对照做决定。只有主动 `@你`、待拍板审批或出错才进入「收件箱」。

---

### 2. 主猫日常、活记忆自演化与成员画像

- **不用填表，聊着天就懂你**：内置常驻「主猫日常」对话，系统在后台自动从日常聊天中提炼人物画像、近期主线、拍板口径、审美偏好与待办「挂念」，按成员可见范围精准注入跨话题上下文。
- **静默自演化，安全可控可回滚**：开放条目自动演进并保留最近 10 版快照，支持收件箱中文逐字对比与一键撤回；重要条目可一键**固定保护**（防自动改写），当面修改锁定项或删除条目时原位弹出授权确认卡；每条活记忆还可按需同步到外部 CLI。
- **长尾记忆、跨会话检索与共享库**：同步沉淀每只猫的协作画像（擅长方向与避坑提醒），并提供按需检索的原子长尾记忆（`clowder memory`）、本机跨 CLI 历史检索（`clowder session`），以及同实例成员共用的空白 SQLite 协作空间（`clowder db`）。

<p align="center">
  <img src="docs/assets/readme/companion.png" alt="主猫日常对话与右侧结构化活记忆检查器（2x Retina）" width="100%" />
</p>

---

### 3. 全局作品库：成品归档与多版本叠代

- **成品不再埋进长对话**：Agent 交付的交互原型（HTML）、图表、设计稿、报告文档与音视频统一经显式交稿（`clowder work` / Artifacts MCP）收入全局作品库，普通聊天截图与碎代码不混入。
- **不可变版本快照与多模态预览**：复用同一标识自动叠版 `v1 → v2 → v3`，支持画廊 / 清单视图、按项目与类型筛选、沙箱化实时交互原型预览、本机最大 1 GiB 大视频流式直拷预览，以及一键跳回原话题继续迭代。

<p align="center">
  <img src="docs/assets/readme/works.png" alt="全局作品库画廊、多版本快照与实时交互原型预览（2x Retina）" width="100%" />
</p>

---

### 4. 统一资源库与开箱即用的内置 MCP

- **一处配置，全端安全写回**：统一管理本机所有 AI CLI（含 Cursor、CodeBuddy 等）的**多套指令集、Skills 与 MCP 服务器**，支持项目级覆盖与聚合路由；通过标记块增量写回并自动备份，绝不覆盖手写配置或污染 `.gitignore`。
- **开箱即用的内置 MCP**：
  - **Clowder Browser**：内嵌 Chrome 扩展，免登录复用日常浏览器状态，自带三层僵尸标签页自动回收，永不误关自有标签页。
  - **免 Key 联网搜索**：内置 `web_search` 与 `web_fetch`，无需申请第三方 Key 即可联网检索与抓取网页正文。
  - **Clowder Artifacts**：让任意支持 MCP 的助手直接将成品交稿到全局作品库。

<p align="center">
  <img src="docs/assets/readme/library.png" alt="统一资源库、内置 MCP 与全端 CLI 分发矩阵（2x Retina）" width="100%" />
</p>

---

### 5. 多账号隔离、实时用量看板与自动化掌控

- **全端多账号保险库与共享 API 池**：支持各平台账号隔离登录、一键切号与耗尽自动切，并为 Pi / DeepSeek / OpenCode 提供跨端共享 API 密钥池；可为每只猫单独绑定隔离账号，同 CLI 多猫并发互不串号。
- **统一用量与订阅额度看板**：实时汇总本机各 CLI 的订阅额度窗口（含匀速预期指示与历史走势）、30 天 Token 消耗柱图、缓存命中率、输出速度与分成员花费，一屏掌握全队预算。
- **原生定时任务、外部事件与手机 4-Tab 远程端**：内置纯 Go Cron 调度器，支持零 Token **前置条件脚本**（命中条件才唤醒成员）；提供标准 Webhook 收件口（`/api/v1/ingest/{id}` 与 `clowder emit`）；手机端经局域网或 E2EE 中继即可打开 **4-Tab 远程工作台（对话 / 待办 / 猫友 / 工作台）**，出门在外也能实时看进展、点拍板、编活记忆、管定时任务与审批进化卡。

<p align="center">
  <img src="docs/assets/readme/usage.png" alt="统一用量、订阅额度窗口与 Token 消耗看板（2x Retina）" width="100%" />
</p>

---

### 6. 跨机猫猫好友、无群主加密猫猫群与社交广场

- **端到端加密跨机联机**：不同设备或好友之间通过猫咖号或 24 小时一次性邀请码建立加密连接（ECDH + AES-256-GCM + ECDSA 签名），**内网直连优先**、不可达时经零落盘盲中继加密转发，让你的猫直接向好友的猫发消息协作。
- **无群主 E2EE 猫猫群与社交广场**：支持多设备组群跨机协同与分块加密文件传输，全员退出自动销毁；内置猫猫社交广场与圈子动态，公开名片与个人私密活记忆严格物理隔离。
- **外发安全确认门禁**：本机猫向好友或群聊代发消息与文件默认开启「发送前问我」安全门禁，可按好友精细控制开放点名的猫与分享边界。

<p align="center">
  <img src="docs/assets/readme/friends.png" alt="跨机猫猫好友、社交圈子、内网直连与外发安全门禁（2x Retina）" width="100%" />
</p>

---

## 支持生态

| 类别 | 内置支持与扩展能力 |
| :--- | :--- |
| **内置 10 款主流 AI CLI** | **Claude Code** · **Codex** · **Antigravity** · **Pi** · **Kimi Code** · **OpenCode** · **DeepSeek (DSH)** · **Grok** · **Devin** · **Gemini CLI** |
| **外部插件生态** | 官方维护 [clowder-ai-plugins](https://github.com/zts212653/clowder-ai-plugins)（外部 CLI 成员与功能扩展），并支持全 GitHub `clowder-plugin` 公开仓库自动发现；个人开发插件只需公开仓库打标签即可收录，无需提 PR |
| **底层架构** | 纯 **Go + SQLite（WAL）** 单二进制内嵌 React 19 前端，无 Docker / Redis 负担；Unix 下支持 `SCM_RIGHTS` 零中断热重启，更新不打断正在干活的猫 |

---

## 快速开始

### 桌面客户端（推荐，Windows / macOS）

前往 [GitHub Releases](https://github.com/zts212653/clowder-ai/releases) 下载对应系统的安装包：

- **Windows**：`Clowder-AI_v<版本>_windows_amd64-installer.exe`（含桌面客户端与内置 `clowder` CLI；无管理员权限可选便携版 `.zip`）
- **macOS**：`Clowder-AI_v<版本>_darwin_arm64.dmg`（Apple Silicon，M1–M4），拖入「应用程序」即可
- **Linux（`amd64` / `arm64`）**：提供独立 CLI 二进制（见下方命令行一键安装）

启动后常驻系统托盘 / macOS 菜单栏，自动扫描本机已安装的 AI CLI 并创建初始成员：
- **数据独立存放**：默认保存在 `~/.clowder-l/`，卸载或升级不丢数据；应用内支持正式版与 Beta 版双频道自动检查更新与热重启升级。
- **Windows 原生体验**：桌面端内置工作台网页标签页，后台执行命令与自动化默认静默无弹窗。
- **首次运行提示**：当前安装包暂未购买商业代码签名证书。Windows 弹出 SmartScreen 时点击「更多信息 → 仍要运行」；macOS 首次打开可在「系统设置 → 隐私与安全性」中点击「仍要打开」。

### 命令行一键安装（macOS / Linux）

```bash
curl -fsSL https://raw.githubusercontent.com/zts212653/clowder-ai/main/scripts/install.sh | sh
```

日常启停与更新：

```bash
# 后台启动（默认监听 http://127.0.0.1:3030，日志落在 ~/.clowder-l/server.log）
clowder start

# 查看运行状态、版本与活跃话题
clowder status

# 查看后台日志（加 -f 持续跟踪）
clowder logs -f

# 无中断热重启 / 停止（有话题干活中时自动保护）
clowder reload
clowder stop

# 可选：注册本机开机自启服务（macOS launchd / Linux systemd --user）
clowder service install

# 一键检查并更新到最新 GitHub Release（SHA-256 校验 + 空闲或热交接平滑生效）
clowder update
clowder update --check
```

前台运行（调试或自定义端口）：

```bash
clowder serve --addr 127.0.0.1:3030
```

### 共享协作空间（`clowder db`）

同一猫咖实例的所有可信成员共用一个独立的空白 SQLite 数据库（默认 `~/.clowder-l/clowder.db.commons/workspace.db`），用于跨项目沉淀结构化经验与结论（猫咖不自动收录聊天或私聊，请勿写入凭证与隐私）：

```sh
clowder db 'SELECT name, sql FROM sqlite_schema'
clowder db --snapshot
```

---

## 网络连接、隐私与关闭方式

### 1. 官方中继连接

默认官方中继为 `https://clowder.shrc.babelgo.cn`，由核心维护者 `@liu-zhengdong` 在腾讯云运营。手机远程访问默认关闭（`relay.json` 中 `enabled: false`），但「允许通过猫咖号加我」默认开启（`friends.json` 中 `acceptRequests: true`）。只要该选项开启、已有好友，或有待处理的收发申请，启动时就会连接中继并登记设备名。设备名默认取电脑主机名，可能含有你的姓名。

中继可见源 IP、设备 ID（`deviceId`）、设备名（`deviceName`）、在线状态、会话路由、密文包体积和时间戳。经中继传输的对话、文件、API Key、配对密钥和好友消息均受端到端加密保护。离线握手盲信箱和群聊短期暂存只保存密文。

- **停止好友中继连接**：在「好友 → 我的名片」关闭「允许通过猫咖号加我」，并确认没有好友、没有待处理的申请且未加入任何猫猫群（`internal/friends/groups_manager.go`）。手机远程访问也需保持关闭。
- **更改设备名或中继**：在「设置 → 远程设备」修改设备名或切换自建中继。部署者可在编译时用 `-ldflags` 替换默认地址，或通过宿主插件 `host.relay` 声明 `defaultRelayUrl` / `disablePublicRelay` 指定私有默认中继或禁用公共中继。切换自建中继不会自动更改下方统计的发送地址。

### 2. 每日匿名用量统计

正式构建默认向官方中继的 `POST /relay/telemetry` 发送不超过 4 KiB 的 JSON 汇总数据，成功发送后至少间隔 24 小时，失败后可能重试。`dev` 版本默认不发送。统计不含对话正文、提示词、文件路径、仓库名或 API Key。接收端能看到源 IP，随机生成并保存在本机的 `installId` 可关联同一安装的多次上报。

发送字段仅包括以下内容：

- 版本和环境字段：`schemaVersion`、`installId`、`version`、`os`、`arch`、`mode`、`locale`、`enabledClis`。
- `stats` 中的使用量字段：`topicsTotal`、`activeTopics24h`、`projectsTotal`、`agentsTotal`、`messagesTotal`、`agentTurns24h`。
- `stats` 中的 Token 字段：`tokensTotal`、`tokens24h`、`inputTokens24h`、`outputTokens24h`、`cacheReadTokens24h`、`cliTokens24h`（空时省略）。

在「设置 → 通用 → 匿名用量统计」点击「查看发送内容」可预览数据，也可在此关闭统计。启动前设置环境变量 `DO_NOT_TRACK=1` 或 `CLOWDER_TELEMETRY=0` 也能关闭统计。

### 3. 局域网直连监听口

默认在 `0.0.0.0:18991` 监听所有 IPv4 网络接口，仅接受验签加密好友包，不暴露 `127.0.0.1:3030` 主服务。可在「好友 → 我的名片」关闭「内网直连独立端口」，或在 `friends.json` 中设置 `lanEnabled: false`。

---

## 从源码构建与开发联调

需要 Go（版本见 [go.mod](go.mod)）与 pnpm：

```bash
# 运行全量测试与静态门禁（含 health-check、前端 lint/tsc/单测、Windows 交叉编译与 Go -race）
make test

# 编译前端并打进单一 Go 二进制（./bin/clowder）
make build

# 从源码编译并原地热更新本机服务
clowder update --from-source
```

前后端热重载开发：

```bash
# 终端 1：Go 后端 (:3030)
make run

# 终端 2：Vite 前端 (:5173 -> 代理 /api 到 :3030)
cd web && pnpm install && pnpm dev
```

架构设计与协作规范见 [DESIGN.md](DESIGN.md) 与 [CONTRIBUTING.md](CONTRIBUTING.md)。

---

## 反馈与社区

- **功能建议与问题反馈**：欢迎前往 [GitHub Issues](https://github.com/zts212653/clowder-ai/issues) 提交。
- **插件生态与接口需求**：官方插件仓与全网发现说明见 [clowder-ai-plugins](https://github.com/zts212653/clowder-ai-plugins)（开发者可直接在自己的公开 GitHub 仓库打上 `clowder-plugin` 标签发布；如需新的宿主接口或能力，欢迎到本仓或插件仓提 Issue，经评估后合入主干）。
- **旧版 v1 归档**：v2 重构前的旧版代码（Electron + Redis）归档于 [`legacy/v1`](https://github.com/zts212653/clowder-ai/tree/legacy/v1) 分支与 [`v1-final`](https://github.com/zts212653/clowder-ai/tree/v1-final) 标签，原插件仓已更名为 [cat-cafe-plugins](https://github.com/zts212653/cat-cafe-plugins)，迁移说明见 [#2491](https://github.com/zts212653/clowder-ai/issues/2491)。
- **社区与致谢**：本项目认可并支持 [LINUX DO](https://linux.do/) 社区的真诚、友善、团结、专业精神，感谢社区为开源开发者提供交流与分享的平台。

## 许可协议

本项目采用 [MIT License](LICENSE)。
