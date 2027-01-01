# Clowder-L — 终态架构设计

> 面向「多 Agent × 多人 × 多项目」的本机单进程协作工作台：纯 **Go + SQLite（WAL）** 单二进制后端 + **React 19** 三栏左聊右看前端（参考小黑笔记浅色纸面体系）。

## 1. 核心概念与界面骨架（布局 A）

- **三概念**：**项目**（M:N 多仓可挂）、**话题**（平等多主体对话，可选统筹）、**收件箱**（跨项目待审批、方案拍板、`@我` 与报错）。
- **四状态 + 独立未读**：`空闲` / `干活中` / `等你回复` / `出错了`；阅读水位线独立于状态，普通猫回复仅产生未读。
- **三栏布局**：
  - **左栏（`#f4f4f1`）**：搜索与新建/设置 + 置顶「收件箱」（推入轻抽屉、直跳原话题原位审批卡）+「主猫日常」+ 独立工作台入口（`作品` / `资源库` / `用量` / `数据` / `定时任务` / `好友`）+ 话题列表。入口图标常驻，其余可用 `⌘B`（Windows/Linux `Ctrl+B`）收起并按设备记住，待处理数移到工作台图标；左右栏开关在桌面标题栏两端，浏览器里在主卡片左右上角；没有右栏的页面不显示右栏开关。
  - **中栏（`#ffffff`）**：46px 顶栏（面包屑、参考仓管理、循环轮次与目标（RSI / 冷启）、非空闲状态胶囊、右栏开关）+ 安静对话流（工具步骤与私聊原地折叠、作品卡、原位审批卡）+ 输入区（快速 `@`、「发给」菜单里点成员、设统筹、开关 RSI 与冷启循环，底栏队列胶囊与分段发送主键）。
  - **右栏**：可折叠「文件 / 更改 / 作品」面板（主猫日常切换为「记忆 / 挂念」双页签检查器）。

## 2. 编排与运行时数据流

```text
人类消息 / 审批回执 / 外部事件 / 定时触发 / 好友消息
        │
        ▼
  internal/engine  ──► queue_entries（排队/重排/逐猫派发）
        │                 └─ 同 (topic, agent) 串行，异 Agent 并行
        │
        ▼
  internal/runtime ──► RunHandle (Events() + Steer(ctx, text))
        │                 └─ 优先共享 ACPRunner；专有双向协议按需适配
        ▼
  带外 CLI 回写 REST ──► handoff / ask / approve / ping / peer / work / topic
        │
        ▼
  internal/store (SQLite WAL) ──► SSE Broker ──► React 19 / Mobile PWA / Desktop
```

- **数据面与控制面物理隔离**：Agent 全部控制动作经本机 CLI 调本地 REST 完成，正文流不解析任何控制代码块；不支持 `Steer` 的 CLI 在人类插话时由引擎优雅取消并立刻顶替。
- **热交接**：Unix 下通过 `internal/handoff`（`SCM_RIGHTS` + 临时 Unix 桥接）无缝移交监听端口与活跃排空会话，实现自改自更新零中断。

## 3. 代码模块地图

```text
cmd/
  clowder/             # 统一服务端 + CLI 入口（handoff/peer/work/library/accounts/db/plugin/...）
  clowder-desktop/     # 桌面端外壳（Wails + 旁路热更新）
internal/
  store/               # 唯一业务 SQLite 读写层（modernc.org/sqlite 零 CGO，受 schema 白名单守卫）
  engine/              # 话题编排、确定性回退、槽位队列、审批注册表、SSE Broker、L0 提示词组装
  runtime/             # 内置 CLI 规格真源（BuiltinSpecs）与统一 Runner / ACPRunner 适配层
  server/              # net/http REST + SSE + go:embed 静态前端 + 远程中继客户端
  handoff/             # Unix SCM_RIGHTS 零中断热重启与排空桥接
  accounts/            # 全 CLI 多账号保险库、共享 API 服务商池与成员隔离目录
  library/             # 指令集 / Skills / MCP 托管与安全标记块写回
  plugins/             # 外部 CLI 插件槽（声明优先 + 语言无关 Hook + 自动发现）
  scheduler/           # 纯 Go 轻量 Cron 调度与前置条件脚本
  companion/           # 主猫日常、活记忆与主动挂念（文件真源，零新表）
  friends/             # 跨机猫猫好友 E2EE（独立内网薄口 + 中继盲转，零新表）
  relay/               # 手机 PWA 与跨机好友无状态中继服务
  browser/ websearch/  # 内置免配置浏览器（内嵌 MV3 扩展）与免 Key 联网搜索 MCP
  memory/ usage/ cliupdate/ updater/ i18n/ procutil/ ...  # 辅助域与跨端兼容基础库
web/                   # React 19 + Vite + TypeScript + 原生语义 CSS Token
```

## 4. 数据存储分层

- **业务 SQLite（受 `TestStoreSchemaTableAllowlist` 守卫）**：`agents`（含 `profile_json`）、`topics`（含 `external_key` / `schedule_id`）、`topic_projects`、`messages`（统一 `public`/`dm` 与 `user`/`agent`/`system`/`event`/`schedule`）、`approvals`、`queue_entries`、`agent_sessions`、`works`、`work_versions`、`schedules`、`ingress_sources`、`event_receipts`、`settings`。
- **数据目录旁文件真源（零新增表）**：`library/`（资源库）、`accounts.json`（`0600` 账号与服务商）、`plugins/`（外部插件）、`companion/`（主猫活记忆与挂念）、`friends.json`（`0600` 好友公钥与路由）、`<data>.works/`（不可变作品快照）、`<data>.commons/workspace.db`（成员共享空白 SQLite）。

## 5. 架构决策真源

- 开发红线与底座决策（ADR 001–007）：[AGENTS.md](AGENTS.md)
- 子系统架构决策（ADR 008–020）：[docs/ADR.md](docs/ADR.md)
- 发版与中继部署：[docs/RELEASE.md](docs/RELEASE.md)
- 重大逃逸事故档案：[docs/postmortem/README.md](docs/postmortem/README.md)
- 界面规范：[docs/UI.md](docs/UI.md)
- UI 返修案例库：[docs/ui-review-cases.md](docs/ui-review-cases.md)
