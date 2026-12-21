# 原卡陈旧提醒兼容桥接（#2367，临时）

`packages/web/src/components/shell/mailbox/approval-match.ts` 的 `STALE_REMINDER_PRODUCERS`
仅为当前仍用 `expiresAt` 表示陈旧提醒的 F128/F193/F221/F225/F231/F260/F321 保留只读兼容：
canonical `resolution` 仍为 `open` 时，跨过提醒阈值不剥夺原卡操作资格。
其他生产者的硬过期、真实终态、owner/原卡/内容/版本核验均不放宽；名单不得扩成新生产者接入机制。

- **退场触发条件**：共享审批投影显式区分陈旧提醒与硬过期（如 `staleAt` / `expiresAt` 或生产者声明式语义），
  且上述七个生产者及原卡消费者均已迁移、跨阈值回归通过。
- **清理追踪 Issue**：[#2130](https://github.com/zts212653/clowder-ai/issues/2130)，其中陈旧阈值根因及全局修复方向承接该退出工作。
- **最迟清理里程碑**：#2130 的陈旧提醒/硬过期契约根治进入合入验收时，同一 PR 必须删除该名单，
  并验证 open 陈旧项仍可决定、真实硬过期仍拒写；不得将名单带入该契约升级后的下一版本。

本止血 PR 不修改 API/shared 或宣称契约根治已经完成。
依据：[F246 现行提醒语义](../docs/features/F246-approval-hub.md)、
[Host Kernel 白皮书 §4.2](../docs/architecture/host-kernel-whitepaper.md#42-按风险说明-host-变更current--enforced)。
