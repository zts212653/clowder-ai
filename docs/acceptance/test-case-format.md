---
feature_ids: []
topics: [acceptance, schema, test-case-format, release-verification]
doc_kind: reference
created: 2026-12-02
---

# 用例格式参考（schemaVersion 1）

机器可读真相源：[cases.json](cases.json)。本文件是字段与语义的参考说明；`scripts/acceptance/validate-suite.mjs` 是最终裁判。

## 顶层结构

```json
{
  "schemaVersion": 1,
  "updatedAt": "YYYY-MM-DD",
  "cases": []
}
```

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `schemaVersion` | number | 当前固定 `1`。必填字段、枚举或语义发生破坏性变化时必须升版本，并同步 validator 与插件解析。 |
| `updatedAt` | string | 最后一次编辑日期（`YYYY-MM-DD`，UTC+8）。 |
| `cases` | array | 非空用例数组。 |

## 用例字段

| 字段 | 类型 | 必填 | 语义 |
| --- | --- | --- | --- |
| `id` | string | 是 | kebab-case，全目录唯一。**发布后不重命名**：运行证据与历史报告按 id 关联。 |
| `title` | string | 是 | 中文短标题，动作 + 对象；不要写等级前缀。 |
| `level` | `"L0"`/`"L1"`/`"L2"`/`"L3"` | 是 | 见下方等级策略。 |
| `platforms` | string[] | 是 | `windows`/`macos`/`web` 的非空子集，不重复。`web` = 浏览器运行的 Web 端；`windows`/`macos` 表示在对应桌面系统上执行。 |
| `surface` | string | 是 | `installer`（安装包/安装向导） / `desktop`（Electron 桌面壳） / `web`（浏览器）之一。 |
| `feature` | string \| null | 是 | 主功能 F 号，必须匹配 `^F\d{3}$`；跨功能或无法归属时填 `null`。 |
| `preconditions` | string[] | 是 | 执行前必须满足、且可验证的环境与数据条件；可为空数组。 |
| `steps` | string[] | 是 | 非空。电脑-use 执行者可照做的具体动作，一条只做一件事。 |
| `expected` | string[] | 是 | 非空。与 steps 对应的可观察结果，必须是能截图/看日志核对的事实。 |
| `evidence` | string[] | 是 | 非空，枚举值不重复。默认截图，失败时补日志。 |
| `tags` | string[] | 是 | 检索与覆盖查询用，小写 kebab-case；可为空数组。 |
| `background` | string | 否 | 这条用例为什么存在：它保护的用户旅程、事故或 issue 经验。插件用例页会显示这段背景。 |
| `origin` | `baseline`/`issue`/`feature`/`regression` | 否 | 用例来源：`baseline` = 基础使用，`issue` = issue 复盘沉淀，`feature` = 功能旅程，`regression` = 回归。省略时插件按 knownIssue、L0 与标签推断。 |
| `issues` | string[] | 否 | 关联的 issue / PR 引用（例如 `#667`、`#799`、`F320`）；knownIssue 的 issue 会自动并入。 |
| `relatedCases` | string[] | 否 | 其他相关用例 id；用于插件用例页展示关联。 |
| `knownIssue` | object \| null | 是 | 预期失败登记；见下方 knownIssue 语义。 |
| `enabled` | boolean | 是 | `false` 表示暂不纳入 smoke/full；必须在 PR 说明原因与恢复条件，不能长期用来隐藏失败用例。 |

## 等级策略

| 等级 | 纳入条件 | 典型用例 | 失败处理 |
| --- | --- | --- | --- |
| **L0** | 安装、启动、桌面壳生命周期、核心对话闭环 | 全新安装、同目录升级、冷启动、首启引导、桌面/Web 收发消息、刷新恢复、托盘退出重启 | 阻断发布；当天有人处理 |
| **L1** | 用户日常核心功能的 happy path | Workspace 打开文件、插件安装启用、成员配置、任务板、记忆搜索、队列停止、导出、更新检查、设置持久化 | 记录缺陷并按严重度排期 |
| **L2** | 次要旅程与组合场景 | 多账号切换、离线状态、定时真实触发、长文本展开、会话搜索、打包转发、macOS 更新引导、ACP 载体启动 | 按常规缺陷处理 |
| **L3** | 边界、异常路径与已知风险 | 中文/空格路径、中断安装、更新下载中断、离线首启、强杀进程恢复、架构不匹配、端口冲突 | 记录并跟踪；允许 knownIssue 预期失败 |

`smoke` 套件的唯一来源是 **L0**；L1-L3 仅在 `full` 运行。

## smoke 资格规则（固定）

- **smoke = 所有 `enabled` 且 level 为 `L0` 的用例**，按 `cases` 数组顺序执行；只选 `platforms` 包含本次运行平台的用例（网页目标 = `web`，安装包目标 = `windows`/`macos`）。
- **full = 所有 `enabled` 用例**（L0-L3），同样按运行平台过滤。
- 任何 L1-L3 用例不得被 smoke 选中（选择逻辑由插件 `cases.ts` 的 `selectCases` 实现；validator 只校验目录本身、L0 计数与 smoke/full 计数规则）。
- catalog 至少需要 **8 条 L0**（validator 强制）；smoke 的运行顺序以数组顺序为准，L0 用例建议按"安装 → 启动 → 核心闭环"排列。
- 新增 L0 用例应优先补当前没有 L0 的 platform 或 surface，或在 PR 中说明该缺口为何不阻断发布。
- catalog 中出现的 feature 或 surface 没有 L0 覆盖时，validator 只给 warning；warning 在每周巡检中处理，不阻断校验。

## 枚举

| 字段 | 允许值 |
| --- | --- |
| `platforms` | `windows`、`macos`、`web` |
| `surface` | `installer`、`desktop`、`web` |
| `evidence` | `screenshot`、`screen-recording`、`console-log`、`app-log`、`file` |

- `file`：安装包、日志文件、导出 PNG、Markdown 等可保存到证据目录的文件。
- `console-log`：浏览器 DevTools Console 输出。
- `app-log`：桌面/API/服务日志（如 `desktop.log`、安装器日志）。
- `screen-recording`：需要证明时序的操作（冷启动、流式回复、中断恢复）。

## knownIssue 预期失败语义

```json
"knownIssue": {
  "issue": "#1105 / F273",
  "reason": "macOS stable-to-stable 现场替换尚未闭环；未签名 DMG 需按文档右键打开",
  "expectedUntil": "2026-12-31"
}
```

- 含义：**已知会失败、已登记 issue、有明确到期日**（`expectedUntil` 必填）。执行时失败 verdict 为 expected-failure，不出现在 L0 阻断清单，但必须出现在报告的"预期失败"清单。
- 预期失败不等于免检：每次运行仍要执行并保留证据；不得因为它"反正会失败"而跳过。
- **当 knownIssue 用例开始通过时，这是维护信号**：删除 `knownIssue` 标记、按普通用例管理，并在 PR 中写明修复来源（PR/issue）。
- `expectedUntil` 到期仍未修复：维护巡检必须重新评估并写明原因，不能原地续期。
- L0 用例登记 knownIssue 需要 release owner 明确同意，并在报告中单独列出。
- `issue` 支持 issue 编号、PR 编号或 `#编号 / F号` 形式；必须能让读者定位来源。

## 写法约束

- **steps 必须可执行**：给按钮、菜单、路径、可见文案、URL；不要写"验证功能正常"这类内部判断。
- **expected 必须可观察**：写"主界面出现会话列表且无错误弹窗"，不写"状态机进入 ready"。
- 一条 step 只做一个动作；一个 expected 只描述一个可核对结果。
- 位置用相对路径或环境变量表达：`%TEMP%`、`~/Library/Application Support/Clowder AI`、`localhost:3003`。
- 不写测试脚本断言或代码符号；用例面对真实产品表面。
- 一条用例只验证一个用户旅程；不要把多平台安装或安装+升级混进同一条。
- 涉及破坏性操作（杀进程、断网、覆盖安装）时，preconditions 必须写明可还原/隔离的测试环境。

## 示例

正常 L0 用例：

```json
{
  "id": "web-app-open-health",
  "title": "Web 端启动后主界面与连接状态可用",
  "level": "L0",
  "platforms": ["web"],
  "surface": "web",
  "feature": "F115",
  "preconditions": ["从源码或构建产物启动 Web 服务，记录启动耗时"],
  "steps": ["打开 http://localhost:3003", "打开 Console 检查未处理异常", "查看连接状态并打开一个已有会话"],
  "expected": ["首屏正常渲染且无空白", "Console 无未处理异常", "会话可打开且连接状态正常"],
  "evidence": ["screenshot", "console-log"],
  "tags": ["web", "smoke", "startup"],
  "background": "Web 端是预览与日常验收的主要入口；首屏、连接状态与关键请求必须可用。",
  "origin": "baseline",
  "issues": ["#667"],
  "knownIssue": null,
  "enabled": true
}
```

带 knownIssue 的 L2 用例：

```json
{
  "id": "macos-dmg-update-guidance",
  "title": "macOS 应用内更新下载并引导 DMG 替换",
  "level": "L2",
  "platforms": ["macos"],
  "surface": "desktop",
  "feature": "F273",
  "preconditions": ["已安装上一个 stable 版本并写入 userData sentinel"],
  "steps": ["检查更新并下载", "记录 digest 校验结果", "按引导替换 DMG 后重启"],
  "expected": ["下载有真实进度与校验", "替换后版本更新且 sentinel 保留"],
  "evidence": ["screen-recording", "app-log", "file"],
  "tags": ["update", "macos", "dmg"],
  "knownIssue": {
    "issue": "#1105 / F273",
    "reason": "macOS stable-to-stable 现场替换尚未闭环",
    "expectedUntil": "2026-12-31"
  },
  "enabled": true
}
```

## 校验

```bash
node scripts/acceptance/validate-suite.mjs docs/acceptance/cases.json
node scripts/acceptance/validate-suite.mjs docs/acceptance/cases.json --json
node --test scripts/acceptance/validate-suite.test.mjs
```

validator 的检查项：

- `schemaVersion === 1`；
- `cases` 非空；
- `id` 为 kebab-case 且唯一；
- `level` 枚举，且每个等级至少 1 条，L0 至少 8 条；
- `steps`/`expected` 为字符串数组且非空，元素非空；
- `platforms`/`surface`/`evidence` 枚举合法、非空、不重复；
- `feature` 为 `null` 或 `^F\d{3}$`；
- `knownIssue` 为 `null` 或包含非空 `issue`/`reason` 与合法 `expectedUntil`；
- `enabled` 为布尔值。

warning（不影响退出码）：

- catalog 中出现、但没有 L0 用例的 feature；
- 没有 L0 用例的 surface。

## 版本记录

- **schemaVersion 1（2026-12-02）**：初版，覆盖 level/platform/surface/evidence/knownIssue 全字段。
- 新增可选字段不升版本；必填字段、枚举值、knownIssue 语义变化必须升版本并同步维护者与插件实现。
