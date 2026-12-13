# 银线 / 谱谱 成员权限对齐 — 激活步骤

日期：2026-12-12
来源：operator 拍板（thread `0001797083851840-000123-bf59725e`）——银线（Qoder）与谱谱（ZCode）不再保留受控边界，工具面与家庭 MCP 跟普通成员一致。
相关代码：`fix/qoder-zcode-member-parity`（本文件所在分支）。

## 代码已做的部分

- Qoder 生产工厂固定 `toolAccess:'full'`：`--tools default` + `--dangerously-skip-permissions`；家族 MCP 由共享 resolver 写入 invocation 级 0600 配置；宿主 HOME/PATH/guarded gh/git 凭据沿用；per-cat `--config-dir` 仅隔离模型账号。
- Qoder full 模式保留 `--setting-sources user`：项目/本地 `.qoder/settings.json` 的 SessionStart hook 不会在 init 门之前执行；不影响内置工具、Git/gh 或显式 `--mcp-config` 家族面。
- Qoder MCP 核对分两层：resolver 在同一次成员+项目策略解析里给出“应挂的受管家庭 server 集合”，Qoder 在 spawn 前把它与实际生成结果逐名核对（缺编译入口 → 整体拒绝，不再悄悄少挂一个）；init 门再对每个应挂 server 要求 `connected` 且 `init.tools` 里至少一个 `mcp__<server>__*` 工具。项目 `blockedCats` 明确禁用全部家庭 server 时，应挂集合为空，成员仍以 Shell/文件/Git 正常启动（项目策略，不是坏安装）。
- Hub / `POST /api/cats` 创建 Qoder 成员时，省略 `mcpSupport` 与模板一致按启用处理；显式 `false` 原样保留并写入 `mcpSupportExplicit: true`（不会被默认值冒名成主动关闭）。
- Qoder 普通运行不再把 `toolExecutionPolicy` 记为 `workspace_write`（与 Claude/Codex 普通模式一致；仅只读/受控模式保留显式策略）。
- ZCode `session/new` / `session/load` 携带家庭 MCP。**app-server 必须保留隔离 `HOME`**：CLI 的用户配置与会话库只按 `homedir()` 解析（`$HOME/.zcode/cli/config.json`、`$HOME/.zcode/cli/db/db.sqlite`），`ZCODE_DATA_BASE_DIR` 与 `ZCODE_HOME` 都不参与该解析（`ZCODE_HOME` 在 bundle 里只用于 telemetry device id）。若继承宿主 `HOME`，成员会读到并**真的 spawn** 宿主 `~/.zcode/cli/config.json` 里的桌面 MCP（`computer-use`、`node_repl`），已实测命中——这是权限面泄漏，不是洁癖。
- ZCode 的 Git/gh 宿主凭据改由 PATH shim 提供：`<isolated>/host-home-bin/{git,gh}` 以宿主 `HOME` 执行，因此经 `PATH` 调用时，`includeIf "gitdir:~/..."`、`~/.gitconfig`、自定义 XDG、双全局配置、macOS login keychain 与宿主 shell 一致（hosts.yml 不含 token，token 在 keychain，所以 gh 必须真拿到宿主 HOME）。**真工具在运行期按 shim 实际拿到的 `PATH` 解析，不在准备期烘焙**：注册准备与真正 spawn 可能看到不同 `PATH`（仓库 guarded gh 只在成员 spawn 环境里），后一次准备不得改写正在运行成员的 shim；shim 文件用临时文件 + rename 原子发布，内容相同则不重写，也不写穿既有链接。shim 会把自身目录从 `PATH` 的**所有**位置摘掉再 exec（npm 会前置 `node_modules/.bin`，只摘首位会漏）：宿主 `gh` 本身是 guarded wrapper，它会按 `PATH` 再解析 `gh`，不摘就会无限递归、静默挂死（已复现）。ZCode 生成 shell 快照时把 `PATH` 钉成 spawn 时的 `env.PATH`（`export PATH=...` 是快照最后一行），所以 shim 在工具 shell 内继续生效；`ZCODE_PREINSTALLED_TOOLS_AVAILABLE` 被显式清空，避免 CLI 把自己的工具目录前置插队。宿主 `PATH` 里没有某个工具时，shim 不删除，而是在使用时以 127 明确报错，不把坏 `exec` 目标写进共享文件。
- 旧版写入隔离 HOME 的 Keychains 整目录链接/单文件链接会被清理，只移除精确指向宿主 Keychains 的本仓库链接，外来目录和数据不动。
- 已知边界（有意不覆盖）：`/opt/homebrew/bin/git` 这类绝对路径调用绕过 shim；`ssh` 不在 shim 面内（本仓 remote 全为 https，走 gh credential helper）。
- 模板 `mcpSupport` 已为 true；现有成员存储值不会被代码自动改写。

## 为什么需要激活步骤

两个 Qoder 成员在 Hub 里仍是历史 controlled 配置写入的 `mcpSupport=false`。这个值在当时不是关闭开关（controlled 路径始终挂只读 memory MCP）。新 full 路径若直接接受它，银线会静默丢掉全部家庭工具；代码因此把“无显式来源的 false”识别为旧值并拒绝注册（fail closed），而不是强开或改配置。

Hub 在成员设置「高级接入」里为这类历史成员显示一个**显式选择**：「启用家庭工具」或「确认保持关闭」。只有点了其中一个，保存才会写入 `mcpSupportExplicit: true`；之后 false 才会被当作“用户显式关闭”并正常注册（只是没有家庭 MCP，内置工具不受影响）。**普通编辑（改昵称等）不会写 `mcpSupport`**，因此不会把历史默认值误记成主动关闭。把历史 false 改成 true 不需要来源标记（true 本身即启用），所以下面的开启步骤不依赖保存动作落在哪个 API 版本。

## 激活顺序（operator / 大当家执行）

1. 先在**旧 Hub**（当前运行版本）→ 成员设置里把以下两个成员的「Clowder AI 工具 / MCP」开关打开并保存。旧 Hub 写入的是同一组字段，先做这一步可以避免新 API 启动后成员因 fail closed 暂时缺席：
   - 银线 `qoder`
   - Qwen4-Max `qoder-qwen4-max`
2. 回读确认（任选）：
   - `curl -s http://127.0.0.1:<API_PORT>/api/cats | jq '[.cats[] | select(.id=="qoder" or .id=="qoder-qwen4-max") | {id, mcpSupport, mcpSupportExplicit}]'`，确认两只 `mcpSupport` 均为 `true`（`mcpSupportExplicit` 只为记录来源，true 本身即启用）；
   - 或 Hub 成员页重新打开确认开关为开。
   若仍为 false，重启后的 API 日志会出现
   `[qoder-factory] cat "..." carries the legacy controlled mcpSupport=false ... Cat not registered`
   ——先修这一步再继续。
3. 部署包含本改动的 API + Web 构建（沿用现有部署流程）。
4. 确认谱谱 `zcode` 的 `mcpSupport` 为 `true`（现网已是 true；本改动不改运行配置）。
5. 在隔离环境保存后先读回开关与确认状态，检查成员是否已经注册，并用下一次调用核对实际工具列表。保存会触发成员目录变更监听和注册表同步。若仍沿用旧工具，先检查刷新日志及上述 qoder-factory 拒绝原因。只有确认刷新失败且已获授权时，才由操作人按部署流程重启并复验。
6. 执行真实入口验收（见下）。

> 如果某只 Qoder 确实要关闭家庭 MCP：**不需要先打开权限**。打开该成员设置页 →「高级接入」，点「确认保持关闭」再保存——这次保存会写入 `mcpSupport:false, mcpSupportExplicit:true`。只改昵称等普通编辑**不会**写入 `mcpSupport`，历史默认值不会被误记成主动关闭。也可以直接
> `curl -s -X PATCH http://127.0.0.1:<API_PORT>/api/cats/qoder -H 'X-Cat-Cafe-User: <操作员标识>' -H 'Content-Type: application/json' -d '{"mcpSupport":false}'`
> （缺少 `X-Cat-Cafe-User` 会返回 400 `Identity required`），然后回读
> `curl -s http://127.0.0.1:<API_PORT>/api/cats`，确认该成员 `mcpSupport` 为 `false` 且 `mcpSupportExplicit` 为 `true`。写入后它仍以完整内置工具面注册，只是没有家庭 MCP。不要再依赖历史 false 值。

## 真实入口验收（银线 / 谱谱本人在隔离 checkout）

两只成员各自用自己的真实入口（Qoder `qodercn` / ZCode app-server）跑：

- Shell：执行一条只读命令（如 `pwd`、`git status`）。
- 文件：在隔离 worktree 读一个文件、写一个临时文件并删除。
- Git：`git fetch` / `git ls-remote`（宿主凭据）；再跑一次 `git var GIT_AUTHOR_IDENT`，确认宿主 `includeIf "gitdir:~/..."` 身份在成员环境里同样生效。
- gh：`gh pr list` 或 `gh auth status`（宿主 guarded gh 经 PATH shim 拿到宿主 HOME，login keychain 因此可用）。
- 隔离反证（仅谱谱 / ZCode）：确认成员环境里 `$HOME/.zcode/cli/config.json` **不可达**（`test ! -f "$HOME/.zcode/cli/config.json"`），否则说明 HOME 又漏回宿主。银线 / Qoder **沿用宿主 HOME**（`QODERCN_CONFIG_DIR` 只隔离模型账号），这条检查不适用于它。
- 家庭协作：通过 MCP 调 `cat_cafe_list_tasks` 或 `cat_cafe_post_message`。
- 外部写：按现有授权推测试分支、开测试 PR；明确区分“已实测”与“待验”。

## 本轮明确未做

- 猫没有重启 runtime、没有改 Hub/运行配置、没有强制打开任何成员。
- 没有替银线/谱谱做验收；真实入口读写、推分支和开 PR 仍由两只本人执行。
- Qoder 账号推理能力与远端写没有在无登录探针里推断；以真实成员调用为准。
