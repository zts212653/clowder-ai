# 验证回执

- 基线：原Mcode ACP service无手动压缩，前端仅凭sessionId启用按钮。8项前端新增回归先红后绿。
- 后端RED：同时点击两个请求均200并启动两次provider command；修复为第二个409、仅一次native命令。原生实测揭示token不一定下降，对应新回归先红后绿；以native完成回执判定。
- 后端：88项ACP客户端、factory、pool退休、native route/control定向测试通过；fork compatibility API171 + MCP6通过。
- 前端：120项组件测试通过，包含classic/v2、跨thread能力不可借用、成功后刷新原session、not_needed、失败和旧卡片期望ID。
- 完整API build、更新后API TypeScript、web tsc和targeted Biome error-level通过。
- 实物：四模型原生压缩与相同session口令续聊均通过。M4、M3.1-Flash、DeepSeek-Flash经真实API handler→ACP service→MiniMax CLI，epoch=2/cursor preserved、日记计数=1；最终M3再验该链路与contextHealth用量刷新。
- 浏览器：真实React组件+受控HTTP API fixture五态全通过，0页面JS错误；不把mock浏览器当作原生验收。PNG及result.json在assets/screenshots/mcode-native-compact。Hub preview回执queued/thread_inactive，不声称已展示。
- 开发工位从c5c1e7e19a继续，未改日用配置、未重启日用、未对日用会话压缩。合入后仍须Alpha隔离验收及另行授权激活。

实测环境：宿主mcode绝对路径的shebang可选到Node26，SQLite ABI不符；验收直接用Node24 ABI137启动同一官方cli.js，没有重装或改CLI。隔离native auth副本按官方文件存储的authHome哈希重新索引，仅测试目录内；原用户配置只读，源凭证generation/expiry与测试副本一致，未触发源凭证轮换。

原生usage_update有时晚于/compact应答；现在用同session的只读/context补读，native成功边界先提交，后续metadata失败不丢epoch/日记。绝对120秒deadline覆盖全部步骤。


## PR #93 第一轮复审修复

Finding source: message:0001797593996564-000131-907d2691，reviewed HEAD 83ccb4fd73298367904cdf991ba5b0ebbaca279c。两项意见均成立，修复保持原四成员范围。

- P1 根因：session owner/leaseCount 只能在进程就绪并登记 affinity 后排他。现在严格池在 acquire 第一个 await 前预约 poolKey + sessionId，普通 invoke 和控制共用该占用；rememberSession 将首次新建或恢复的别名纳入同一租约，release/初始化失败释放。不同 session 的 multiplexing 不互锁。
- P1 超时：HTTP deadline 与底层 RPC drain 分开。晚到 load 未结束前租约继续保留，不能重入；到达后不发过期 /compact，drain 后可以重试与续聊。控制器 onSettled 只负责真实操作的租约生命周期。
- P2 根因：元数据补读被当成动作结果。明确原生完成回执后，/context 缺失、失败或超时返回成功并标注 contextUsageStatus=unavailable；callback 与返回结果沿同 eventId 去重。classic/v2 都刷新原记录并显示“上下文已压缩，可以继续原会话 · 用量暂未更新”，不伪造用量。
- RED：旧版冷池 initialize 与首次 load 的交错复现双写；load 超时后第二请求继续进入。真实 Fastify→控制器→内存 store 的 metadata 缺失回 502；classic/v2 两项提示断言失败。日志：/tmp/mcode-r2-{red,api-red,ui-red}.log。
- GREEN：Node 24.22.3，96 项后端定向（含 16 项真实 pool/service 冷/热、两个方向、single/multiplex、超时重入、初始化失败、不同会话并行），103 项侧栏测试，fork API171 + MCP6；API 与 web tsc、Biome error-level、diff check 通过。日志：/tmp/mcode-r2-{expanded,web,compat,tsc,web-tsc,biome}.log。
- Chromium 六态通过，0 pageErrors。新增 usage_unavailable 走生产 React→HTTP→真实 Fastify handler→压缩控制器→内存 store，ACP 回复是明确标注的受控故障夹具；DOM 断言原记录计数=1。复用首轮四模型真实 native 同 session 续聊证据，本轮未重复模型调用。截图 usage_unavailable.png 与 result.json 在 assets/screenshots/mcode-native-compact。
- 托管测试预览 5418 曾 running/origin=launchd，HTTP200。Hub preview 回执 unconfirmed/no_matching_client，未声称展示成功。结束后 launcher 回 registration_retired（exit3）、registered=false、commandGroup=absent；没有完整资源结算回执，不将其写成 full-stop。


## PR #93 第二轮复审修复（最终行为）

Finding source: message:0001797595622035-000159-37362856，reviewed HEAD 5af46c2e2952813f70fe1edb63b93dcce38919d3。

上一轮只用 cancelSession 空实现验证可选读超时的成功回执，遗漏了真实客户端取消后的会话封存。根因属于可选元数据读取改变核心会话生命周期；审计本PR所有控制命令后，只有 mcode-native-compaction 的 /context 补读属于该型，现整条移除，包括 Budget 解析、metadata catch、超时成功分支及泛化 command 参数。实际 AcpClient 与 AcpProcessPool 的取消和封存逻辑未改。

- 最终路径：session/load → /compact → 已证明的完成事件。用量只取 compact 自身 usage_update；缺失时立即 observed + contextUsageStatus=unavailable，不启动第二次 prompt。侧栏与 journal API 契约沿用已验证的上一轮结果。
- RED：新增生产 Fastify→AcpAgentService→AcpProcessPool→真实 AcpClient 的 ACP 线级测试。只有 child 的协议回复受控，对 /context 回包延迟。旧版两个模式均回200且计数1，下一条普通invoke却因原ID封存失败。日志 /tmp/mcode-r3-red.log：6项中4过2失败，失败就是该续聊断言。
- GREEN：同一夹具在新实现中不再触发可选读，4个“single/multiplex × 有/缺用量”场景均在原ID产生 session_init 和下一条 ACP prompt，无新建会话、无cancel。另2个真实compact超时正例仍取消并封存，证明保护没有被关闭。
- Node24.22.3：133项后端定向、103项侧栏、fork API171 + MCP6全过；API TypeScript通过。日志 /tmp/mcode-r3-{green,web,compat,tsc-final}.log。新增回归位于 packages/api/test/acp/mcode-compaction-continuation.test.js。
- 本轮UI/API成功响应未变，复用上一轮六态Chromium及首轮四模型真实CLI同会话续聊证据；未重复浏览器/模型调用。live-acceptance.mjs 已按最终契约接受有真实用量或明确unavailable，不能把旧/context统计作为必需条件。
- 没有重启日用、修改配置或关闭会话安全机制；仍待新HEAD独立复审及合入后Alpha隔离验收。

## Feature 关联门禁更正

代码 `a4234c9fbf7238e67906bed9e9239e54893253ce` 已由砚砚62独立 APPROVE（message:0001797596447559-000174-623832ff），无遗留 P1/P2；独立重跑139项后端与113项前端通过。

此前 PR 正文和交接中的“feature truth通过”有误：`/tmp/mcode-r3-feature.log` 实为 `user-journey-undiscoverable`，检查退出1。作者把多命令 shell 最后一条 diff check 的退出0当成整批验证成功，漏核单独的门禁结果。该历史日志保持原样，不改写为成功。

本次只在 F296 原文补充该 compact-native 成员适配的用户旅程与证据关联，并在计划中标明归属；F296 状态、owner、已关闭 AC 及代码目录保持不变。最终 source-tree 检查单独运行、单独核对工具退出码，结果记录到本次 PR 与 `/tmp/mcode-r4-feature.log`；复用已批准代码的行为测试，不因文档提交重跑无关测试。


## 日用验收续做：官方 Node 启动入口缺口

来源：message:0001797602959237-000014-dc1b5338；仍由原Task负责。日用boot31/API与Web已就绪，revision为9f9cd5dc6f35c6c5434f2ff0fa01c6c9c2a38b79，但本线程GET native-compaction-capabilities返回空catIds。只读/api/cats确认四个成员ID为mcode-m3、mcode-m4、mcode-m31-flash、mcode-ds-flash，均以 `/opt/homebrew/opt/node@24/bin/node /opt/homebrew/lib/node_modules/@minimax-ai/code/cli.js acp` 启动；安装包为@minimax-ai/code 0.8.8。

根因：factory两处只按command basename=mcode开启nativeCompaction及rejectActiveSessionLease，遗漏了为SQLite ABI固定Node版本的实际入口。首轮真实CLI验收在service层显式配置控制能力，未覆盖日用factory的Node入口。新注册回归在旧版明确得到undefined而非function（/tmp/mcode-node-factory-red.log）。

修复仅统一两处启动识别：保留mcode直接入口，并识别Node + 精确@minimax-ai/code/cli.js包路径 + acp子命令。普通Node脚本、其他包、mcode-tools、其他子命令与Node --eval均不启用。运行配置、现有会话与取消封存规则不修改；继续在原工位fix/F296-mcode-node-launch完成此项原范围修复后再释放。


该补丁的102项factory/控制器/路由/真实客户端/池定向回归通过，fork API171+MCP6通过。先重建合入后的shared产物，再单独核验API TypeScript exit0，避免沿用切基线前的声明文件；日志 /tmp/mcode-node-{green-final,compat,api-tsc-final,biome}.log。

只读日用catalog的真实command/startupArgs被带入候选factory与生产能力HTTP handler，全部使用临时项目和内存registry。相同四成员从已部署版本的空catIds变为候选的四个catIds，会话排他配置全部true；实际native process数为0，未发送任何原生会话命令。安全摘要见node-launch-proof.json。新代码尚待独立review、合入、Alpha及授权激活，不能把候选结果写成日用已生效。
