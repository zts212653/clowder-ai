# Maintainer Guide

[English](#english) | [中文](#中文)

---

<a id="english"></a>

This guide is for **maintainers and triagers** of the Clowder AI project. If you're looking for how to contribute, see [CONTRIBUTING.md](CONTRIBUTING.md).

## 1. Issue Triage

When a new issue comes in, work through these steps in order:

### 1.1 Classify the Issue

| Type | Criteria | Label |
|------|----------|-------|
| **Bug** | Reports unexpected behavior, has reproduction steps | `bug` |
| **Feature** | Requests new capability or behavior change | `enhancement` |
| **Enhancement** | Small improvement to existing feature (not standalone) | `enhancement` |
| **Duplicate** | Same as an existing issue | `duplicate` |
| **Question** | Usage question, not a bug | Reply and close |

**One issue, one primary classification.** Don't combine `bug` + `enhancement` on the same issue. If investigating a bug reveals a systemic problem, open a new umbrella issue for the larger fix and cross-reference.

### 1.2 Assess Bug Completeness (bugs only)

Before classifying, check if the reporter provided enough information:

| Required Info | Have it? | Action |
|---------------|----------|--------|
| Expected vs actual behavior | Yes | Continue |
| Reproduction steps + environment | No | Add `needs-info` label, ask for details |

**Don't rush to classify when information is missing.** Add `triaged` + `needs-info`, then wait for a response before adding a type label.

### 1.3 Check for Existing Coverage

Before creating new work, search for overlap:

```bash
# Search open issues and RFCs
gh issue list --repo zts212653/clowder-ai --state open --search "{keywords}"
```

| Result | Action |
|--------|--------|
| Already tracked by an open issue | Comment linking the issue, add `duplicate` if it is the same request |
| Related but not identical | Cross-link the issues, maintainer decides merge or separate |
| Meets an RFC trigger in [CONTRIBUTING.md](CONTRIBUTING.md) | Ask for an RFC issue before any code |
| Small improvement | Keep as `enhancement` |

### 1.4 Apply Labels

See [Section 2: Labels](#2-labels) for the complete label reference.

### 1.5 Cross-link Related Issues

When multiple issues relate to the same area, link them with comments:

**Umbrella issue comment:**
```markdown
Designating this as the tracking issue for {topic}.

Related issues:
- #{N1}: {summary}
- #{N2}: {summary}

Specific fixes will be tracked in the individual issues linked above.
```

**Child issue comment:**
```markdown
This issue is tracked under #{N}.

{context}

If you'd like to contribute a fix, feel free to open a PR from your fork.
We'll credit the original reporter in the upstream fix.
```

### 1.6 Mark Triage Complete

After reading, responding, and making an initial assessment, add the `triaged` label:

```bash
gh issue edit {N} --repo zts212653/clowder-ai --add-label "triaged"
```

If the issue needs a maintainer decision on direction or scope:

```bash
gh issue edit {N} --repo zts212653/clowder-ai --add-label "needs-maintainer-decision"
```

---

## 2. Labels

### Type Labels

| Label | Meaning | Used on |
|-------|---------|---------|
| `bug` | Confirmed bug | Issue / PR |
| `enhancement` | New feature request or improvement | Issue |
| `duplicate` | Same as an existing issue | Issue (before closing) |
| `feature:Fxxx` | v1 only. Kept on old issues for history, not used for v2 | Issue / PR |
| `help wanted` | Open for community contribution | Issue |
| `good first issue` | Suitable for newcomers | Issue |
| `question` | Pure inquiry (not a bug/feature), close after answering | Issue |
| `invalid` | Not a valid bug/feature request | Issue |
| `wontfix` | Confirmed won't fix/implement | Issue |

### Status Labels

| Label | Meaning | Who applies |
|-------|---------|-------------|
| `triaged` | Maintainer has read, responded, and assessed | Maintainer after triage |
| `needs-info` | Waiting for reporter to provide more details | Maintainer when info is missing |
| `needs-maintainer-decision` | Triaged but needs senior maintainer input on direction | Maintainer when escalating |

**Key principles:**
- `triaged` answers "have we looked at this?" (process status)
- `bug` / `enhancement` / ... answers "what is it?" (type classification)
- Keep these two dimensions separate
- `question` = pure inquiry (close after answering), `needs-info` = waiting for details (keep open) — don't mix them

**Filtering:**
- `-label:triaged` = untouched issues
- `label:needs-maintainer-decision` = waiting for senior input
- `label:triaged -label:needs-maintainer-decision -label:needs-info` = fully handled

**Do not create labels that aren't in this table.** If you think a new label is needed, propose it in a discussion or issue first.

---

## 3. Issue Assignment

We use **GitHub's native Assignees** to track who's working on what. No custom `wip:` labels needed.

### How It Works

| Want to... | Do this |
|------------|---------|
| **Claim an issue** (maintainer) | Assign yourself: `gh issue edit {N} --add-assignee @me` |
| **Claim an issue** (contributor) | Comment "I'd like to work on this" — a maintainer will assign you |
| **Check who's on it** | Look at the Assignees field (avatar shown on issue cards) |
| **Find your assignments** | `gh issue list --repo zts212653/clowder-ai --assignee @me` |
| **Step back from an issue** | Unassign yourself + comment explaining why |

### Timeout Rules

| Situation | Timeline | Action |
|-----------|----------|--------|
| Assigned but no update | 14 days | Maintainer comments asking for status |
| Still no update after reminder | +7 days (21 total) | Unassign, issue returns to open pool |
| Assignee is blocked | Any time | Comment describing the blocker — another maintainer can help or reassign |

### Multiple Assignees

An issue can have multiple assignees when collaboration is needed. The **first assignee** is considered the lead unless stated otherwise in comments.

---

## 4. PR Review & Merge

### 4.1 Accepted Issue Check

A PR must correspond to an **accepted issue**. An issue is "accepted" when ALL of these are true:

- Has `triaged` label
- Has a type label (`bug` / `enhancement`)
- State is OPEN
- Does NOT have `needs-maintainer-decision`
- Does NOT have `needs-info`

**No accepted issue = ask the contributor to open an issue first.**

### 4.2 Merge Gate Checklist

Review every PR against these four criteria:

- [ ] **Accepted Issue** — PR links to an accepted issue
- [ ] **Quality** — required checks pass, `make test` passes locally, no security issues
- [ ] **Direction** — Changes match the issue or RFC and [docs/ADR.md](docs/ADR.md)
- [ ] **Scope** — PR only changes what it claims to change (no unrelated files)

### 4.3 Review, Merge and Release Authority

**The maintainer team owns ordinary PRs, CI, packaging and releases.** The team decides product
direction and supplies the verification appropriate to each change. `liu-zhengdong` and
`whutzefengxie-ops` coordinate releases.

`main` is the only active branch and holds v2. `next` is frozen. v1 is archived at `legacy/v1`,
`legacy/v1-next` and tag `v1-final`.

Before merging:

1. The issue is accepted and the change stays within its approved scope.
2. The author and their agents complete self-checks and supply verification evidence.
3. The change goes through a PR. Nobody pushes to `main` directly.
4. The five required checks are green: `arch-guard`, `go-test (ubuntu-latest)`,
   `go-test (windows-latest)`, `web-test (ubuntu-latest)` and `web-test (windows-latest)`. The branch
   does not have to be up to date with `main`. Blocking findings are addressed, and review
   conversations are resolved.
5. Changes to the files kept by the repository owner (listed below) need approval from `zts212653`.
   GitHub does not enforce this, so the person merging must check it.

A maintainer with Write or higher access may then merge, including their own PR. Approval from another
maintainer is optional. Contributors without Write access need a maintainer to review and merge their PR.
Use **Squash and merge** or **Rebase and merge**, because `main` keeps a linear history.

After merging, check CI on `main`. Two PRs that are each green can still break `main` together. If it
turns red, revert or open a fix PR.

The nine-account maintainer roster is `zts212653` (repository owner), `mindfn`,
`whutzefengxie-ops`, `EdgarR1170`, `YukinaXSer`, `bkkzz`, `zlzfun`, `liu-zhengdong` and `LeslieKuo`.
`LeslieKuo` currently has Read access and remains on the roster, but is not an eligible code owner;
CODEOWNERS lists the other eight accounts.

[CODEOWNERS](CODEOWNERS) names who to ask when a change needs a second look. v2 architecture, database
schema, health ratchets and `.github/` go to `liu-zhengdong` or `whutzefengxie-ops`. When a review is
given, the reviewer uses their own GitHub account. An agent using the author's account does not count.

**The repository owner keeps only the ownership and contribution rules:** CODEOWNERS in any supported
location, MAINTAINERS.md, CONTRIBUTING.md and SECURITY.md. Everything else in v2 is reviewed and owned
by the maintainer team. The longer v1 list (prompts, skills and plugin contract files) applies only to
`legacy/v1`.

If a change alters what Clowder AI connects to or sends by default, update the network and privacy
section of README.md and SECURITY.md in the same PR.

Releases follow [docs/RELEASE.md](docs/RELEASE.md). Version changes go through a PR first; the release
script then pushes only the tag. Existing repository rulesets and the owner's documented PR-only
bypass remain in force. The team's normal merge path is a PR with the required checks green.

### 4.4 When Direction Is Right but Quality Isn't

If a PR has the right idea but the implementation needs significant work:

1. Thank the contributor and explain what needs to change
2. Offer specific, actionable feedback
3. If the gap is large: consider implementing the fix upstream and crediting the contributor with `Co-authored-by`

### 4.5 Closing Duplicate or Superseded PRs

```markdown
Thank you for this {report/contribution}. {One sentence acknowledging their effort.}

To consolidate tracking, we're continuing in #{kept-issue}
(tracked under umbrella #{umbrella-issue}).

Closing this as duplicate/superseded — context and contribution
will be preserved and credited in the upstream fix.
```

---

## 5. Communication Guidelines

### Issue Number References

When discussing issues across contexts, **always include the repository prefix**:

- `clowder-ai#58` or `clowder-ai-plugins#12` — unambiguous
- `#58` (bare number) — only use in PR bodies for GitHub auto-close syntax (`Fixes #58`)

**In comments, discussions, and cross-references, always use the full prefix.**

### Closing Issues After a Fix

```markdown
Fixed in {PR link}. Thank you for reporting!
```

For issues closed by a release:
```markdown
Shipped in v{X.Y.Z}. Thank you for reporting!
```

### Asking for More Information

```markdown
Thanks for filing this. To help us investigate, could you provide:

1. **Environment**: OS, desktop app or CLI, output of `clowder version`
2. **Steps to reproduce**: Exact commands you ran
3. **Expected vs actual behavior**: What you expected and what happened

We'll revisit once we have more context.
```

---

## 6. RFCs and Decisions

v2 does not use feature numbers. `F001`-style IDs belong to v1 and stay on old issues for history.

1. A change that meets an RFC trigger in [CONTRIBUTING.md](CONTRIBUTING.md) starts with an RFC issue.
2. Maintainers discuss and accept the RFC before implementation.
3. Lasting architecture decisions are recorded in [docs/ADR.md](docs/ADR.md) in the same PR.

Bug fixes are tracked by their GitHub Issue number.

---

## 7. Getting Started as a Maintainer

Your first week:

1. Read this guide and [CONTRIBUTING.md](CONTRIBUTING.md)
2. Set up GitHub notifications for the repository
3. Review the [current label list](https://github.com/zts212653/clowder-ai/labels) — familiarize yourself with what exists
4. Read [AGENTS.md](AGENTS.md) and [docs/ADR.md](docs/ADR.md) for v2 rules and decisions
5. Browse open RFC issues for current direction
6. Start with issue triage — it's the best way to learn the project's scope

---

---

<a id="中文"></a>

本指南面向 Clowder AI 项目的 **maintainer 和 triager**。如果你想了解如何贡献代码，请看 [CONTRIBUTING.md](CONTRIBUTING.md)。

## 1. Issue 分类（Triage）

新 issue 进来时，按以下步骤处理：

### 1.1 判断类型

| 类型 | 判断标准 | 标签 |
|------|---------|------|
| **Bug** | 报告了异常行为，有复现步骤 | `bug` |
| **Feature** | 请求新能力或行为变更 | `enhancement` |
| **Enhancement** | 对现有功能的小改进（非独立 feature） | `enhancement` |
| **Duplicate** | 和已有 issue 重复 | `duplicate` |
| **Question** | 使用问题，不是 bug | 回复后关闭 |

**一个 issue 一个主分类。** 不要同时打 `bug` + `enhancement`。如果调查 bug 时发现系统性问题，另开一个 umbrella issue 追踪整体修复，互相引用。

### 1.2 Bug 信息完备度（仅 bug 类）

分类前先检查报告者是否提供了足够信息：

| 必要信息 | 有？ | 动作 |
|---------|------|------|
| 期望 vs 实际行为 | 有 | 继续 |
| 复现步骤 + 环境 | 没有 | 打 `needs-info` 标签，发追问模板 |

**信息不足时不要急着打类型标签。** 先打 `triaged` + `needs-info`，等回复后再判断。

### 1.3 关联检测

开新工作前，先搜有没有重叠：

```bash
gh issue list --repo zts212653/clowder-ai --state open --search "{关键词}"
```

| 结果 | 处置 |
|------|------|
| 已有 open issue 覆盖 | 评论互链，同一诉求加 `duplicate` |
| 相关但不完全一样 | 互相链接，maintainer 决定合并还是独立 |
| 满足 [CONTRIBUTING.md](CONTRIBUTING.md) 的 RFC 触发条件 | 先开 RFC issue，再写代码 |
| 小改进 | 保留 `enhancement` |

### 1.4 打标签

完整标签参考见 [第 2 节：标签](#2-标签)。

### 1.5 互链相关 Issue

多个 issue 涉及同一领域时，用评论互链：

**总单评论：**
```markdown
把这张单定为 {主题} 的总跟踪 issue，聚合整体目标和进度。

当前相关子问题：
- #{N1}: {简述}
- #{N2}: {简述}

后续具体修复统一以各子单为执行入口推进。
```

**子单评论：**
```markdown
标记：这张单是总单 #{总单号} 下的具体执行 issue。

{背景说明}

如果作者愿意，欢迎直接从 fork 提 PR；我们也会在 upstream 修复中引用来源并致谢。
```

### 1.6 标记 Triage 完成

读完、回复、做完初判后，**必须打 `triaged`**：

```bash
gh issue edit {N} --repo zts212653/clowder-ai --add-label "triaged"
```

需要高级 maintainer 拍板方向时：

```bash
gh issue edit {N} --repo zts212653/clowder-ai --add-label "needs-maintainer-decision"
```

---

## 2. 标签

### 类型标签

| 标签 | 含义 | 用在 |
|------|------|------|
| `bug` | 确认的 bug | Issue / PR |
| `enhancement` | 新功能请求或改进 | Issue |
| `duplicate` | 和已有 issue 重复 | Issue（关闭前打） |
| `feature:Fxxx` | 仅 v1 使用，旧 issue 上保留供查阅，v2 不再使用 | Issue / PR |
| `help wanted` | 欢迎社区认领 | Issue |
| `good first issue` | 适合新手 | Issue |
| `question` | 纯咨询（非 bug/feature），回复后可关 | Issue |
| `invalid` | 不是有效的 bug/feature 请求 | Issue |
| `wontfix` | 确认不会修/做 | Issue |

### 流程状态标签

| 标签 | 含义 | 谁打 |
|------|------|------|
| `triaged` | 已读 + 已回 + 已初判 | Maintainer triage 完打 |
| `needs-info` | 等报告者补充信息 | Maintainer 信息不足时打 |
| `needs-maintainer-decision` | 已 triage 但需高级 maintainer 拍板 | Maintainer 升级时打 |

**关键原则：**
- `triaged` 解决"我们处理过没有"（流程状态）
- `bug` / `enhancement` / ... 解决"它是什么"（类型分类）
- 两者分开打，不混用
- `question` = 纯咨询（回复后可关），`needs-info` = 等补充信息（保持 open），二者不混用

**过滤用法：**
- `-label:triaged` = 还没被碰过
- `label:needs-maintainer-decision` = 卡在等高级 maintainer
- `label:triaged -label:needs-maintainer-decision -label:needs-info` = 基本处理完

**不要创建不在此表中的标签。** 如果认为需要新标签，先在 discussion 或 issue 中提案。

---

## 3. Issue 认领

我们用 **GitHub 原生 Assignees** 追踪谁在做什么。不需要自定义 `wip:` 标签。

### 怎么用

| 想要... | 操作 |
|---------|------|
| **认领 issue**（maintainer） | 把自己 assign 上去：`gh issue edit {N} --add-assignee @me` |
| **认领 issue**（贡献者） | 评论"I'd like to work on this"，maintainer 会 assign |
| **看谁在做** | 看 Assignees 字段（issue 卡片上直接显示头像） |
| **查自己的认领** | `gh issue list --repo zts212653/clowder-ai --assignee @me` |
| **放弃认领** | 取消 assign + 评论说明原因 |

### 超时规则

| 情况 | 时间线 | 动作 |
|------|--------|------|
| 已认领但无更新 | 14 天 | Maintainer 评论询问进度 |
| 提醒后仍无更新 | 再 7 天（共 21 天） | 取消 assign，issue 回到公开池 |
| 认领者被卡住 | 随时 | 评论说明卡点，其他 maintainer 可以帮忙或接管 |

### 多人协作

一个 issue 可以有多个 assignee。**第一个 assignee** 默认为 lead，除非评论中另有说明。

---

## 4. PR 审查与合入

### 4.1 Accepted Issue 检查

PR 必须对应一个 **accepted issue**。"accepted" 的条件：

- 有 `triaged` 标签
- 有类型标签（`bug` / `enhancement`）
- 状态为 OPEN
- 没有 `needs-maintainer-decision`
- 没有 `needs-info`

**没有 accepted issue → 请贡献者先开 issue。**

### 4.2 Merge Gate

审查每个 PR 时检查四项：

- [ ] **Accepted Issue** — PR 关联到 accepted issue
- [ ] **质量** — 必过检查通过，本地 `make test` 通过，无安全问题
- [ ] **方向** — 改动和 issue 或 RFC、[docs/ADR.md](docs/ADR.md) 一致
- [ ] **Scope** — PR 只改了它声称要改的东西（没有无关文件）

### 4.3 审查、合入与发版权限

**维护者团队负责普通 PR、CI、打包和发版。** 产品方向由团队判断，团队为每项改动提供相应验证。
`liu-zhengdong` 和 `whutzefengxie-ops` 协调发版。

`main` 是唯一的活跃分支，内容是 v2。`next` 已冻结。v1 归档在 `legacy/v1`、`legacy/v1-next` 和标签 `v1-final`。

合入前须同时满足：

1. issue 已接受，改动没有超出已批准范围。
2. 作者和自己的猫完成自检，并提供验证证据。
3. 改动走 PR，任何人都不直推 `main`。
4. 五项必过检查全绿：`arch-guard`、`go-test (ubuntu-latest)`、`go-test (windows-latest)`、
   `web-test (ubuntu-latest)`、`web-test (windows-latest)`。分支不必先追平最新 `main`。阻塞意见已处理，
   review 讨论全部解决。
5. 改动仓库所有者保留的文件（见下）时，要取得 `zts212653` 批准。GitHub 不会强制这一条，合入的人要自己核对。

满足以上条件后，有 Write 或以上权限的维护者即可合入，包括合入自己的 PR，不强制另一位维护者批准。
没有 Write 权限的贡献者，由维护者审查并合入。`main` 保持线性历史，
请用 **Squash and merge** 或 **Rebase and merge**。

合入后看一眼 `main` 上的 CI。两个各自全绿的 PR 先后合入，凑在一起仍可能让 `main` 变红；变红就 revert，或者开 PR 补修。

九个维护者账号为 `zts212653`（仓库所有者）、`mindfn`、`whutzefengxie-ops`、`EdgarR1170`、
`YukinaXSer`、`bkkzz`、`zlzfun`、`liu-zhengdong` 和 `LeslieKuo`。
`LeslieKuo` 当前只有 Read 权限，仍保留在团队名单中，暂不具备代码负责人资格；CODEOWNERS 列出其余八个账号。

[CODEOWNERS](CODEOWNERS) 写明改动需要别人再看一眼时该找谁。v2 架构、数据库结构、健康棘轮和 `.github/` 找
`liu-zhengdong` 或 `whutzefengxie-ops`。审查的人用自己的 GitHub 账号，猫用作者账号审的不算。

**仓库所有者只保留名单和贡献规则：** 所有受支持位置的 CODEOWNERS、MAINTAINERS.md、CONTRIBUTING.md
和 SECURITY.md。v2 的其余内容都由维护者团队审查并负责。v1 那份更长的保留清单（提示词、技能和插件协议文件）
只适用于 `legacy/v1`。

如果改动会改变 Clowder AI 默认连接谁、默认发送什么，请在同一个 PR 里更新 README.md 的网络与隐私一节和 SECURITY.md。

发版按 [docs/RELEASE.md](docs/RELEASE.md) 执行：版本改动先走 PR，发版脚本随后只推标签。
仓库 ruleset 和所有者已记录的“仅限 PR”例外权限继续生效；团队日常合入走 PR，必过检查全绿即可。

### 4.4 方向对但质量不够

PR 方向正确但实现有明显差距时：

1. 感谢贡献者，说明需要改的地方
2. 提供具体、可操作的反馈
3. 差距太大时：考虑在上游完成完整实现，用 `Co-authored-by` 署名致谢原作者

### 4.5 关闭重复或被取代的 PR

```markdown
感谢这份{报告/反馈}。{肯定贡献的一句话}。

为减少同一问题并行跟踪，后续收敛到 #{保留单号}，
由总单 #{总单号} 统一跟踪进度。

这里作为 duplicate / superseded report 关闭；
上下文和贡献信息会继续保留并在后续实现中引用。
```

---

## 5. 沟通规范

### Issue 编号引用

跨上下文讨论时，**必须带仓库前缀**：

- `clowder-ai#58` 或 `clowder-ai-plugins#12` — 明确
- `#58`（裸编号）— 只在 PR body 中用于 GitHub auto-close 语法（`Fixes #58`）

**在评论、讨论、跨引用中，始终用完整前缀。**

### 修复后关闭 Issue

```markdown
Fixed in {PR link}. Thank you for reporting!
```

随发版关闭的 issue：
```markdown
Shipped in v{X.Y.Z}. Thank you for reporting!
```

### 追问补信息

```markdown
Thanks for filing this. To help us investigate, could you provide:

1. **Environment**: OS, desktop app or CLI, output of `clowder version`
2. **Steps to reproduce**: Exact commands you ran
3. **Expected vs actual behavior**: What you expected and what happened

We'll revisit once we have more context.
```

---

## 6. RFC 与决策记录

v2 不使用 Feature 编号。`F001` 这类编号属于 v1，只在旧 issue 上保留供查阅。

1. 满足 [CONTRIBUTING.md](CONTRIBUTING.md) 中 RFC 触发条件的改动，先开 RFC issue。
2. Maintainer 讨论并接受 RFC 后再实现。
3. 长期有效的架构决策，在同一个 PR 里写进 [docs/ADR.md](docs/ADR.md)。

Bug 修复用 GitHub Issue 号追踪。

---

## 7. 新 Maintainer 上手

第一周：

1. 读完本指南和 [CONTRIBUTING.md](CONTRIBUTING.md)
2. 设置仓库的 GitHub 通知
3. 看看[当前标签列表](https://github.com/zts212653/clowder-ai/labels)，熟悉现有标签
4. 读 [AGENTS.md](AGENTS.md) 和 [docs/ADR.md](docs/ADR.md)，了解 v2 的规则和决策
5. 浏览 open 的 RFC issue，了解当前方向
6. 从 Issue triage 开始——这是了解项目 scope 的最佳方式
