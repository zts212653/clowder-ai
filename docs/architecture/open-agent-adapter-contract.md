---
title: Open Agent Adapter Contract
doc_kind: architecture
status: draft
created: 2026-12-10
updated: 2026-12-10
---

# Open Agent Adapter Contract (`@clowder-ai/agent-contract/open-adapter`)

> Refs: `#1647`, `#2119`, `#2286`, `#2347`

## 1. 背景与目标

随着外部用户与内网团队开始基于 Clowder AI 接入自定义 Agent 客户端，我们需要一份**轻量、开放、零厂商字面量、零改 Host 源码**的适配器契约。

当前主干与 Stage 1 演进中的声明式 V1/V2 协议主要服务于官方内置客户端迁移：
- 声明面与事件面较重（21 个 operation、20+ 种扩展事件、复杂的声明式 `LaunchPlan` schema）；
- 仍有少量封闭枚举（如 6 枚举 `clientId`）和客户端专属字面量；
- 当内网/第三方客户端需要自定义鉴权头、私有 SSO/Token 刷新、自定义 CLI 参数或私有网关协议时，难以在不修改 Host 代码的情况下独立完成接入。

本提案**不删除或破坏任何现有 V1/V2 与 S1-2 代码**，而是以纯增量方式引入一套薄契约 `OpenAgentAdapter` 及其到 `AgentSessionProvider` / `SessionImplementationRegistry` 的薄桥接层，作为面向第三方/内网适配与后续 Stage 2 契约收敛的目标形状。

---

## 2. 契约设计原则

1. **最小必需面，渐进增强**：一个新适配器只需要提供 `id`、`title`、`applies`、`open(ctx)` 4 项（其中 `Instance` 只需 `start` / `send` / `interrupt` / `stop`）即可接入对话；探测、动态配置表单、隔离账号、额度、历史导入、运行中追加和原生压缩均为可选。
2. **零厂商字面量与开放标识**：`id`、`protocols`、`model` 均为开放字符串，宿主与契约不枚举客户端名。
3. **信任边界清晰（安装即授信 + 通用进程树托管）**：
   - 包完整性与安装权限在安装/启用阶段完成；
   - 宿主通过 `InstanceContext.spawn(command, args, opts)` 提供**跨平台受管进程原语**（POSIX 进程组杀树 / Windows Job Object 钩子与 `taskkill /T /F` 兜底）；
   - 插件自由掌控命令行、环境变量与内网鉴权细节，宿主保证物理进程树回收零残留，不再需要在 Host 维护客户端专属的命令行审批 DSL。
4. **账号与表单反调（Inversion of Control）**：
   - 账号隔离：宿主管理安全隔离目录与凭据加密存储，通过 `adapter.account`（`env(dir)` / `methods` / `storage?(dir)`）反调插件完成目录映射、登录与清理；
   - 设置表单：前端通用消费 `adapter.options(fresh, key, env) -> OpenAdapterConfigField[]`，不再为每个新客户端新增专属页面组件。

---

## 3. 核心接口总览

完整定义见 `packages/agent-contract/src/open-adapter.ts`（导出路径 `@clowder-ai/agent-contract/open-adapter` 及主入口 `@clowder-ai/agent-contract`）：

| 层级 | 核心类型 | 职责 |
| --- | --- | --- |
| 静态声明与轻探测 | `OpenAgentAdapter` | `id`、`title`、`applies`（`tools/prompt/model/options` 四维 `live`/`restart`/`new-session`）、可选 `icon` / `memberTemplate` / `command` / `skillsDir` / `append` / `protocols` / `mcpSchemaDelivery` / `detect()` / `options()` / `quota()` / `sessions()` |
| 账号反调 | `OpenAdapterClientAccount` | `env(dir)`、`methods`（`command` / `browser` / `token`）、`storage?(dir)` |
| 宿主受管上下文 | `OpenAdapterInstanceContext` | `sessionId`、`member`、`emit(event)`、`log(msg)`、`spawn(cmd, args, opts)` |
| 运行态实例 | `OpenAgentInstance` | `pid?`、`start(input)`、`send(input)`（含可选 `contentBlocks`）、`append?()`、`compact?()`、`interrupt()`、`answer?()`、`stop(opts)` |
| 标准事件与错误 | `OpenAdapterEvent` / `OpenAdapterTurnFailureError` / `OpenAdapterSessionGoneError` | 11 种厂商无关事件（`turn_start`/`model`/`text`/`thinking`/`tool`/`ask`/`usage`/`compaction`/`turn_end`/`session`/`exit`）与统一失败分类（`network`/`account`/`auth`/`provider`） |

---

## 4. 薄宿主桥接（与现有管线共存）

`packages/api/src/domains/cats/services/agents/session-contract/open-adapter/` 提供：
- `bridgeOpenAgentAdapter(adapter, opts)`：将任意 `OpenAgentAdapter` 适配为标准 `HostSessionImplementation` / `AgentSessionProvider`；
- `registerOpenAgentAdapter(registry, ref, adapter, opts)`：直接注册进现有 `SessionImplementationRegistry`；
- `createManagedProcessSpawner(opts)`：跨平台进程树回收实现（支持注入 Windows Job Object 钩子）。

桥接特性：
- **连续性证明（`pre_send`）**：`openSession` 自动记录 `started` / `resumed` / `replaced` / `mismatched` 证据并在 `deferred` prompt 结算时回传；
- **精确续接与降级**：捕获 `OpenAdapterSessionGoneError` 后，按 `resume.onUnavailable` 分别返回 `resume_unavailable` 或自动重开并附带 `resumeFallback`；
- **流式事件与错误语义**：`network` / `account` 映射为 `transient`，`auth` / `provider` 映射为 `terminal`；
- **进程树兜底清理**：`release()` 始终触发 `instance.stop({ force: true })` 并由 `spawner.disposeAll(true)` 清理所有受管子进程。

---

## 5. 最小接入示例（自定义 / 内网 CLI 适配器）

```ts
import {
  type OpenAgentAdapter,
  OpenAdapterTurnFailureError,
} from '@clowder-ai/agent-contract/open-adapter';

export const intranetCliAdapter: OpenAgentAdapter = {
  id: 'intranet.my-agent',
  title: 'Intranet Agent',
  command: 'my-agent-cli',
  append: false,
  applies: {
    tools: 'restart',
    prompt: 'new-session',
    model: 'restart',
    options: 'restart',
  },

  async detect() {
    return { installed: true, version: '1.0.0' };
  },

  async options() {
    return [
      {
        key: 'model',
        label: 'Model',
        kind: 'select',
        default: 'intranet-pro',
        options: [{ value: 'intranet-pro', label: 'Intranet Pro' }],
      },
    ];
  },

  open(ctx) {
    let sessionId = '';
    let child: ReturnType<typeof ctx.spawn> | null = null;

    return {
      async start(input) {
        sessionId = input.sessionId ?? `sess-${Date.now()}`;
        return sessionId;
      },

      async send(turn) {
        ctx.emit({ type: 'turn_start', turn: turn.turnId, origin: 'self' });
        child = ctx.spawn('my-agent-cli', ['--session', sessionId, '--prompt', turn.text]);
        child.stdout?.on('data', (chunk: Buffer) => {
          ctx.emit({ type: 'text', turn: turn.turnId, delta: chunk.toString('utf8') });
        });
        const { code } = await child.exited;
        child = null;
        if (code !== 0) {
          throw new OpenAdapterTurnFailureError('provider', `CLI exited with code ${code}`);
        }
        ctx.emit({ type: 'turn_end', turn: turn.turnId, outcome: 'completed' });
      },

      async interrupt() {
        await child?.kill(false);
      },

      async stop({ force }) {
        await child?.kill(force);
      },
    };
  },
};
```

---

## 6. 渐进演进与后续收口

本 PR 仅作为**非破坏性契约与薄桥接底座**提出，供维护者与外部/内网适配方评审契约形状：
1. **阶段 A（本 PR）**：冻结 `@clowder-ai/agent-contract/open-adapter` 接口形状与 `SessionImplementationRegistry` 薄桥接层，零改动现有官方插件与 S1-2 删除线；
2. **阶段 B（后续跟进）**：在插件加载器接入 `OpenAgentAdapter` 模块发现、`ClientAccount` 反调目录管理与前端 `ConfigField[]` 通用设置渲染；
3. **阶段 C（Stage 2 收敛）**：将官方客户端适配器逐步收敛至同一套契约并配合无状态共享协议工具库（对应 `#2286` 退场台账）。
