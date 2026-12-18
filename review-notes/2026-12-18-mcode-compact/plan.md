# 米可原生压缩

Source: message:0001797567724872-000564-770b8e42；续做 message:0001797589724277-000028-e8cc3755、message:0001797590346506-000062-4e19685d。
Task: 0001797567798325-000571-a8d2ff0d。范围：米可3/4/31、墨墨现有侧栏按钮调用 MiniMax Code 原生压缩，原session继续，不自动重启日用。
Feature association: [F296 既有 compact-native 入口](../../docs/features/F296-continuity-aware-context-injection.md#minimax-code-手动原生压缩适配pr-93)；保持 F296 原有状态与已关闭 AC，不新立 Feature 或宣称适配已部署。

Architecture cell: cats/agents ACP native controls + session sidebar.
Map delta: 原生会话与压缩仍由 MiniMax Code 拥有，epoch/cursor由既有ContextEpochOwner拥有；新增手动控制consumer，不迁移owner。
Why: ACP 已有 /compact，Hub缺少调用、no-op区分与部署能力投影。
Canonical source: AcpAgentService#requestNativeCompaction；native-session-control-routes#compactionEnabled。
Consumer evidence: rg -n 'requestNativeCompaction|native-compaction-capabilities' packages/api/src packages/web/src。
Claim guard: native command reduction/no-op/timeout tests + route owner/busy/stale-session/cursor tests + sidebar真实组件能力/结果 tests。

命令使用已有pool租约，加载精确原session，仅提交/compact，不创建替代会话。MiniMax Code 0.8.8 原生命令完成回执和结构化计数证明动作已完成（token可因指令重建增加，不作下降启发式），无需压缩不推进epoch；失败不回报成功。控制请求保持pool所有权，绝对deadline为120秒，超时取消精确session。并发点击仅接纳一次，同session普通prompt与压缩在acquire首个await前共用池占用；超时后占用保留到晚到load/RPC结束，之后才能重入；冷加载/native busy错误继续保留历史，不隐式new。

能力由当前deployment+注册service只读计算，原接口的Alpha支持保留；日用仅开放明确声明native compression control的ACP服务。侧栏通过owned-thread能力GET读取；未知时不能启用。POST携期望sessionId，避免旧卡片压到替代session。

代价：一次能力GET和用户主动点击时一次原生控制turn；无新增常驻进程/依赖/数据存储。复用现有UI，反馈完成/无需/失败。验收用独立MINIMAX_DATA_DIR和隔离Hub数据；不使用日用会话测试。

Native usage_update 实测可能晚于 /compact response。最终契约只采用本次 /compact 事件流中已收到的有效用量；缺失时返回成功并标注 contextUsageStatus=unavailable，侧栏刷新压缩记录并提示用量暂未更新。禁止为可选元数据再发 /context 或其他 prompt，因为 prompt 超时的取消会使真实 AcpClient 标记会话不安全、池封存原 ID。原 /compact/load 超时仍保留取消保护与底层 drain 后才释放的租约；不以放松封存规则换取续聊。共享 SessionChainStore 只持久化真实压缩事件和实际收到的用量，无需压缩不增计数。

Convention gap: 内置graph覆盖fastapi-route，未覆盖此Fastify route；本次用上述可重跑rg和服务/路由/React测试核受影响consumer，不把0条图边解释为无影响。
