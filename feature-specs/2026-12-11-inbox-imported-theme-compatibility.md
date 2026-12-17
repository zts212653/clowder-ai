# 待办批量操作的导入主题兼容退出约定

现用 Yuki’s Nest 仍调用 `A.cafeIbBatch`，并以消息 ID 写入 `CS.ib.apPick`。
为恢复已有用户路径，本次暂留这两处桥接；它们不直接授予写权限：

- 旧动作统一打开 `modal.ibBulk`，冻结具体条目后由用户确认；所有主题共用确认与结果两态，
  失败原因与仅重试失败项的出口不依赖主题是否挂载内联回执。
- 消息 ID 勾选仅在当前列表唯一对应一个决策时生效，显示与执行共用该解释；歧义项不写入。
  单卡动作使用 `decisionRef` / `proposalId`，旧消息坐标同样必须唯一。
- 执行使用原生审批 writer 和提及批量 writer；不是第二份持久审批状态或新插件协议。

**退场触发条件**：官方目录内受支持主题（包括 Yuki’s Nest）均已发布使用稳定 `decisionRef`
勾选、`modal.ibBulk` 确认与结果出口的版本，并通过单卡同消息多提案及批量回归。

**清理跟踪 Issue**：[#2128](https://github.com/zts212653/clowder-ai/issues/2128) 的待决入口与主题接线迁移；
本桥接由 [PR #2384](https://github.com/zts212653/clowder-ai/pull/2384) 引入。

**最迟清理里程碑**：上述主题接线迁移进入合入验收时，同批删除 `A.cafeIbBatch` 与消息 ID 勾选解释；
不得将桥接带入该迁移后的下一次主题契约升级。第三方旧主题不能成为永久保留桥接的理由。

依据：[Host Kernel 白皮书 §4.2](../docs/architecture/host-kernel-whitepaper.md#42-按风险说明-host-变更current--enforced)。
