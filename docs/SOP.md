---
feature_ids: [F042, F083, F303]
topics: [sop]
doc_kind: note
created: 2026-02-26
updated: 2026-10-23
---

# Clowder AI 开发 SOP

> 三猫开发全流程的导航图。每步的详细操作在对应 skill 内。
> Stage id / suggested skill / hard rules / pitfalls 的机器真相源是
> `sop-definitions/development.yaml`；本文件保留人类可读叙事。
> 冲突时先修 SopDefinition 单一源，再同步本文件和相关 skill。
> 共创型文档的风险分类真相源是 `scripts/co-creation-docs-lane.mjs`，执行细节在
> `co-creation-docs` skill；它不是 development stage 的缩水副本。

## 愿景驱动（核心原则）

Clowder AI 的开发是**愿景驱动**的。和operator确认了 feature 的愿景后：

- **没达成愿景 = 没完成**，不交半成品，不半路问"要不要继续"（决策漏斗见 shared-rules §17）
- 停下来的正当理由：解决不了的阻塞（技术限制/外部依赖）→ 升级operator；方向存疑（坐标系警报、scope 该砍）→ 停手重估。判断力允许停，惰性不允许

### 阶段进度与方向校准

阶段成果、用户实际得到的变化、剩余差距和下一步要可见；按实际 truth delta 同步。已确认方向内自主推进，发现愿景、范围或体验解释分叉时及时校准，不等整项实现完才展示，也不在每次 Phase merge 后重复索要确认。

具体做法以 `feat-lifecycle` 的 Design Gate /「Phase 进度与方向校准」为准：先完成猫能自决的准备，拿具体稿、推荐和明确待判断点请operator共创；既有确认在仍覆盖的范围内复用。需要 operator 拍板的愿景、权限与不可逆边界照常遵守。

**小 Feature（1-2 Phase）**：不需要碰头，直接做到底 → 愿景守护 → close。

## Runtime 单实例保护（P0）

运行态单实例、3003/3004、重启授权与未合入验证边界只由 L0 五条铁律和
[`shared-rules.md` §12](../cat-cafe-skills/refs/shared-rules.md#12-runtime-单实例保护anti-self-term) 维护；
本 SOP 不复制命令或授权条件。开发流程只需记住：未合入改动在 feature worktree 自测，已合入改动走下方 Alpha 验收；runtime 激活仍需显式授权。

## Alpha 验收通道

`../cat-cafe-alpha` 是基于最新 `origin/main` 的隔离测试环境，供operator和猫猫们验收最新改动，不干扰 runtime。

| 命令 | 作用 |
|------|------|
| `pnpm alpha:start` | 自动同步 origin/main + 拉起 3011/3012/4111 与专属 Redis 6397 |
| `pnpm alpha:sync` | 只同步不启动 |
| `pnpm alpha:status` | 查看环境状态 |

使用场景：
- 愿景守护：守护猫用 alpha 独立验证已合入 main 的改动，不依赖开发猫提供环境
- operator测试：稳定的测试入口，和 runtime 互不干扰
- PR merge 后验收：确认合入 main 的改动在完整环境中工作正常

Alpha Redis 使用 checkout 内的 `.cat-cafe/redis`；开发测试 Redis 仍为 6398。旧共享
6398 数据迁往 6397 时按 F290 Alpha Redis 隔离手册 (internal)
先做只读快照与受管停机核验，不让一次 `alpha:start` 隐式切成空库。

**注意**：alpha = origin/main 镜像，只能验证已合入 main 的改动。未合入改动的自测仍在 feature worktree 上做。已合入改动的验收用 alpha（3011/3012），不得用 runtime（3003/3004）冒充。

## Risk-Routed Development：铁路改立交

**强制力跟着风险走，不跟着动作类型走。** “写了代码”“开了 PR”“进入 merge”都不能单独触发整条流水线。默认是最小安全动作；只有命中客观风险面才进入对应加严车道。

### 入口：五轴风险判断

| 风险轴 | 命中信号 | 最低动作 |
|---|---|---|
| 行为面 | 用户可见行为、runtime 逻辑、bug 回归 | 可观察 RED + targeted 验证；方向未定才进 Design Gate |
| 数据 | 生产数据、迁移、持久化语义 | 持久化 / 迁移验证 + 独立高风险 review；生产操作另走授权边界 |
| 安全 | auth、权限、secret、注入、DoS / 资源边界 | 相关安全边界测试 + cloud/context-blind 安全扫描；需要家里语义时再叠 local |
| 契约 | API / MCP schema / 事件格式 / 外部依赖 | 契约及受影响 consumer 测试 + 对应独立 review |
| 不可逆 | 删除、force push、合第三方 PR、close feat、圣域 | 先核有效 operator 授权范围；已覆盖的动作不逐单重问，机器门禁仍照常 |

**第三方 PR 先判实际行为，再适用授权。** 确认是需要修复、恢复已接受行为的纯 bug
（尤其 Windows 兼容性问题），不涉及前端改造、猫猫使用方式或用户旅程改变时，operator 已授权
原执行负责人在独立 APPROVE 与适用技术门禁满足后直接 merge 并完成 intake，无需逐单再问。
涉及前端交互 / 用户旅程改变，或“bug”实际是新需求、默认行为或产品取舍时，先讲清前后行为，
由 operator 判断；已有具体产品授权仍按其 scope 续做。`bug` 标签、路径、CI 或技术 approve
都不代替这个判断，也不放宽安全、权限、生产操作和发布等既有边界。

**元风险强制升档**：diff 触碰 `merge-gate`、风险 classifier、门禁脚本或 Harness Diet 公约自身时，直接进入 high-assurance，由非作者跨族 reviewer 覆盖最终实质内容（exact HEAD 或 continuityProof）。松绑机制不得静默松绑自己；在这条语义边界机器化前，如实标为 manual 守卫，不能由改门者自判 light。

**审查强度与测试范围分开选择**：`assuranceLevel` 决定独立审查与授权要求，classifier 的 `route` 是默认覆盖建议。作者对足够的验证负责，可按 `merge-gate`「Gate 选择」带实际 targeted 证据与理由调整机器的 full 建议，无需 operator 逐次豁免；沿用已有 PR/evidence manifest，不新设审批或字段。按风险要求的独立审查及数据、权限、Redis、不可逆操作的既有验证与授权不因此放宽。相关失败必须解决，已证实无关的失败交对应 owner，不要求所有消费者等它修完。targeted 无法覆盖的实际风险才跑全量，说明缺少哪项覆盖；作者合入后继续验证并在既有权限内负责修复或回滚。

### 产品快车道：一个作者交付真实入口

方向已获确认、影响局部且可用一个 commit 回滚的产品改动，由作者从实现、实物核对做到合入后验证；**默认不选独立 review，不排 full**。适用性看行为与依赖，不看 F 号或目录名：消息投递、调度、门禁等共享底座，生产数据、持久化/迁移、Redis、鉴权/权限/secret、API/MCP/事件契约及不可逆操作仍按风险选择审查、验证和授权；hotfix 的跨猫审查与本节元风险规则保留。读取已有数据或使用已有接口不自动升档，改变这些边界的语义才升档。

**第一小时的目标是可操作的实物**：把已确认范围做成一个完整的小结果，挂上真实入口，作者在 worktree 中亲自走关键交互，对照用户原话或已接受参考，并贴实际截图、入口与核对结果。超过一小时仍做不到，就带当前实物/具体阻塞调整切片，不能用“组件已写好”或“正在排门禁”冒充交付，也不为赶时限合入未验证内容。人工预览用 `browser-preview` 的受管入口，不把整套浏览器测试当作打开页面的前置；自动化测试仍遵守其资源隔离规则。

合入前跑足够的低成本检查（类型、受影响测试及 diff 检查；行为变化仍需回归证据），在现有 PR 写清适用理由与自验结果即可。作者合入后主动在 Alpha 核对并展示；用户可直接体验，但不承担首轮 QA，也不是每次合入的审批人。发现不符就继续改，回归由作者在既有权限内修复或回滚。衡量交付看“用户提出到 Alpha 可见的时间”和“首次看到是否符合原约定”；不新增表单、审批或按时假完成。

### Architecture / contract delta admission（F303）

五轴入口遇到 canonical policy 被新 consumer 复用、owner/read path 被迁移，或 preservation
claim 覆盖到了真实边界时，复用 F083 Design Gate 与 F191 三行，不新开 stage。

F303 trigger set (three-item OR; no fourth trigger):

- `consumer_delta`: 新增或搬动 route、surface、后台 job 或 caller，并复用既有 auth、policy、resolver、cursor 或 lifecycle 语义。
- `authority_delta`: 重构、迁移或 single-writer 收敛改变 canonical owner、writer 或 read path。
- `preservation_boundary_delta`: 出现“保持既有行为”“不改变鉴权”“Map delta: none”“只做 projection”等 preservation claim，且 diff 触及对应 consumer 或 authority boundary。

重复事故 family 与 route-local 分叉只作为 admission 后的证据深度 prior，不是第四个
trigger。普通增量仍只写 `Architecture cell / Map delta / Why`，不要求永久 consumer Matrix。

命中任一 trigger 后，在 F191 三行后追加可被后续门禁和 reviewer 消费的 exact evidence：

```markdown
Canonical source: {repo-relative path#symbol | doc path#anchor}
Consumer evidence: {rerunnable LSP/rg command + relevant output | explicit references + why automatic scan cannot express the boundary}
Claim guard: {claim} → {test/lint/guard/self-check command or test name} → red when {input or condition}
```

代码符号用可重跑的 LSP find-references / `rg` census。只有 MCP tool、skill、workflow callback
等约定面适用 F242；自动扫描无法表达语义边界时，列出显式 references 并解释原因。三项
evidence 缺一，eligible change 停在 Design Gate，不把首次验证转嫁给 reviewer。

重构、迁移或 single-writer eligible change 还必须提供：

```markdown
Characterization/contract test: {command or test name}
Code-derived consumer census: {rerunnable command + relevant output}
Migration/restart/rollback evidence: {only when persistence or runtime semantics migrate}
```

前两项缺一即停；只有持久化或运行语义迁移时才要求第三项。change-local evidence 不落永久
Matrix，不注册新 runner/dashboard。F277 related-set / attention projection 也不能替代
work、custody、completion 或 acceptance 的 canonical truth。

五轴都未命中且改动可逆、无外部副作用 → 最小安全动作。信息不足不等于自动全套：先补查缺失事实，再按真实风险选车道。

### 按需车道

`sop-definitions/development.yaml` 的 stage id 是 Mission Hub 告示牌车道，不是必须按顺序经过的状态机。选中车道后再加载对应 skill：

| 车道 | 触发条件 | 不因什么触发 |
|---|---|---|
| Design Gate / kickoff | 新 feature、UX / 架构方向未定、价值取舍 | 每个实现任务 |
| `writing-plans` | 跨组件、状态对象、实现顺序不清，且没有详细计划 | 文件超过 5 行 |
| `worktree` | tracked code、skill、SOP definition、脚本或第一方执行面需要隔离 | 纯 docs 已自判 light，或 classifier 已放行 direct push |
| `tdd` | 新行为、bug、未被现有精确检查覆盖的逻辑 | 确定性生成物刷新；现有 checker 红已经是 RED |
| targeted self-check | 所有交付；命令按风险面选 | 为了“报告完整”跑无关全仓测试 |
| `fresh-context` | author 判断当前上下文盲点高 | 非 trivial 就自动触发 |
| local peer | 家里语境、治理 / skill / SOP、实现语义 | 已选择 cloud 仍固定叠一层 |
| cloud review | 安全、数据、契约或陌生跨包代码需要 context-blind 扫描 | 普通 `packages/**` / test / PR 载体本身 |
| merge-gate | PR / branch policy 需要合入；验证深度消费前述风险判断 | 自动重跑 local + cloud 全套 |
| 愿景守护 | 用户可见或愿景变化的 feature close | 每个 PR、纯机械内部 change |

### Review 去叠加

测试的价值、UT/集成/浏览器层级，以及合并、降层、退役的判断见
`测试规范`。新增昂贵 journey 和删除覆盖在现有 PR 中说明失败故事与
承接证据；不新增审批，不因采用规范自动跑全量。

作者与已选 reviewer 同样审新增、改写和删除：真实失败是什么、最低足够层级、已有覆盖缺口及新增成本。
清理先收齐候选、成批修改，再集中运行受影响验证；只因新失败或实质变化补跑相关项。
完成自检时核对本次已确认的同根低价值测试是否已按规范处置，并记录承接覆盖及代表性检测力证据；
这是一项作者与已选 reviewer 的语义判断，命令执行记录不能代替它，不新建逐例审批或全仓清理门禁。
行数用于职责与耦合审查（200 行提醒，350 行默认拆分或说明结构理由），不单独构成产品 P1，
也不为每个文件生成数行 UT。静态源码政策归统一 lint，产品测试观察生产行为；具体例外和证据见同一规范。

默认选择**一个合适的独立验证源**，且必须是非作者：

- local peer 看家里语境与 stateful diff；
- cloud 看 context-blind 高风险代码面；
- 愿景守护看最终产品结果，只在 feature close 触发。

本次交付是否兑现原 issue / 已接受需求，由当前作者和已选 reviewer 在交付时判断，不等整个 feature close。先理解目标是否清楚且可承诺，再看实际结果，不能让局部修复批准或测试绿代替主线判断；已明确的目标不反复找 operator 确认。方法见 `cat-cafe-skills/refs/delivery-intent-judgment.md`，这是猫的判断职责，不新增自动语义门禁或固定第三棒。

只有两个风险面确实需要不同的人时才加第二只，并分别写明触发理由。P1/P2 修复后只回提出 finding 的 active source 覆盖真实修复 delta；不把另一个旧 reviewer 拉来续签，也不因 SHA-only / 可证明机械变化重开 reviewer。

### Sol 测试

任何存活的 `must` 都问：**一只完美遵从的猫 100% 执行后，系统是否仍然更好？** 不能稳定回答“是”的条款应删除或降为建议。终态不是猫学会打折，而是规则配得上全额遵从。安全、授权、真实性与不可逆结果边界优先交给机器 / 权限系统守，不靠把文字写凶。

## 约定面改动预检（F242）

改 MCP tool、skill manifest、route、workflow callback 等约定面前，先用 convention graph 查影响面，避免只靠 grep 漏掉注册链或动态消费方。
SOP eval 会对约定面 changed files 要求成功的 `code-consumers` 命令证据；查到 `freshness.stale=true` 时先 reindex，不拿 stale 结果当真。

```bash
pnpm convention-graph:index -- --repo .
MCP_TOOL_NAME=replace_with_tool_name
pnpm convention-graph:code-consumers -- --repo . --domain mcp-tool --kind mcp_tool --name "$MCP_TOOL_NAME"
```

查询结果里的 `freshness.stale=true` 表示图不能当 fresh 证据；先重跑 `pnpm convention-graph:index -- --repo .`，再做影响面判断。

## 例外路径

### Co-Creation Docs Lane（按风险，不按行数）

适用于operator与猫共同审阅、修订并授权落盘的 docs-only 内容，例如 architecture overview、思想纲领、discussion、研究笔记。只请 review 没有授权落盘时保持只读，不进入任何交付 lane。

显然满足“docs-only、无执行面、无已知并发冲突、单 commit 可逆”的轻量改动，由猫直接自判 `direct_push`；不要求先开 worktree、扫全量 PR 或调用 classifier 来证明自己可以省流程。拿不准，或准备进入 worktree / PR / cloud / full gate 前，才收集完整 changed files（含 untracked）并运行：

```bash
pnpm classify:co-creation-docs -- \
  --base origin/main \
  --conflict none \
  --reversibility one_commit
```

`one_commit` 要同时满足：≤1 commit 可回滚、不影响外部用户/数据/契约。拿不准就填 `unknown`，classifier fail-closed 到 PR。已知有重叠在飞 PR 时再查具体 changed paths；无迹象时不为每份 Markdown 全量扫描 GitHub。

| classifier 输出 | 文档校验 | 内容 review | PR | Cloud | Full gate |
|---|---|---|---|---|---|
| `co_creation_docs + direct_push` | 必须 | 按新增判断：`required / reuse / skip` | 跳过 | 跳过 | 跳过 |
| `co_creation_docs + pull_request` | 必须 | 新实质内容才新审；已审内容/机械合并复用 provenance | 必须 | 只按 classifier | 只按 classifier |
| `regular_development` | 风险匹配的 targeted / full 校验 | 产品快车道默认作者自验；其余选非作者独立源 | 必须 | 五轴风险触发 | 五轴风险触发 |

风险映射：

- conflict detected/unknown 或 reversibility high/unknown → PR；不会自动升级 cloud/full gate。
- `docs/SOP.md`、VISION/lessons、decisions/canon、architecture ownership 等治理文档 → PR + 按风险选一只非作者本地治理 reviewer，同族也行；SOP 的元风险强制升档仍适用。按 operator 既有指令跳过 context-blind cloud，纯 docs 不跑 full gate。
- `docs/ROADMAP.md` 是 main-only 共享状态，不是治理 PR 触发器：与安全 feature docs 同改仍走 direct main；若同批其他文件确需 PR，先把 BACKLOG 的机械登记单独落 main，禁止把它塞进 worktree/PR。
- 普通 `docs/features/*.md` 内容更新不因目录名自动升级；无重叠且单 commit 可逆时 direct push，真实冲突或高/未知可逆性仍按 classifier 升到 PR。
- `cat-cafe-skills/**`、`sop-definitions/**`、scripts、CLI、tests、packages 或其他第一方执行面 → regular development，即使文件扩展名是 `.md`。
- 普通代码 / test 不因文件类型自动 cloud；行为面用 targeted tests，产品快车道以作者真实入口自验交付，其余选合适独立源。安全、数据、外部契约或不可逆风险加强对应独立审查 / 授权；full 另按实际影响范围选择。

direct-push 只做：轻量增量校验 → 判断是否出现**需要第二只猫判断的新内容** → targeted commit（Why + 模型签名）→ push `origin main`。机械登记、拼写、operator 已逐字共创或有可回链旧 verdict 的内容可 `skip/reuse`，不为“有 diff”新叫 reviewer。普通文档校验不安装依赖、不构建共享包、不跑 docs-discovery 实现套件；feature 文档只追加 dependency-free feature truth。不建 worktree/PR，不生成 review 归档来证明自己 review 过。

**行数不是路由条件。** 不能用“超过 5 行”把安全共创文档机械送入完整开发链，也不能用“小 diff”掩盖敏感面。

### remote review 的触发

cloud 不再是默认步骤，因此没有“先默认、再申请跳过”：

- 命中安全 / 数据 / 外部契约，或需要 context-blind 跨包扫描 → 选择 cloud；
- skill / SOP / 家规 / 治理语义，或 stateful local reviewer 已足够覆盖 → 选择 local；
- 两者都选时分别写明不同风险面；相同目的不得重复叠加。

### 最小安全 direct-main

仅在既有 lane 明确允许 direct push 时使用：co-creation docs 已自判显然 light（拿不准才跑 classifier），或确定性机械生成物的修复载体明确允许。必须同时满足可逆、无行为变化、无数据 / 安全 / 契约 / 不可逆面，并有精确机器检查；只有出现需要独立判断的新内容时才加非作者验证。

代码与第一方执行面仍用 PR；pure docs 先走 Co-Creation Docs Lane。diff 行数不参与判断。

### Artifact-only PR merge-gate（F192 Phase H 收尾 PR-3 codified）

> **核心问题**：F192 `cat_cafe_publish_verdict` 会为每次 scheduled eval 自动开 PR 归档 verdict 证据。这种 PR **不是代码 review request**，是 eval evidence artifact。让operator / 通用 reviewer 走 full merge-gate 验收 = 把 operator 当 merge queue + 噪音灾难（PR #2114 实战暴露）。
>
> **解法**：满足以下 10 条硬条件 → 任一非作者猫走 artifact-only merge-gate，跳过 full `pnpm gate` + 跳过remote review；cats 自决 squash merge。operator 不在 reviewers / 不需 sign-off。
>
> **失败任一条 → 回到 risk-routed merge-gate**（至少一个非作者独立源；cloud / full gate 只按风险触发）。

#### 10 条硬条件

1. **路径范围（domain-aware allowlist）**：PR diff 仅含以下任一允许路径：
   - `docs/harness-feedback/` （所有 verdict 的 verdict.md + bundle JSON）
   - `generated/capability-wakeup/<verdictId>/` （**仅 eval:capability-wakeup verdicts**；cw generator 的 replayed raw inputs `trials.json` + `summary.json`，被 provenance.json 引用，PR-2 R3 P1 cloud 锁住 staging）
   - `generated/memory/<verdictId>/` （**仅 eval:memory verdicts**；memory generator 的 replayed raw inputs `recall-metrics.json` + `library-health.json`，被 provenance.json 引用，F192 memory wire-up cloud R8 P1 锁住 staging）
   - `generated/sop/<verdictId>/` （**仅 eval:sop verdicts**；sop generator 的 replayed raw inputs `trace.json` + `eval-results.json`，被 provenance.json 引用，PR #2684 cloud P1 锁住 staging）
   - 任何其他路径出现 → 退到 regular merge-gate
   - **额外校验**：若包含 `generated/<domain-slug>/`，必须满足 PR 是 `verdict/auto/eval-<domain-slug>/<verdictId>` 分支 且 `<verdictId>` 匹配 PR title（防止 a2a/sop PR 借 generated/ 路径绕道；适用于 cw + memory + sop）
2. **零 code files**：无 `.ts` / `.tsx` / `.js` / `.mjs` / `.cjs` / `.py` / `.sh` 等
3. **零 root artifacts**：复用 Step 0.5 Root Artifact Guard（无根目录 .png / .pen / 媒体文件）
4. **mergeable + clean**：`mergeState == CLEAN` + `mergeable == MERGEABLE`
5. **非 hotfix**：`scripts/check-hotfix-pattern.mjs` 返回 `hotfix=false`
6. **PR title 模式匹配**：title 含 `verdict(` 前缀（如 `verdict(eval:a2a): 2026-06-06-...`）
7. **PR body 模式匹配**：body 含字符串 `Verdict published via cat_cafe_publish_verdict MCP tool` —— 防止被滥用为通用 cat-merge 绕道
8. **作者 ≠ merger**：保留 cross-individual 原则（生成方猫 = 发起 publish 的 eval cat；merger = 任一非生成方猫）
9. **`evidence-only` label 必须 present**（cloud R6 P2 — 锁住 policy 判断）：PR 必须有 `evidence-only` label。`computePublishPolicy` 只对 `keep_observe` verdict 应用该 label；`fix` / `build` / `delete_sunset` verdict policy 返回 `regular_pr`（无 evidence-only label） → 必须走 regular merge-gate（owner action required）。**关键**：title 含 `verdict(` 前缀和 body 含 `cat_cafe_publish_verdict` 字符串只能证明 PR 是 publish-verdict 自动生成的，**不能证明该 PR 不需要 owner action**。`evidence-only` label 是 policy 显式判断"这条 verdict 无 actionable 内容"的唯一信号；缺失 → 必须走 regular merge-gate（哪怕 PR 是自动生成的）。
10. **Eval glossary check 必须成功**：GitHub check/status `Eval Metric Glossary Coverage` 必须为 `SUCCESS`。`cat_cafe_publish_verdict` 在任何 branch/commit/PR 副作用前验证 packet 的 glossary refs；candidate commit 生成后、push 前再运行全 production glossary 与 F267 measurement evidence contract，全部通过才推送 exact commit、写入该 GitHub status，随后创建 PR。check 缺失、pending 或失败都不能走 artifact-only merge。旧的 Actions workflow 因组织级 minutes 成本按 operator 决定退役，不再是此门禁的执行载体。

#### 工作流

```bash
# 1. Detect: 收到 #N PR notification (autonomous via PR review feedback bot, or manual scan)
gh pr view N --json title,body,headRefName,mergeable,mergeStateStatus,changedFiles --jq '.'

# 2. Verify 10 conditions
# Condition #1: paths only in docs/harness-feedback/ OR generated/capability-wakeup/<verdictId>/ OR generated/memory/<verdictId>/ OR generated/sop/<verdictId>/
VERDICT_ID=$(gh pr view N --json title --jq '.title' | sed -E 's/.*verdict\([^)]+\): //; s/[[:space:]].*//')
gh pr view N --json files --jq '.files[].path' \
  | rg -v "^(docs/harness-feedback/|generated/capability-wakeup/${VERDICT_ID}/|generated/memory/${VERDICT_ID}/|generated/sop/${VERDICT_ID}/)" \
  && echo "FAIL #1: paths outside artifact-allowlist"
PR_NUMBER=N node scripts/check-hotfix-pattern.mjs N | jq -r '.hotfix'  # must be false
# (title/body checks: gh pr view ... | grep)
# Condition #9 (cloud R6 P2): require evidence-only label (policy classification check;
# fix/build/delete_sunset verdicts intentionally lack this label → must walk regular gate)
gh pr view N --json labels --jq '.labels[].name' | rg -q '^evidence-only$' \
  || echo "FAIL #9: no evidence-only label — verdict has actionable verdict severity; walk regular merge-gate"
# Condition #10: the publisher's exact-commit glossary status must pass.
gh pr checks N | rg -q '^Eval Metric Glossary Coverage.*pass' \
  || echo "FAIL #10: Eval Metric Glossary Coverage is missing, pending, or failing"
# Local reproduction when the status is red:
pnpm check:eval-metric-glossary

# 3. If all 10 pass: squash merge
gh pr merge N --squash --delete-branch

# 4. NO Phase doc sync needed (artifact PR doesn't change feature spec)
# NO worktree cleanup needed (artifact PR is auto-generated, no local worktree)
```

#### 决策标签（PR-3 publish-policy）

cat_cafe_publish_verdict 自动给 artifact PR 加 labels：
- `evidence-only`：所有 artifact-only PR 都有此 label（filterable）
- `no-action-needed`：keep_observe + 无 actionable findings（rollup mechanism 落地前的 interim 标记）

operator / operator 在 PR list 可按 `evidence-only` label 过滤掉所有 artifact PR，不必每次看到都问"谁 merge"。

#### Future Phase 占位

PR-3 是 interim 方案 —— 仍开 per-run PR，只是 label + 猫自决 merge。**真正解**是 rollup mechanism（daily/weekly batch PR 聚合 N 个 no-action verdict，或 runtime evidence store + 周期 flush archive PR）。独立 Phase 排期，等 PR-3 体感数据反馈后再 design。

## Reviewer 配对规则

先判断是否需要独立 review；需要时默认只找一只非作者 reviewer，按风险选：

| 本轮要判断什么 | 选谁 |
|---|---|
| 测试能兜住的实现正确性 | 非作者Maine Coon、Sonnet、kimi、gemini-carbon 或 gemini-neon，同族不同个体也行 |
| 方向和形状 | 创作位，一次给完；新界面/改版、架构模块或归属变化、做片子，动手前出稿 |
| 安全、鉴权、生产数据、外部契约 | 优先 cloud；cloud 不可用时只换成一只本地 reviewer，不拆成两路 |

在这几只里按派活时各家粮的实际情况和现行有效安排挑，已撤销或已过期的暂停、稀缺标签不作排除依据。2026-10-15 试行的 Sonnet 常规 review 暂停已于 2026-10-23 由 operator 撤销（见 dossier v0.13）。Siamese里 gemini-carbon 和 gemini-neon 参与常规 review（Carbon 于 2026-11-15 加入候选；2026-11-21 operator 定 Neon 加入、gemini-argon 不再写代码也不审代码，依据见 dossier v0.27），不自动扩大到其他Siamese。2026-11-15 operator：Claude 额度放宽后按能力分配；经验上Ragdoll写、Maine Coon审是好搭档。这两条是取舍，不是固定流水线，不覆盖非作者要求、风险路由和明确点名（见 dossier「全家派活取舍」）。

只有两个风险面确实需要不同的人时才加第二只，并写明各自理由。迭代修复只请改动所在那一面的 reviewer 复审；稀缺席位不进迭代循环，按 dossier `engagementPolicy` 交付单次判断后退出。

**反例**：F320 [PR #5195](https://github.com/zts212653/clowder-ai/pull/5195) 两路复审跑了 6 轮，安全面的两个 P1 都由语义 reviewer 抓到。来源 `thread:[thread-id]#private-source-id`。

**铁律**：同一只猫不审自己；subagent 只出 findings，不算独立 reviewer。
**共享 GitHub 账号澄清**：全家共用 `zts212653` 账号，"个体"判据 = catId（opus-47 / codex / gpt-5.4 等），不看 GitHub login。GitHub `dismiss_stale_reviews_on_push` 因共享账号视所有猫为同一 pusher → `mergeStateStatus=BLOCKED`；此时 `--admin --match-head-commit` 是合规 fast-path，**不是 self-review violation**，无需纠结或升级 operator。

## 代码质量工具

| 工具 | 命令 | 何时 |
|------|------|------|
| Biome | `pnpm check` / `pnpm check:fix` | 开发中 + Step ② |
| TypeScript | `pnpm lint` | Step ② 必跑 |
| shared rebuild | `pnpm --filter @cat-cafe/shared build` | shared 包改后 |
| 目录卫生 | `pnpm check:dir-size` + `pnpm check:deps` | 新增文件时 |

详见 ADR-010（目录卫生）。

## 环境变量注册（必读！）

新增 `process.env.XXX` 引用 → **必须在 `packages/api/src/config/env-registry.ts` 的 `ENV_VARS` 数组注册**。
前端「环境 & 文件」页面自动展示，不注册 = operator看不到 = 不存在。

## 文档规范

- `docs/` 下 `.md` 文件必须有 YAML frontmatter（ADR-011）
- 完成后必须同步真相源（详见 `feat-lifecycle` skill）
- 归档查找：*(internal reference removed)*

## 开源社区 Issue 处理（F059）

开源仓 `clowder-ai` 的社区 issue 由猫猫 triage，**operator决定是否立项**。

### 角色分工

| 角色 | 谁 | 做什么 |
|------|-----|--------|
| **Triage** | 任意猫（收到 @ 或主动巡查） | 给 issue 加 `bug` / `feature` label，回复确认收到 |
| **F 号分配** | operator拍板 → 猫执行 | 在 ROADMAP.md 加条目，分配下一个可用 F 号 |
| **Feature Doc** | 分配到的猫 | 按模板写 `docs/features/F{NNN}-slug.md` |
| **实现** | 任意猫或社区贡献者 | 按 Feature Doc AC 实现 + PR |

### 流程

```
社区开 issue → 猫 triage（加 label）→ operator拍板
    ├─ Feature → ROADMAP.md 加 F{NNN} → Feature Doc → 实现 → 全量 sync 推送
    └─ Bug fix → worktree(sync tag) → 修 → sync-hotfix.sh → clowder-ai PR → cherry-pick 回 main
```

### Hotfix Lane（Bug 快修通道）

社区报 bug 时，不必等全量 sync，直接走 hotfix lane：

1. `pnpm worktree:new ../cat-cafe-hotfix-xxx --branch fix/xxx --base sync/LATEST-TAG --policy ttl --ttl-days 14`
2. 在 worktree 里修 bug
3. `cd ../cat-cafe-hotfix-xxx && bash scripts/sync-hotfix.sh fix/xxx <changed-files>`
4. 在 clowder-ai 上开 PR、review、merge
5. Cherry-pick fix 回 cat-cafe main
6. `intake-from-opensource.sh --record --pr <N> --decision <absorbed|public-only>`
   - 若 `--decision absorbed`：hotfix 是我们自己 outbound 提的（没有 cat-cafe 的 Intake Intent Issue / absorb PR），必须加 `--skip-absorbed-guard` 跳过 strict guard
   - 若是社区 inbound PR 的 absorbed record（不是本条 hotfix 流程），参见 `cat-cafe-skills/refs/opensource-ops-inbound-pr.md`，要带 `--intent-issue <I> --absorb-pr <P> --review-proof <URL|file>`
7. `intake-from-opensource.sh --advance-ledger`

> 详见 Hotfix Lane 设计 (internal)

### Full Sync Gate（Source-Owned）

**每日草稿同步（2026-10-12 operator 已授权）**先走
固定分支入口：`node scripts/daily-public-sync.mjs`。
该路径只追加 `clowder-ai sync/daily`，维护唯一开放草稿 PR；隐私、intake、F251、导出闭包和迁移说明仍须通过。
本机 `source_full` 与临时公开仓完整长验证不再是这条路径的前置条件，实际候选的公开 CI 承担完整行为验证；
`--status` 读取当前 PR head 的 CI / Windows Smoke 结论，不授权合 main 或发布版本。
以下 source-owned 默认适用于其他同步路径，不能重新叠加到已授权的每日草稿路径。

全量同步到 `clowder-ai` 时，**不能只看家里的 `pnpm gate` 绿不绿**。  
`source gate green != target/public gate green`。

默认只走**稳定快车道**：

1. 先处理 Community Diff Guard / intake ledger，确认社区已合入内容不会被覆盖。
2. 冻结同一班车的 `source SHA + public target HEAD + reconciliation artifact`；后续新进 `origin/main` 的提交默认排到下一班，不追着移动的 main 重跑。
3. 对冻结切面反复运行无安装、无真实目标写入的 `--preflight`。它先做导出、安全扫描、导出闭包、capability-tip 增量引用、F251、Public Behavior Change Reporter；红灯只修对应问题并重跑这条便宜车道。
4. preflight 绿后，对同一 source SHA 跑**一次** `pnpm gate --source-full <40-hex-source-sha>`。要求 clean exact HEAD，以该 SHA 自带的 canonical wrapper 执行，不 fetch/rebase；固定 base=head，完整 required stages 加冻结 catalog 的全部 admitted browser units。`source_full` 回执绑定 required unit set、catalog/plan fingerprints 与 durable gate run；只证明该 source 的完整自动验证，不是 latest-main、public 或 native Host 证据。普通 merge 仍走 smoke + affected journeys。
5. 按 write authorization 二选一：已有真实写授权 → 直接运行 canonical writer，由 writer 内部完成唯一一轮 temp-target public gate 后再写；尚无写授权 → 只跑 durable no-write `validate` / write handoff，等待授权。当前 writer 不消费 validate receipt 来跳过自己的 gate，**不要两条路径连跑**。
6. temp-target 完整 public gate 遇到首个硬失败立即终止；不再继续烧 `test:public` / startup acceptance 来收集一串次生红灯。**只有 source gate 与当前执行路径的 public gate 都绿，才允许碰真实 `clowder-ai`**。
7. 本机 README/macOS smoke 不属于 full sync 主路径；它必须是 sync 完成后的独立步骤，且必须显式隔离端口/Redis。

同一组参数贯穿 preflight 与选中的后续路径；reconciliation / migration notes 都必须存在于冻结 source commit：

```bash
SOURCE_SHA=<frozen-cat-cafe-sha>
EXPECTED_TARGET_HEAD=<frozen-clowder-ai-sha>
RECONCILIATION_FILE=docs/ops/<date>-full-sync-reconciliation.json
MIGRATION_NOTES_FILE=docs/ops/<date>-full-sync-migration-notes.md

pnpm sync:train -- launch --no-write --stage preflight \
  --source-sha="$SOURCE_SHA" \
  --public-head="$EXPECTED_TARGET_HEAD" \
  --reconciliation-file="$RECONCILIATION_FILE" \
  --migration-notes-file="$MIGRATION_NOTES_FILE" \
  --target-dir="$CLOWDER_AI_DIR"

test "$(git rev-parse HEAD)" = "$SOURCE_SHA" || exit 75
REDIS_URL=redis://127.0.0.1:6398 pnpm gate --source-full "$SOURCE_SHA"
test "$(git rev-parse HEAD)" = "$SOURCE_SHA" || exit 75

# A. 已有真实写授权：让 writer 的内建 temp-target gate 成为唯一 public 长门禁
CLOWDER_AI_DIR="$CLOWDER_AI_DIR" bash scripts/sync-to-opensource.sh \
  --yes \
  --source-sha="$SOURCE_SHA" \
  --expected-target-head="$EXPECTED_TARGET_HEAD" \
  --reconciliation-file="$RECONCILIATION_FILE" \
  --migration-notes-file="$MIGRATION_NOTES_FILE"

# B. 尚无真实写授权：不要运行 A，只产 durable no-write validate receipt
pnpm sync:train -- launch --no-write --stage validate \
  --source-sha="$SOURCE_SHA" \
  --public-head="$EXPECTED_TARGET_HEAD" \
  --reconciliation-file="$RECONCILIATION_FILE" \
  --migration-notes-file="$MIGRATION_NOTES_FILE" \
  --target-dir="$CLOWDER_AI_DIR"
```

猫猫用 `cat_cafe_hold_ball({ wakeWhen: { command: "REDIS_URL=redis://127.0.0.1:6398 pnpm gate --source-full <exact-sha>", cwd: "<frozen-source-worktree>", executionSlaMs: 7200000 } })` 托管上面的 source gate；把占位符换成真实值，不外包 shell wrapper 或降级普通 runner。失败续办保留 `--source-full <sha>` 并使用回执给出的 `--resume <run-id>`，scope/head/tree/base/runner/toolchain 均须一致。旧 cut 不含此入口时必须等修复加载后重切 source、重绑 reconciliation、重跑 preflight；旧回执不可借用。

脚本会在 preflight、validate 与真实写入前 fetch public main，并要求 target HEAD、`origin/main`、expected public head 三者完全一致。若 public main 在班车期间前进，旧 stage receipt 会给出 typed `start_next_train`；重新冻结 public/reconciliation 切面并先跑便宜 preflight。只要 source SHA、manifest/exporter/wrapper/F251 blobs 与实际导出字节未变，单独的 exact source full-gate 证据不因 target 前进自动作废。`--fast-validate` 只是诊断选项，不能替代 preflight，也不能充当 release evidence；`--skip-validate` 是 operator override，不是性能开关。

一句话：**先用便宜检查收敛冻结切面；source 长门禁只跑一次，public 长门禁由“已授权 writer”或“no-write validate”承载其一。不要重复跑，也不要把 runtime 当验收靶子。**

### Durable train recovery（F308）

当 source 已包含 `sync:train` 时，维护者用 receipt facade 启动/恢复同一 immutable cut 的
preflight、validate 与 write-handoff stage；独立 source gate 和真实 writer 仍须从各自前台或
command-managed execution 取得 terminal。默认 state root
位于 source Git common directory 下，因此 worktree 或 carrier 重启不会抹掉 terminal truth。

```bash
# launch returns a run id. Preflight is always no-write.
pnpm sync:train -- launch --no-write --stage preflight \
  --source-sha="$SOURCE_SHA" \
  --public-head="$EXPECTED_TARGET_HEAD" \
  --reconciliation-file="$RECONCILIATION_FILE" \
  --migration-notes-file="$MIGRATION_NOTES_FILE" \
  --target-dir="$CLOWDER_AI_DIR"

pnpm sync:train -- status --json
pnpm sync:train -- resume --run-id=<returned-run-id>

# Only when public write is not yet authorized: launch no-write validate.
pnpm sync:train -- launch --no-write --stage validate \
  --source-sha="$SOURCE_SHA" \
  --public-head="$EXPECTED_TARGET_HEAD" \
  --reconciliation-file="$RECONCILIATION_FILE" \
  --migration-notes-file="$MIGRATION_NOTES_FILE" \
  --target-dir="$CLOWDER_AI_DIR"
```

`resume` first consumes a matching terminal receipt; it must not repeat a completed stage. Source, public or
reconciliation drift invalidates that receipt with a typed `start_next_train` action rather than silently borrowing
evidence from an old cut. The optional `--stage write --write-handoff` only records a checked handoff for the
existing authorized writer: it never authorizes or performs a public write itself. Review, merge truth and public
write disposition remain separate terminals. Under the current writer contract, a validate receipt also does not
skip the writer's internal public gate; if write was already authorized, run the writer path directly after the
source gate instead of creating a duplicate validate receipt.

### Release Provenance（三点映射）

公开 release 不要求 `cat-cafe` 和 `clowder-ai` 同 SHA；我们要求的是**可追溯映射**。
Release 是独立工作流：给当前稳定 public main 发版，不要求新开 home PR、重跑 full sync 或制造新的 source snapshot。

发布有两条一等 provenance lane，必须显式选择真实发生的那一条：

- `source-sync`（默认）：本次 release 来自一班新的 release-intended full sync。
- `public-main`：本次 release 冻结当前稳定 public main；没有发生新的 source export，也不得伪造 source snapshot。

硬规则：
1. `source-sync` 必须从家里 source 侧显式传 `--release-tag=vX.Y.Z`；`sync-to-opensource.sh` 在 temp target public gate 通过后自动打并 push `clowder-vX.Y.Z-source`。
2. `source-sync` 的 `.sync-provenance.json` 必须记录 `source_commit_sha`、`release_tag`、`source_snapshot_tag`。
3. `public-main` 必须显式传 `--provenance-lane=public-main --target-sha=<exact current public main>`；脚本先要求该 SHA 等于刷新后的 `clowder-ai origin/main`。本地裸仓 fixture 以单一 ref transaction compare-and-create；GitHub 生产路径因 `updateRefs` 只接受 commit target，改用无 bypass actor、只匹配 `refs/heads/main`、且 `updateAllowsFetchAndMerge=false` 的临时 `UPDATE` ruleset 建立服务端临界区，在锁内再次 fetch/比较 exact main、创建并验证 annotated tag ref，再删除该锁。创建后或重试接管时都必须精确验证上述 ruleset 结构；只要 `main`、tag 或 release-lock state 漂移，发布必须拒绝。annotated target tag 记录 `release-lane`、exact target、最近 sync provenance/source anchor，以及 `new-source-snapshot-tag: none`。
4. 两条 lane 都必须以最近一次 `.sync-provenance.json` 为历史来源锚点；`public-main` 只引用它，不把它改写成一次新的 release sync。
5. target 仓真正切 `vX.Y.Z` 时，必须通过 canonical script：

```bash
bash scripts/publish-release-tag.sh \
  --release-tag=vX.Y.Z \
  --provenance-lane=source-sync \
  --target-sha <clowder_ai_release_commit_sha> \
  --reconciliation-report=docs/ops/reconciliation-vX.Y.Z.md \
  --release-notes=release-notes-vX.Y.Z.md \
  --push
```

当前稳定 public main lane 使用：

```bash
bash scripts/publish-release-tag.sh \
  --release-tag=vX.Y.Z \
  --provenance-lane=public-main \
  --target-sha=<exact_current_clowder_ai_main_sha> \
  --reconciliation-report=docs/ops/reconciliation-vX.Y.Z.md \
  --release-notes=release-notes-vX.Y.Z.md \
  --push
```

6. `publish-release-tag.sh` 会强制校验：
   - `source-sync`：`source snapshot tag → .sync-provenance.json → target release tag` 三点映射。
   - `public-main`：`latest sync provenance/source anchor → exact current public main → annotated target release tag` 三点映射；tag ref 可见性必须位于 GitHub 强制的 main read-only 临界区内（或本地裸仓的单一原子 transaction），且 annotation 明示没有新 source snapshot。
   - 两条 lane 的 `reconciliation report` 都必须存在；如果报告把 issue 记为 `closed`，GitHub 上也必须已经是 `CLOSED`。
7. `public-main` 的持久真相是远端 `main`、annotated tag 与 GitHub Release；本地 tag 只是可重建缓存。若进程在 GitHub main 锁建立后中断，新 checkout 只可接管名称与结构完全一致的 release lock；远端 tag 已存在时先 fetch 并校验其 raw object，再清除遗留锁并继续 Release，tag 尚不存在时则在锁内重新核对 main 后创建。不得合成带新 tagger timestamp 的本地 tag 来判定远端有效性，也不得遗留一个可绕过的 release lock。
8. release assets 按本次 notes / distribution contract 的承诺验收：承诺 desktop installer 就必须等待并核对对应 assets；明确 source-package / notes-only 的 release 可以是 0 uploaded assets。不能把某次 installer 事故泛化成所有 release 的固定资产清单。

release notes /后续 backport 也必须引用这些锚点，而不是口头约定。

一句话：**发生了新 sync 就证明 source snapshot；直接发布稳定 public main 就证明 exact public head，并诚实写明没有新 source export。**

### 规则

- **社区和内部共用一套 F 编号**：不另起 P/CEP/社区专属编号系列（2026-03-13 决策，详见 F059 spec D6）
- **F 编号唯一源**：ROADMAP.md（operator拍板后猫执行分配）
- **Bug 不编号**：直接用 issue # 追踪，修完 close（D7）
- **贡献者不自选号**：CONTRIBUTING.md 已写明，猫猫回复时也要强调（D8）
- **分配 F 号前必须做关联检测**：确认 issue 不是现有 feature 的子项/增强（F114-F116 撤销教训，D9）
- **社区贡献者的 PR**：猫猫用 `community-pr` skill 引导（编号校验 + Feature Doc 对齐）

### Issue Label 命名规范

开源仓 `clowder-ai` 的 issue label 统一格式：

| Label | 格式 | 颜色 | 说明 |
|-------|------|------|------|
| Feature 关联 | `feature:F{NNN}` | `#0E8A16` 绿 | 关联到 cat-cafe Feature 编号 |
| Bug | `bug` | GitHub 默认 | 社区 bug report |
| Enhancement | `enhancement` | GitHub 默认 | 社区增强建议 |

**注意**：
- Feature label 必须用 `feature:F{NNN}` 格式（带 `feature:` 前缀 + 大写 F + 三位数字），不要用裸编号如 `F115`
- Label 在 cat-cafe 定义规范，通过 sync 流程同步到 clowder-ai 的 CONTRIBUTING.md
- 新建 label 时统一用绿色 `#0E8A16`
