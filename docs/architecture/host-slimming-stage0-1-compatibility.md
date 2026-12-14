# Host Stage 0–1 过渡兼容规格

本规格记录 Host 瘦身第一批保留的七项兼容。每项以退场条件和最迟里程碑约束保留期限，由追踪 Issue 核对迁移或退役验收。

| 兼容项 | 退场触发条件 | 追踪 Issue | 最迟清理里程碑 |
| --- | --- | --- | --- |
| Development Return 历史评审回执 | 在途 reviewed return 全部进入终态，或迁入现行权威回执并验证升级后仍可正常投递，再移除旧 Redis 键的只读桥。历史数据原地保留。 | [#2286](https://github.com/zts212653/clowder-ai/issues/2286)（S1-5） | Host Stage 2 首个插件迁移 PR 合入前 |
| 成员运行时的旧 Host 回退 | 最低受支持 Host 均注册 V2 聚合发现入口，并通过旧版升级及成员设置并行加载回归后，移除聚合入口返回 404 时的原生发现回退。 | [#2286](https://github.com/zts212653/clowder-ai/issues/2286) | Host Stage 2 首个插件迁移 PR 合入前 |
| `connectorHubState` 只读 Hub 保护 | 受支持的旧 Hub 行和回滚数据改用 `systemKind=connector_hub`，通过升级及回滚夹具验证导航与删除保护后，移除旧字段读取。 | [#2064](https://github.com/zts212653/clowder-ai/issues/2064)（关联 [#2192](https://github.com/zts212653/clowder-ai/issues/2192)） | Host Stage 2 存储迁移验收 |
| `eval_domain` 旧线程分类 | 为旧评估线程提供等价的系统分类、隐私保护与 F153 标签，完成或退役 F139 owner 回填，通过旧线程升级回归后移除旧分类读取。 | [#2286](https://github.com/zts212653/clowder-ai/issues/2286)（S1-5） | Host Stage 2 存储迁移验收 |
| `f311-media` 旧工作台布局过滤 | 通用 owner 恢复规则在所有恢复入口拒绝已退役 owner，并用旧 F311 描述符验证误恢复仍被拒绝后，移除具名过滤。 | [#2286](https://github.com/zts212653/clowder-ai/issues/2286)（S1-5） | Host Stage 2 Shell / 工作台验收 |
| `companion` → `official.companion` 旧别名 | 受支持的插件声明、导航、深链与回滚客户端统一使用 canonical ID，普通插件入口通过桌宠恢复验收后移除别名。 | [#2064](https://github.com/zts212653/clowder-ai/issues/2064) | Host Stage 2 Concierge 插件迁移验收 |
| 旧 F266 审批发件箱记录 | 历史审批回执迁入长期存档并核对后，结束对旧版发件箱记录的迁移兼容。通用恢复仍只处理已注册的生产者。 | [#2286](https://github.com/zts212653/clowder-ai/issues/2286)（S1-5） | Host Stage 2 存储迁移验收 |

[Host 瘦身 PR #2314](https://github.com/zts212653/clowder-ai/pull/2314) · [Host 内核规格白皮书 §4.2](https://github.com/zts212653/clowder-ai/issues/2286#issuecomment-7469953799)
