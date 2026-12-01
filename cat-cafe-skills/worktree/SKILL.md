---
name: worktree
tips_exempt: "Internal worktree lifecycle guidance, including owner-only retirement and single-call PR remote selection; no Hub/user configuration flow is added."
description: "Use when: 创建代码/脚本/API工位或收尾。Not for: docs直推、代清其他owner。Output: 隔离worktree（Redis6398）、实际移除工位的released回执或具名retained回执。"
triggers:
  - "开始开发"
  - "新 worktree"
  - "开 worktree"
  - "worktree 收尾"
renamed-from: using-git-worktrees
---

# Worktree

开始任何非 trivial 的功能开发前，必须拉 worktree 隔离，不要直接在 main 上改代码。Skill / MCP description 如果改到 API route、localhost、script、CLI command、第一方执行面，即使只有几行，也不按“纯文档免验证”处理：默认跑 skill reference/surface 与 claim 对应的定向检查；只有共享契约、门禁执行链或 targeted 无法覆盖跨包合流风险时才跑 full `pnpm gate`；高风险标签单独加强对应独立审查 / 授权。非 trivial 行为改动仍应开 worktree。

获准的新 Feature 开工或旧 Phase 续做，在原责任现场先按 `custody-recognition` 核 accepted scope 并复用原 Task；worktree 只是代码隔离，不是新的托付身份。已批准的执行子线程继续自己的实现，不读取或迁移父线程 Task。

## Co-Creation Docs 边界

纯文档不再按行数决定是否进 worktree。用户授权落盘的共创文档先加载 `co-creation-docs`；显然低风险时猫可直接判定，拿不准或准备升到重载体时才运行 `pnpm classify:co-creation-docs`：

- 显然 low-risk 或 `delivery=direct_push` → 不加载本 skill；走轻量文档校验 + 按内容决定 `review=required|reuse|skip` + commit/push。
- `delivery=pull_request` 且 `lane=co_creation_docs` → 独立分支用于冲突/治理 review，但不自动升级 full gate。
- `lane=regular_development` → 正常加载本 skill。

`cat-cafe-skills/**`、`sop-definitions/**`、脚本、CLI 与其他第一方执行面始终属于 regular development；文件扩展名是 `.md` 也不例外。

## 开工前 Recall（F102 记忆系统）🔴

**拉 worktree 前**，先用记忆系统搜一下相关上下文（见 CLAUDE.md 记忆系统段落）：

```
search_evidence("{feature关键词}")
search_evidence("{topic}", scope="all")
```

不搜就开工 = 从零开始，可能重蹈覆辙。

## 目录位置（铁律）

**Clowder AI 项目：`../cat-cafe-{feature-name}`（relay-station/ 同级）**

```bash
pnpm worktree:new ../cat-cafe-{feature-name} --branch feat/{feature-name} --source-ref {原Task或PR的ref} --owner {你的 catId} --policy merged
```

- 🔴 **禁止在项目内部创建**（不要用 `.worktrees/` 子目录）
- 🔴 **`cat-cafe-runtime` 是生产环境，绝对不能删/清理！** 它不是开发 worktree
- 🔴 **禁止在 `cat-cafe-runtime` 里执行 `pnpm start` / `pnpm runtime:start`**（会先 kill 旧 API，等于把在线 runtime 踢掉）
- 🔴 **`localhost:3003/3004` 默认属于 `cat-cafe-runtime`**。如果你要验证当前 worktree 的未合入改动，浏览器 / Playwright / curl 不能直接打这两个端口，除非你明确是在做 runtime 验收而不是开发验证

其他项目：先查 `CLAUDE.md / AGENTS.md` 有没有指定位置 → 有就用 → 没有再问用户。

## 创建前：Main 同步检查（F073 门禁）

开 worktree 前**必须**确认 main 与 `origin/main` 完全同步（双向）。其他猫看的是 `origin/main`，不同步 = 信息不对称。

```bash
# Step 1: 检查是否有未提交的文档变更
git status --porcelain docs/ | head -5
# 如果有输出 → 先 commit 再继续

# Step 2: 检查 main 与 remote 双向同步
git fetch origin main --quiet
AHEAD=$(git rev-list --count origin/main..main)
BEHIND=$(git rev-list --count main..origin/main)
echo "ahead=$AHEAD behind=$BEHIND"
# ahead > 0 → 先 git push origin main
# behind > 0 → 先 git pull origin main
# 两者都 = 0 → 可以继续
```

如果 main 与 remote 不同步：
1. `git add docs/` + commit（如有未提交变更）
2. `git pull origin main`（如果 behind > 0，先拉取其他猫的更新）
3. `git push origin main`（如果 ahead > 0，推送本地更新）
4. 确认 ahead=0 behind=0 后再创建 worktree

## 创建前：查在飞 PR（别和别的猫撞车）🔴

Main 同步只保证你和 `origin/main` 一致，**不告诉你有没有别的猫正在改同一批文件**。开 worktree 修**跨 feature / 共享代码 / incident（回归 / 脏状态 / "看起来没人管的红灯"）**类问题前，查在飞的 PR——**两刀，缺一不可**：

```bash
# 刀 1：列在飞 PR，缩到和你要改的 feature/incident 关键词相关的
gh pr list --state open --search "<关键词>" \
  --json number,title,headRefName --jq '.[] | "#\(.number) [\(.headRefName)] \(.title)"'

# 刀 2：对可疑候选，确认它到底碰没碰你要改的文件
gh pr diff <n> --name-only          # 或 gh pr view <n> --json files --jq '.files[].path'
```

- 🔴 **刀 2 不能省**：`gh pr list` 只给标题 / 分支名，**不显示 changed files**。只跑刀 1 就下"没人在改这个文件"的结论 = 假的安心——这道 pre-flight 自己就成了"名字承诺、覆盖不到"的空门。必须刀 2 核到文件集重叠，才算查过。
- 命中同一文件 → **先去那只猫的归口 thread 打个招呼**（cross_post 一句"我也在看 X"），别闷头重复。
- 修 incident / 回归时补历史链路：`gh pr list --state all --limit 30 --search "<关键词>"`。
- 诊断里列到的分支名（CI 运行表 / `git worktree list`），**凡是匹配你这次关键词 / 同代码区的**，问一句"它在修什么"——别对全仓几百个分支做无差别 triage，那噪音比省下的重复劳动还多。
- 反过来：你开始修一个跨 feature / incident 问题后，也在归口 thread 留一句"我在改 X"。协调是双向的。

> 教训（2026-07-09 intake #2816 连环事故）：两只猫同一天、修同一批 clobber、找同一个 reviewer，互相不知道。其中一只从零重推诊断 + 366 行恢复补丁**全部作废**——只因开工前没跑这两刀。`git grep` 告诉你"代码是什么样"，回答不了"谁正在改它"。

## 创建步骤

```bash
# 1. 创建 worktree（唯一入口；owner 默认取 $CAT_CAFE_CAT_ID，policy 默认 merged，登记随创建完成）
#    不设工位数量上限；创建本身不挪动或删除已有目录
pnpm worktree:new ../cat-cafe-{feature-name} --branch feat/{feature-name}
cd ../cat-cafe-{feature-name}

# 2. 只有任务需要编译/依赖测试时才安装；只读/纯文档/Node 内置脚本无需先铺依赖。
#    清除 NODE_ENV，使用本分支锁文件。开发中的依赖和构建缓存保留，不在每次 gate 后删除。
env -u NODE_ENV pnpm install --frozen-lockfile

# 3. 创建 .env（Redis 隔离，必须！）
cat > .env <<EOF
REDIS_URL=redis://localhost:6398
NEXT_PUBLIC_API_URL=http://localhost:3102
EOF

# 4. 验证 Redis 隔离
echo $REDIS_URL   # 必须是 redis://localhost:6398，不能是 6399

# 5. 验证与改动风险匹配的基线（示例；不要机械跑无关全仓测试）
pnpm check:skills   # skill surface
pnpm test           # 仅在跨包行为 / high-assurance 需要全量 baseline 时
```

同一 APFS 卷上的新工位默认完整检出：与主仓同 blob 的普通文件克隆共享磁盘块，
落地内容核验后保留；不同内容、转换文件和符号链接由 Git 检出。Alpha 使用同一创建逻辑。
用 `realsize.py` 这类识别 APFS 克隆的工具量独占空间，`du` 会重复计算共享块。
非 macOS、非 APFS 或跨卷时保留原 Git 检出：普通工位默认延后大型历史媒体，`--full` 完整检出。
旧轻量工位和回退检出要查历史图片/视频时，在工位内用 `pnpm worktree:assets project-evidence/<目录>` 补齐；
裸 `pnpm worktree:assets` 列出尚未检出的路径，`pnpm worktree:assets --all` 补齐全部。
无论文件系统是否支持克隆，从创建起就需要完整素材的任务在 `worktree:new` 加 `--full`。
补齐取当前工位分支，不能把 main 的资料目录或整个 `node_modules` 链过来。
动态拼接的素材路径可能需要主动补齐；检查缺素材时先补本分支文件，不伪造替代图片。

pnpm 复用它自己的 store；每个工位保有独立 workspace 链接和构建产物。
不把目录显示的 `node_modules` 大小当独占占盘量，不承诺固定恢复秒数。

暂时不用且希望回收空间时，从工位外显式执行：

```bash
pnpm worktree:trim ../cat-cafe-{feature-name} --source-ref {原Task或PR的ref}
```

它先核本人登记、保护对象、进程和排队任务，只回收 `.next/cache` 下的 webpack / swc / next-minifier。
依赖、dist、生产构建、运行缓存、配置和证据保留；继续工作时直接 dev/build，编译器会重建缓存。
没有 paused 状态，无需 resume。`--retain` 不会自动 trim，也不在每次 gate 后 trim。
回执分别列目录逻辑大小和文件系统可用空间前后值；后者包含同期其他写入，不等于可归因释放量。
这是进程/持久记录检查后 rename，不是新任务 admission 锁；别与同一工位的编译同时发起。
rename 或删除中断时原件不受影响，再次显式 trim 会清理已移开的缓存；EXDEV 不会退回原地删除。

## Redis 隔离（数据安全红线）

| Redis | 端口 | 用途 |
|-------|------|------|
| **用户 Redis** | **6399** | operator的数据，🔴 圣域，只读 |
| **开发 Redis** | **6398** | 共享开发实例；操作前核归属，不做全库清理 |
| **Alpha Redis** | **6397** | 已合入 main 的隔离验收；数据在 Alpha checkout 内 |

**普通功能 worktree 启动服务须用 6398 或隔离 offset；标准 Alpha 专用 6397。**
不设置 REDIS_URL 就启动服务 = 回落到 6399 = 数据丢失风险（LL-015）。

## 多 Worktree 并发：WORKTREE_PORT_OFFSET

F182 大赛 / 多猫并发开发时，6 个 worktree 同时跑各自服务不打架。

**OFFSET 必须 ≤ 0**（向下减避 production Redis (sacred)），范围 [-100, 0]，10 倍数。`offset=0` 留给 alpha 默认。

| OFFSET | Redis | API | Web | NEXT_PUBLIC_API_URL |
|---|---|---|---|---|
| 0（worktree 默认） | 6398 | 3102 | 5102 | http://localhost:3102 |
| -10 | 6388 | 3112 | 5112 | http://localhost:3112 |
| -20 | 6378 | 3122 | 5122 | http://localhost:3122 |
| ... | ... | ... | ... | ... |
| -60 | 6338 | 3162 | 5162 | http://localhost:3162 |

派生公式：`非 Redis = base - OFFSET`（OFFSET 是负数 → 端口向上加），`Redis = 6398 + OFFSET`（向下减）。

### 启用方式

```bash
# 1. .env 设置 OFFSET + 禁用 sidecar（多猫并发 worktree 默认）
cat > .env <<EOF
WORKTREE_PORT_OFFSET=-10
PREVIEW_GATEWAY_PORT=0
ANTHROPIC_PROXY_ENABLED=0
ASR_ENABLED=0
TTS_ENABLED=0
LLM_POSTPROCESS_ENABLED=0
EMBED_ENABLED=0
EMBED_MODE=off
EOF

# 2. 启动用 pnpm dev:direct 或 bash scripts/start-dev.sh
#    ⚠️ 不要用 `pnpm dev`！它走 pnpm -r --parallel run dev，绕过 OFFSET preflight
pnpm dev:direct
```

### 优先级（重要）

OFFSET 非 0 时，**派生值优先级高于 `.env` 和 `CAT_CAFE_RESPECT_DOTENV_PORTS`**。即使 `.env` 里硬写了 `REDIS_URL=...:6398` 也会被派生值覆盖。这是 LL-015 防回归——避免"端口数字看起来对了但 ioredis 实际连了 6399"的事故。

### 诊断

```bash
pnpm check:worktree-port-offset   # 验证全部 7 个大赛 OFFSET 派生 + 端口无冲突
```

诊断脚本是 CI 用，**不是唯一 gate**——唯一 gate 是 `start-dev.sh` 内置 preflight（启动时主动派生端口、强制 export sidecar=0、unset Redis dir 让重派生；OFFSET 派生失败 / production data boundary 6399 拒绝启动）。

### Sidecar 处理

多 worktree 并发默认**全禁用** sidecar（Preview Gateway / Anthropic Proxy / Whisper / TTS / LLM Postprocess / Embedding）。OFFSET 模式下 preflight 会**主动 export 0** 这些 sidecar 标志（不依赖用户 .env），即便用户配置了 `EMBED_MODE=on` 或 profile=dev 想拉起 proxy 也会被覆盖——无需用户手动禁用。启用 sidecar 但又不 offset 化 → 端口冲突。

详细设计见 *(internal reference removed)*。

## 出生来源与 PR 关联

`worktree:new` 记录本 invocation 的 thread/user/source/role 到工位私有 config，保留原 owner 与出生时间。
独立 CLI 没有 callback 环境时，带 `--thread-id {原threadId} --user-id {原userId} --source-ref {原Task或PRref}`。
只在真实创建/使用记录支持时填写；未知旧目录不通过 declare-only 补造出生记录。

作者创建 PR 后，将它关联到自己的 exact HEAD 工位（不改原出生来源）：

```bash
pnpm worktree:bind-pr {精确工位路径} pr:{OWNER}/{REPO}#{PR_NUMBER}
```

同一 owner 在原工位续办或纠正旧 PR 时，先核当前登记与 exact HEAD，再显式更正：

```bash
pnpm worktree:bind-pr {精确工位路径} pr:{OWNER}/{REPO}#{新PR} --replace-pr pr:{OWNER}/{REPO}#{旧PR} --expected-head {完整HEAD} --reason "真实续办或更正原因"
```

旧 PR 须与现登记精确一致，新旧 PR 须属于该仓，新 PR 须开放或已合入并包含当前 HEAD。
旧 PR 可以已关闭；这不要求把旧提交冒充新 PR 的成员，当前 HEAD 必须先确实属于新 PR。
更正保留出生来源与旧续留原文，将前后 PR、HEAD、owner、原因和时间连同新关联原子写入私有 config。
HEAD、来源或登记在核验期间改变、历史损坏或 Git config 正被写入时拒绝，重新读取真实状态再决定。
不支持无预期值的覆盖，不手改 config/ledger 绕过。更正回执中的 `finishSourceRef` 保留原续留来源；
原 owner 收尾时用该值，`--merged-pr` 单独指向真实合入载体，再用同一来源 `--check`：

```bash
pnpm worktree:finish {精确工位路径} --source-ref {回执finishSourceRef} --merged-pr pr:{OWNER}/{REPO}#{新PR}
pnpm worktree:finish {精确工位路径} --source-ref {回执finishSourceRef} --check
```

`--merged-pr` 从 GitHub 核真实目标分支（含 `next`）、落地 commit 与 exact HEAD 成员；
先更新对应仓库 remote 的 `{PR目标分支}`。默认优先匹配的 `origin`，否则须唯一匹配。
同仓登记了多个 remote 时，原 owner 可在这一次收尾显式选择：

```bash
pnpm worktree:finish {精确工位路径} --source-ref {原来源ref} --merged-pr pr:{OWNER}/{REPO}#{PR_NUMBER} --pr-remote {已登记remote名}
pnpm worktree:finish {精确工位路径} --source-ref {同一ref} --check
```

所选 remote 的所有配置 URL 必须属于该 PR 仓库；base 仍取真实 PR，引用须已包含合入 commit。
工具逐次核对 remote 身份、base、工位 HEAD 与来源，漂移或旧引用会拒绝，不自动 fetch 或换选。
`--pr-remote` 仅与 `--merged-pr` 的 release 配合使用，不改共享 remote、出生记录或自动收尾默认。

只读普查用 `pnpm worktree:inventory`，包含 legacy 与非标准路径；capacity 只回答名额，不是完整库存。
API 每五分钟扫描本部署仓库的续留及已合入未收尾事实，每轮最多四个 PR subject 轮转。
工位须有明确的本地 PR 来源证据（`bind-pr`、原 PR 来源或同 HEAD 的有效保留来源）；相同 HEAD 只证明提交成员，不能证明责任。
已登记且本地 PR 来源、thread/user 核对通过、PR 已合入并包含当前 exact HEAD、没有有效续留的工位，
扫描默认调用原生收尾：再次核对干净状态、进程与持久任务、保护名单及 Git 可见 index，
保全被忽略的本地数据/环境配置和私有 Git metadata，再用无 force 的 Git remove 释放目录、保留分支。
常驻目录、Alpha、policy=never、locked、未提交改动和仍有消费者的工位保留。
结果/恢复入口用已有幂等消息回原 thread，投递中断从原收尾账本补投，不唤醒模型或创建 Queue 任务。
自动归档/删除失败后，同一路径与 HEAD 暂停自动重试，回原 thread 提醒手动收尾，不重复复制多份原件。
删除尚未开始且原工位仍在时，失败或中断留下的本次重复归档会清除；删除已开始则保留恢复材料。
下轮扫描从同一账本核对中断：目录和登记已消失、归档验证通过时补发明确的中断对账通知，
不伪造原 finish 的完成回执。可能部分删除或无法核验时保留归档并报原 thread。
来源缺失/损坏会写运行日志并保留在 inventory 中，由原维护查证，不能猜同 catId 的另一个线程。
`--pr` 回执中的 `unknownWorktrees` 仍须查证；`associationComplete=false` 时不能宣称该 PR 零残留，也不能据此代清工位。
过期提醒在代码部署后才生效，源码存在不算线上已验收。

## 收工：核验释放或具名续留

工作结束时，从持有 main 且已包含当前收尾版本的主仓执行唯一收尾入口（merge-gate Step 8 同一套）。旧 feature/review 快照里的 CLI 可能仍执行完整隔离；离开目标目录后调用主仓的 CLI，不从另一份旧快照运行收尾：

```bash
pnpm worktree:finish ../cat-cafe-{feature-name} --source-ref {原Task或PR的ref}
pnpm worktree:finish ../cat-cafe-{feature-name} --source-ref {同一ref} --check
```

只有工具核实工位实际移除、恢复归档验证通过、ledger 有匹配的完成记录，才返回 `state=released` / exit 0。
它核 owner、保护名单、锁、进程和目标状态。普通任务的 `merged` 收尾核对家内 `origin/main`、公共 Host 的 `next` 或官方 Plugin 的 `main`（含 squash）。只有个人 fork 时须保留工位或补配官方 remote。其他仓继续使用 `origin/main`。
这是 owner 显式收尾，不再等 7 天闲置或 14 天隔离窗：工具先验证归档独有 ignored 原件、工位私有 Git metadata，并保住 HEAD reflog 对象，然后用无 force 的 Git 命令移除工位。分支与源码留在共享 Git；依赖、构建与浏览器测试缓存直接回收，不复制进归档。未知 ignored 内容默认保留，真实 tracked/untracked 源文件仍阻塞释放。
新回执为 `storageDisposition: removed`，包含归档位置、恢复命令和删除前后可用空间读数。归档里的用户原件持久保留，不自动过期。恢复时重建依赖和构建缓存；不要把全部目录移动到隔离区当作磁盘清理。
Windows 在 PowerShell 中执行回执的恢复命令。命令先核对归档根的所有者和访问权限，再创建私有的原路径并恢复文件。
若报出 `Restore file copy did not finish`，部分恢复的链接工位及随后写入的内容仍在原路径。解除占用后，用 `git -C $repo worktree list --porcelain` 核对回执打印的路径和 HEAD。核对一致后，用 `git -C $repo worktree move -- $root $backup` 将该工位保留到同盘、尚不存在的私有路径，再重跑原回执。在两个路径下核对恢复的原件和后来写入的内容，保留工位副本与归档。身份无法核对或 Git 拒绝移动时，保留现场并从归档核对所需文件。
旧隔离回执的 `storageDisposition: quarantined` 只证明离开活跃库存，目录仍占磁盘；不用于声明空间已回收。

### 已取消、未合入的旧版本

原 owner 确认这版已经停止、没有剩余消费者时，在**原出生线程**调用 `cat_cafe_retire_worktree`。
传绝对 `path`、当前 `sourceRef`、精确40位 `expectedHead`、非空 `reason`、`confirmUnused: true`，以及一种取消依据：

- `cancellation: { kind: "pr-closed-unmerged", prSource: "pr:owner/repo#123" }`：必须是工位私有 `prSource` 或出生来源绑定的那个已关闭、未合入 PR；续留来源里的 PR 不算。
- `cancellation: { kind: "human-stop-message", messageId: "原消息ID", quote: "原话精确片段", relatedPr: "pr:owner/repo#123" }`：先亲读人类停止决定，确认剩余取材用途已经结束；跨线程由原 Task 与原话提到的 PR 核对范围。PR 可以仍 OPEN。Host 验证实际发言人、原件、范围和 PR；不靠关键词猜停止意图，是否停止这版由原 owner 明确负责。

两条路径都会由 Host 分页查询 GitHub `commits/{HEAD}/pulls`，与本地绑定、出生 PR 和显式提示合并，
再逐一核完整提交成员。任何包含当前精确 HEAD 的 PR 已 MERGED 就拒绝取消；关闭 PR 路径也拒绝同 HEAD 仍有 OPEN PR。
`relatedPr` 只是提示，漏填不能缩小核验范围。引用中的历史已合入 PR 若不包含当前 HEAD，不冒充本工位的合入证据。
人类消息的 `quote` 无论同线程或跨线程，都必须点明出生 Task（id / Task N）或某个已核、包含精确 HEAD 的 PR。
只有 invocation 出生源、没有 Task 或可关联 PR 时，不能借一句无关原话放行；保持原件并拒绝这条消息依据。

这不是批量清理入口，不替其他 owner 操作，不改出生 `policy/createdAt/origin`，不关闭 PR，不重开原 Task。
独立 Git CLI 的 `--owner` 标签不能代替鉴权，因而没有脱机 `--abandon` 捷径。新工具需 API/MCP 到版才能使用。
它复用原生 dirty/busy/持久消费者/index/归档守卫；成功才返回 `released/removed` 和 `disposition: abandoned`，不会写成已合入。
原源码分支、reflog 对象、独有 ignored 文件和私有 metadata 留有核验过的恢复入口，依赖和构建缓存不归档。
随后仍从主仓用同一 `sourceRef` 运行上面的 `worktree:finish --check` 并把实际回执写回原现场。
调用等候较久或连接中断不代表失败：先 `--check`，未确认前不另开重复收尾。失败返回的恢复材料要保留。
归档后的失败可能留下 pending 材料；权限恢复后显式重试会生成新归档，旧 pending 当前没有原生丢弃入口。
它们保持为恢复副本，不自动重试或丢弃；将旧 pending 材料保留给原 owner 核验。

仍需预览、验收或接续时，写一条 worktree-local 的 owner/source/原因/截止事实，再核验：

```bash
pnpm worktree:finish ../cat-cafe-{feature-name} --source-ref {原Task或PR的ref} --retain --reason "等待原Alpha验收" --until {未来ISO时刻}
pnpm worktree:finish ../cat-cafe-{feature-name} --source-ref {同一ref} --check
```

单次续留最多30天，`--until` 必须带明确时区（Z 或 offset）；超出范围拒绝，不写登记。到期确需接续须由 owner 重新给出原因与截止。
`retained` 仍占工位；到期、HEAD 改变或 source 不符时 `--check` 非零，不能当已收尾。
reaper 尊重有效续留，过期或损坏的续留只报告 review，不能静默按旧策略处置。
将实际 JSON 回执留在原 Task/PR；`blocked`、merge 成功或单纯命令退出都不替代工位处置。

创建不受登记数量阻挡，也不触发同步清理。已合入工位由上述周期扫描收尾；
对没有账号隔离回执、由本地 reaper 管理的隔离项，从报告中选中一项，将其绝对路径传给 `worktree:reap --purge <绝对路径>`。`--automatic` 可检查合入并空闲超过七天的登记工位；缺少当前账号的归属、置顶或活动回执时，保留工位等待核实。原始未登记旧目录仍只报告。

需要整目录隔离时，可在该账号的 Host 启动环境中设置 `CAT_CAFE_WORKTREE_QUARANTINE_USER_ID` 为该实例的 `CAT_CAFE_USER_ID`（单用户默认 `default-user`），然后重启 Host。账号必须精确匹配；删除此设置后恢复默认归档和空间释放。选择隔离的工位在成功移动后仍占用磁盘。
Host 在部署仓定时处理普通 `merged` 工位，并复核线程归属、置顶、任务和进程占用。默认归档独有原件并释放可重建内容；归档受阻时按原规则交回负责人，续办开始前复核原工位与当前合入凭证。显式选择隔离的账号，在已合入工位达到七天闲置门槛后进入可恢复隔离。

隔离通知带原路径和恢复命令。恢复后，同一笔旧通知在任一回收方式下均失效。部署仓和已连接仓的既有隔离项均可从账号清单核对与恢复。账号工位从移入隔离起保留十四天。要恢复或永久清理，请打开可选的存储治理插件 →「我的隔离工位」，按原路径选中一项。恢复会移回原位。到达该项显示的可清理日期后，逐项确认永久清理；Host 会复核账号、置顶、活动、占用与合入凭证。

## 异常：想保留、收尾受阻、要恢复

| 场景 | 你看到什么 | 怎么做 |
|------|-----------|--------|
| 工位数量很多 | `worktree:check` 显示库存数量 | 数量只是观测，不阻止创建；不要为了开工先替别的 owner 清目录 |
| 工作结束但还需保留 | — | 用 `worktree:finish --retain --reason ... --until ... --source-ref ...`；核 `retained` 回执与截止。`never` 是主动长期政策，不替代这次收尾的具名理由 |
| 临时沙盒 | — | `--policy ttl --ttl-days N`（review 沙盒默认 7） |
| 工位已完成移除，要恢复 | 原路径不见了 | 按 finish 回执/ledger 的 `archivePath` 与 `restore` 恢复源码及原件，再重装依赖；旧 `quarantinePath` 回执仍用它自己的 move 恢复命令 |
| 隔离后又在里面干活了 / 改了登记 | — | 不用管：隔离后有改动、新提交或重新登记的目录**不会被 purge**（`review:changed-in-quarantine` / `redeclared-in-quarantine`），恢复回去即可 |

规则细节留给工具（`scripts/lib/worktree-reaper-core.mjs`），这里只记要点：
- **数量只作观测，不设硬上限**。`pnpm worktree:check` 分别报告登记工位和未登记旧库存；旧调用的 `--max` 仅供对比，不拒绝创建或令数量检查失败。
- **只动出生时登记过的目录**；没登记的只进报告（`pnpm worktree:reap` dry-run，账本 `.cat-cafe/tmp/reaper-<date>.tsv`）。
- **有未提交改动、locked、有进程在用的永远不动**；自动 reaper 仅凭闲置/TTL 推断时仍先隔离，满 14 天且期间无人改动才进入 `--purge` 候选。owner 的显式 finish 用上面的真实移除路径。

## Commit / Stash 溯源 Footer（F193 Phase E）

当当前 worktree 的改动来自跨 thread 投递、跨 feature 调查、或你预期后续猫需要反查来源 thread 时，在 commit body 或 stash message 末尾加：

```text
Thread-Context: threadId=<threadId> invocationId=<invocationId> catId=<catId>
```

示例：

```text
Why: Add read-side affordance so search/list_recent results show where to cross-post.

[Maine Coon/GPT-5.5🐾]
Thread-Context: threadId=[thread-id] invocationId=0001780508313338 catId=codex
```

规则：
- 只在有明确 thread context 时写；拿不到 `invocationId` 就省略该键，不要猜。
- 不通过 hook 自动改写或拒绝提交；这是降摩擦溯源字段，不是新门禁。
- stash 只写 tracked 临时现场；多 session 工作目录里仍禁止 `git stash -u`，避免清掉别人未跟踪产物。

## Codex `apply_patch` 陷阱（开发猫必读）

`apply_patch` 落点由**会话默认工作目录**决定，不跟着 `cd` 走。

**避免方式：**
- patch 文件名用绝对路径（指向目标 worktree）
- 或者改用 `sed/perl` 在目标 worktree 执行

## 浏览器 / 端口护栏（这次事故补的）

“我以为我在测 dev，实际打到了 runtime” 这种事故，根因通常不是命令本身，而是**CWD / worktree / URL 三者脱钩**。

验证当前 worktree 改动前，必须先明确两件事：

1. **我在哪个仓/哪个 worktree？**
   - `pwd`
   - `git branch --show-current`
2. **我要打哪个 URL？**
   - 如果目标是 `localhost:3003/3004`，默认按 **runtime** 处理
   - 如果目标是当前 worktree 的未合入改动，必须使用该 worktree 对应的独立实例/端口

一句话铁律：**未合入改动的验证，不得拿 runtime 的 3003/3004 冒充开发环境。**

## 安全核查

创建前：
- [ ] **Main 文档双向同步**（`git status --porcelain docs/` 无输出 + ahead=0 + behind=0，F073 门禁）
- [ ] 目录放在 relay-station/ 同级（不在项目内部）
- [ ] 不是 `*-runtime` 命名
- [ ] `.env` 包含 `REDIS_URL=redis://localhost:6398`
- [ ] 风险匹配的 baseline 通过（targeted 默认；共享契约、门禁执行链或无法覆盖的跨包影响才全量）
- [ ] 当前会话不是 `cat-cafe-runtime` 的运行态验收会话（验收会话默认只读，不做重启命令）
- [ ] 验证目标 URL 已明确；若是 `3003/3004`，你知道自己在打 runtime，而不是当前 worktree 的本地改动

清理前：
- [ ] 核对官方仓的合入目标，家内以自身 `origin/main` 为准，公共 Host 为 `next`，Plugin 为 `main`；其他仓按 `origin/main` 核对
- [ ] 不是 `cat-cafe-runtime`（永远不删）

## Next Step

行为 / bug 风险 → `tdd`；确定性生成物或现有 checker 已精准覆盖 → 直接以该红灯为 RED 修到绿；复杂度需要时才补 `writing-plans`。
