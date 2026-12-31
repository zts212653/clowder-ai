# 子系统架构决策与红线（ADR 008–022）

> 底座级架构决策（ADR 001–007）与全仓开发红线见根目录 [AGENTS.md](../AGENTS.md)。
> 修改以下任一子系统前，请按需查阅对应条目，遵守其边界、否决前提与硬约束。

## 目录

- [008：全局作品库（`works` / `clowder work`）](#008全局作品库统一走显式交稿clowder-work与不可变版本快照)
- [009：外部事件统一收件口（`ingress` / `clowder emit`）](#009外部事件统一收件口薄标准契约--同表统一流协议适配外置)
- [010：猫咖原生资源库（`internal/library`）](#010猫咖原生资源库internallibrary--clowder-library文件真源--安全标记块所有权写回)
- [011：猫咖原生浏览器 MCP（`internal/browser`）](#011猫咖原生浏览器-mcpinternalbrowser--内嵌-mv3-扩展--三层自动回收)
- [012：猫咖内置免 Key 联网搜索 MCP（`internal/websearch`）](#012猫咖内置免-key-联网搜索-mcpinternalwebsearch--clowder-mcp-web-search)
- [013：全 CLI 多账号保险库与共享 API 服务商池（`internal/accounts`）](#013全-cli-多账号保险库共享-api-服务商池与成员独立绑号隔离internalaccounts--同页双分区工作台)
- [014：零中断热交接与自重启（`internal/handoff` / `clowder reload`）](#014零中断热交接与自重启internalhandoff--clowder-reload--桌面端旁路排空)
- [015：猫咖原生定时任务调度（`internal/scheduler`）](#015猫咖原生定时任务调度internalscheduler--话题原生承载--分组行主从工作台)
- [016：外部 CLI 插件体系（`internal/plugins`）](#016外部-cli-插件体系internalplugins--声明优先--语言无关-hook--github-topic-自动发现)
- [017a：统一结构化审批底座与常驻收件箱（`approvals`）](#017a统一结构化审批底座与常驻收件箱approvals-单表--侧栏轻抽屉--话题原位审批)
- [017b：持久化话题队列细粒度控制（`queue_entries`）](#017b持久化话题队列细粒度控制sqlite-queue_entries-单真源--底栏胶囊抽屉与分段发送主键)
- [018：主猫日常陪伴、活记忆与主动挂念（`internal/companion`）](#018主猫日常陪伴活记忆与主动挂念internalcompanion-零新表文件真源--右栏双页签检查器)
- [019：成员协作画像（`agents.profile_json`）](#019成员协作画像agentsprofile_json-零新表--成员详情双页签--所见即所得注入)
- [020：猫猫好友跨机互联（`internal/friends`）](#020猫猫好友跨机互联internalfriends-零新表--独立内网薄口--无状态盲转中继--方案-a-独立主从整岛)
- [021：极简单群主端到端加密猫猫群（`internal/friends` + `internal/relay`）](#021极简单群主端到端加密猫猫群中继对话文件密文仓--本地-cat_groupscat_group_members--独立社交双轨整页)
- [022：长期记忆独立数据库](#022长期记忆独立数据库)

---

### 008：全局作品库统一走显式交稿（`clowder work`）与不可变版本快照
为解决长对话中交互原型、图表、报告与媒体成品散落难找的问题，在业务 SQLite 新增 `works` / `work_versions` 两张表并在 `<data>.works/<workId>/v<N>/` 保存不可变文件快照；界面在左栏搜索条下方提供独立「作品」入口（全岛画廊/清单 + 沉浸大预览），同时在话题流附轻量作品卡、话题右栏增「作品」页签。所有成品统一经本机 `clowder work publish` 显式交稿，复用同一 `slug`（或同话题同名文件）自动叠版 `v1 → v2 → v3`。
- **曾考虑的方案**：自动全量扫描消息流、上传附件与代码改动并堆叠独立审阅批注状态机，或将作品融合进首页输入框下方 / 藏入顶栏图标主从栏。因自动全量收录易混入碎截图和零碎源码（与右侧「文件 / 更改」重复）且重型批注过重而否决，入口选定职责最纯粹的左栏独立「作品」台。
- **影响与约束**：人类聊天粘贴的普通截图与代码改动不自动灌入作品库；HTML 作品快照读取一律下发严格 CSP 沙箱响应头，禁止跨路径读取；删除作品同步清理磁盘快照目录。

### 009：外部事件统一收件口（薄标准契约 + 同表统一流，协议适配外置）
对外暴露单一标准 JSON 收件口 `POST /api/v1/ingest/{sourceId}`（独立路径前缀便于反代隔离，每源独立 Token 哈希 + 可选 HMAC-SHA256 验签）与本机直连 loopback 免配置 CLI `clowder emit`（`/api/v1/local/events`）；用 `topics.external_key` 归属话题、`event_receipts` 原子占坑同时实现幂等去重与每小时唤醒限流，消息统一写入 `messages`（`sender_type = 'event'`）并复用现有 `Steer` / 显式触发编排与 SSE 出站流。
- **等待回信**：`clowder emit --source ci --targets codex --wait --timeout 5m "检查构建结果"` 等到协作结束后输出 JSON；未唤醒时直接返回投递回执。超时只结束等待，不取消任务。
- **常驻桥接**：使用同一来源的 Bearer Token 订阅 `GET /api/v1/ingest/{sourceId}/events`，可用 `?requestMessageId=` 限定某次投递。`event: reply` 中 `final:false` 表示进展，`final:true` 的 `status` 为 `complete`、`needs_reply` 或 `error`。处理成功后原样保存 `id`，重连用 `Last-Event-ID` 或 `?after=` 续传；回放依赖原消息和未清理的投递回执（默认 30 天）。本机免配置投递与同名远端来源隔离，切勿把本机接口暴露给反代。
- **曾考虑的方案**：在猫咖宿主内嵌飞书/企微/GitHub 等多厂商协议插件与规则路由树，或引入独立 `events_inbox` 队列表与后台分诊消费循环。因前者导致宿主被第三方 SDK 与复杂路由规则拖垮，后者违反 ADR 001/002 而否决。
- **影响与约束**：不内置第三方 IM SDK；外部事件绝不推进人类已读水位线 `last_read_seq`，且进入 Agent 提示词必须经统一 `<external_event>` 不可信输入边界包裹。主人自建的周期定时任务由 ADR 015 内置轻量调度器承载，不走外部事件不可信沙箱。

### 010：猫咖原生资源库（`internal/library` + `clowder library`），文件真源 + 安全标记块/所有权写回
在数据目录旁建立独立 `<dataDir>/library/`（`library.json` + `instructions.md` + `instruction-sets/*.md` + `skills/` + `backups/`），统一管理本机所有已检测 Agent 的多套指令集、Skills、MCP 服务器与项目级覆盖；界面在左栏「作品」下方提供独立「资源库」整岛工作台，同时通过 `clowder library` CLI 与 `/api/v1/library/*` REST API 暴露全部能力（含 `import-magpie --takeover` 无损接管）。
- **曾考虑的方案**：直接移植 Magpie 7.3 万行的完整 `internal/library`（含社区市场、MCP/Skill 代理路由器与 30+ 冷门端），或在猫咖仅做前端壳子直调本机 `magpie`。前者将使 Clowder-L 体积翻倍并引入重度外部耦合，后者无法脱离 Magpie 独立运行，故按纯 Go 零新依赖复刻核心三件套 + 项目级安全写回。
- **影响与约束**：指令一律以 `<!-- clowder:begin ... -->` / `<!-- clowder:end -->` 标记块增量写回（接管时原地替换旧 `magpie` 块），绝不覆盖用户手写正文；MCP（JSON / 保留式 TOML / DSH YAML Patch）与 Skills 严格依据 `applied` 所有权记录仅增删改猫咖自有条目，修改前自动备份；项目级新建产物全部写入 `.git/info/exclude`（兼容 worktree `commondir`），严禁修改项目 `.gitignore`。

### 011：猫咖原生浏览器 MCP（`internal/browser` + 内嵌 MV3 扩展 + 三层自动回收）
为让所有本机 Agent 免配置复用用户日常 Chrome 登录态并摆脱外部扩展依赖，将固定 RSA 公钥/固定扩展 ID 的纯 JS MV3 扩展通过 `//go:embed` 内嵌进单二进制（一键释放到 `~/Clowder Browser Extension`，Chrome 开发者模式加载免上架）；服务端暴露 loopback + 固定 `Origin` 校验的 WebSocket Relay、Streamable HTTP MCP（`/api/v1/browser/mcp`）与增量无障碍树 Diff，CLI 提供 `clowder mcp browser` stdio 桥与 `clowder browser install/status/clean`。实行所有权硬隔离与三层自动回收（stdio 退出秒收、空闲 3 分钟定时回收、单会话上限 6 页 LRU 淘汰），并配防误伤护栏（拖出 `Clowder` 分组、专注浏览 ≥4 秒或在 Popup 点保留即转交人类所有权，永不误关用户自有标签页）。
- **曾考虑的方案**：上架 Chrome Web Store，或由猫咖拉起独立无头 Chromium/Playwright 进程。因前者引入审核周期与外部账号依赖、后者无法复用用户日常 Chrome 登录态而否决。
- **影响与约束**：WebSocket 与 MCP 端点严格限定本机 loopback，绝不接受未知 `Origin` 连接；Agent 仅允许关闭自己创建的标签页，外置扩展引用用户标签页时一律克隆同 URL 到独立分组内操作。桌面内置浏览器通过无 Origin、实例凭证鉴权的回环连接复用 Relay。模式 A 允许显式引用用户页原地协同，须明确展示操控方与动作，暂停后宿主硬拦截。保留操作解除托管，所有关闭与回收命令均不得关闭用户页。
- macOS 内置端仅使用公开 WKWebView API。宿主地址检查覆盖框架导航、新窗口和导航响应，不保证请求发出前拦截重定向或所有子资源。后端另校验 Host 与请求携带的 Origin，桌面桥另校验实例令牌。快照与交互基于主文档 DOM 和合成事件，控制台仅记录当前文档脚本日志与异常，截图仅支持视口 PNG。文件上传、长截图、网络日志和 Cookie 管理需使用外置 Chrome 扩展。

### 012：猫咖内置免 Key 联网搜索 MCP（`internal/websearch` + `clowder mcp web-search`）
为让所有本机 Agent 无需配置第三方搜索 API Key 即可开箱联网检索与读正文，服务端内置 `web_search` + `web_fetch` 两个 MCP 工具（`/api/v1/web-search/mcp` + `clowder mcp web-search` stdio 桥 + `clowder search` CLI），与 `Clowder Browser` 统一收编进「资源库 → MCP → 猫咖内置 MCP」。搜索按优先级自动调度：优先复用本机 `~/.codex/auth.json` 直调 ChatGPT 后台搜索接口（零模型 token 消耗），失败或未登录时降级到自定义源（SearXNG / Tavily / Brave / Exa / Jina）及免 Key 兜底引擎（Context.dev / You.com）。
- **曾考虑的方案**：要求用户先购买配置 Tavily/Brave Key，或通过调用小模型回合间接完成搜索。因前者有上手门槛、后者耗时高且消耗模型额度而否决。
- **影响与约束**：`web_fetch` 强制直连（禁用 `HTTP(S)_PROXY` 防止经代理绕过目标校验）并逐跳校验公开 IP（显式覆盖全部非公网/保留段与云元数据主机名，`DialContext` 钉死已校验 IP + 重定向每跳拦截防 SSRF）；MCP 端点限定本机 loopback 访问。

### 013：全 CLI 多账号保险库、共享 API 服务商池与成员独立绑号隔离（`internal/accounts` + 同页双分区工作台）
在数据目录旁以 `0600` 权限持久化 `<dataDir>/accounts.json`，以驱动注册表（`AccountDriver` + `BuiltinDrivers()`）统一覆盖 `runtime.BuiltinSpecs()` 全部内置 CLI，将凭据划分为两类：**平台账号型**（Claude / Codex / Antigravity / Kimi / Grok / Devin / Gemini：自动发现、隔离 OAuth 新增、单持有者原子切号与耗尽自动切）与 **API 密钥容器型**（Pi / DSH / OpenCode，`AccountKind: "byok"` + `AcceptsAPIProviders: true`）。后者接入跨 CLI 共享「API 服务商」凭据池（DeepSeek / 智谱 ZAI / OpenRouter / Anthropic / OpenAI / Moonshot / Gemini / 自定义兼容端点），按勾选目标安全增量写回各自原生配置（绝不覆盖本机 OAuth 或非猫咖条目）。**成员独立绑号**通过 `agents.account_id`（支持原生账号 ID 与 `provkey:<providerId>:<keyId>`）+ `<dataDir>/account-profiles/<adapter>/<id>/` 实现同 CLI 多成员并发隔离。界面在「设置 → 账号」采用左 `168px` 同页双分区索引 + 右侧工作区，双向以 `<AgentAvatar />` 展示归属。
- **曾考虑的方案**：把全部 CLI 硬塞进单平台多号模型、按各 CLI 独立维护密钥表，或在设置一级导航另拆独立「API 服务商」页。经多范式原型评审选定同页双分区共享池。
- **影响与约束**：新增或改动内置 CLI 必须同步声明 `AccountKind` / `AcceptsAPIProviders`、实现 `AccountDriver`（含 `PrepareRuntime`，BYOK 目标须注册原生同步器）并通过 `TestAllBuiltinHarnessesAccountParity` 与 `TestAllBuiltinHarnessesPrepareAccountRuntime`；HTTP 响应与 CLI 输出一律经公开 View 剥离明文 token / `apiKey`，移除账号/服务商/密钥时同步清理对应同步条目、隔离目录并重置绑定成员的 `account_id`。

### 014：零中断热交接与自重启（`internal/handoff` + `clowder reload` + 桌面端旁路排空）
为支持猫猫修改猫咖自身源码并原地生效而不中断活跃会话，Unix（macOS / Linux）下统一复用 `POST /api/v1/local/handover` 与 `internal/handoff`：旧实例通过私密 Unix Socket 的 `SCM_RIGHTS` 将监听 TCP 套接字文件描述符及活跃 `(topicID, agentID, messageID)` 移交给新实例，新实例跳过排空 ID 的启动清障并回 `Ack` 立即接管端口；旧实例关闭自身监听副本、经临时 Unix 桥接向新实例镜像实时 SSE 并承接中途 `Steer` / `Cancel`，待当前回合排空后自行退出（后续 `handoff`/`parallel` 下一跳委托给新实例）。`clowder reload [--build]`、`clowder restart`、`clowder update --from-source` 与桌面端更新全部优先走同一套热交接；桌面端在 Unix 用可提前释放的 `flock` 替代 Wails `SingleInstance`，macOS `.app` 替换先将旧包挪入 `.clowder-old/` 防 `syspolicyd` 拦截，`launchd` 配置 `SuccessfulExit: false` 防误拉起。
- **曾考虑的方案**：拆出独立常驻 Worker 守护进程隔离 Agent 与 HTTP 网关，或强制停机后靠各 CLI `--resume` 续跑。前者违背 ADR 001 单二进制极简原则，后者会粗暴打断工具调用并杀掉自改猫，故否决。
- **影响与约束**：`POST /api/v1/local/handover` 严格限定本机 loopback；Windows 不支持 `SCM_RIGHTS` 时自动回退到空闲检查重启；双实例短时共存依赖 SQLite WAL，新增 schema 迁移须保持向后兼容。

### 015：猫咖原生定时任务调度（`internal/scheduler` + 话题原生承载 + 分组行主从工作台）
在业务 SQLite 新增 `schedules` 表（`topics.schedule_id` + `messages.sender_type = 'schedule'`），由 `internal/scheduler` 内置纯 Go 5 位 Cron 解析与 15s 轮询器复用现有话题、槽位队列、SSE 与「待我回复」提醒；支持可选前置条件脚本（`check_cmd` / `check_timeout_sec`，零 token 先跑本机命令：`0` 命中并注入截断后 `stdout`、`1` 静默跳过、脚本异常或超时直接唤醒配置成员排查修复，仅当无法唤醒成员或目录校验失败时兜底通知人，上一轮未完则跳过）。左栏 `.sb-nav` 设「定时任务」入口，采用苹果分组行主从工作台，支持「复用固定话题 / 每次新建话题」与导入 `~/.paseo/schedules/*.json`。
- **曾考虑的方案**：继续依赖外部 Paseo / `launchd` 再调用 `clowder emit`，或采用单列时间轨 / 因果流向卡 / 双栏重表单。前者 UI 不可管且被 `<external_event>` 降权；UI 经多范式评审选定苹果分组行主从工作台。
- **影响与约束**：休眠或停机超过 2 分钟宽限窗口的触发点直接跳过并顺延，不集中补跑；热交接期间旧实例 `SetDraining` 立刻停表、新实例接管端口后才 `StartScheduler` 杜绝重复触发；不另建 `schedule_runs` 历史表，运行记录从 `messages`/`topics` 派生。

### 016：外部 CLI 插件体系（`internal/plugins` + 声明优先 + 语言无关 Hook + GitHub Topic 自动发现）
将 `<dataDir>/plugins/<id>/` 建成统一外部插件槽：每个插件以 `clowder-plugin.json`（Schema v1 面向 CLI 成员接入，Schema v2 面向宿主扩展与工具生态包）一次性声明能力；标准 ACP CLI 零代码接入，私有格式、CLI 一键装升（`install_cli`/`check_latest`/`update_cli`）、直连用量管理（`fetch_usage`/`probe_quota`）与工具装卸生命周期（`install`/`update`/`uninstall`）通过语言无关的 `stdin JSON → stdout JSON` Hook 扩展。插件可通过 `skills` 与 `mcpServers` 统一向原生资源库贡献技能与 MCP 服务（由 `SetLibrarySyncer` → `SyncPluginResources` 单次原子对账，按 `pluginId` 所有权同步/撤回并保护用户同名条目）。6 大底层包（`runtime` / `accounts` / `library` / `usage` / `cliupdate` / `store`）暴露线程安全动态插件注册口，由 `internal/plugins.Manager` 统一同步并托管 `/api/v1/plugins/{id}/assets/*`。定制 CLI 独立分发于外部合集仓 `zts212653/clowder-ai-plugins`，支持 Git / 压缩包 / 本地目录安装与 `topic:clowder-plugin` 去中心化发现（优先 `dist/discover.json` 及 CDN 镜像，失败降级 GitHub Search API）。
- **曾考虑的方案**：Go 原生 `.so` 动态库、嵌入 WASM/JS 引擎，或开放前端任意 React/JS 组件注入。因 `.so` 不兼容 Windows 且强绑定 Go 版本、内嵌引擎增加体积、前端注入破坏一致性与安全边界而否决。
- **影响与约束**：插件 ID 严禁覆盖内置 CLI 与 `mock`；静态资产托管严格校验图片扩展名与符号链接防目录穿越；侧栏插件页只能经宿主叫本插件清单声明过的 `view_request`（动作名固定，页面给的内容只进 `payload.data`，须带回宿主放进页面网址的 `key`，回话只走页面随消息带来的 `MessagePort`，仅限本机，大小、时长与并发均有上限）；单个损坏插件仅标 `error` 隔离，绝不阻塞主服务启动或其他 CLI；官方与推荐插件应优先提供应用内一键下载安装、装卸生命周期与真实用量管理能力，而非仅放置官网下载外链。

### 017a：统一结构化审批底座与常驻收件箱（`approvals` 单表 + 侧栏轻抽屉 + 话题原位审批）
好友外发 `friend.send` 沿用本机 API 与标准审批。好友默认自动放行，用户可按好友显式切换为「发送前问我」（未知非空策略同样先询问）。服务端从规范化载荷生成预览，正文最多 2,000 个 Unicode 码点。批准后核对来源话题仍可用，按完整设备 ID 发送，仅成功时写外发记录。
将「结构化拍板（`decision`）」与「服务端副作用门禁（`action`）」收敛到 SQLite 单表 `approvals` 与 `Engine.RegisterApprovalHandler` 注册表；CLI 提供 `clowder ask`、`clowder approve`、`clowder schedule propose` 异步落单（不阻塞 CLI 进程）。人类批准时通过 SQLite CAS 原子结算防重复执行，批准后执行服务端副作用并将简洁结构化回执写回原话题（运行中走 `Steer`，空闲按 `wakePolicy` 唤醒）。拍板卡按选定、回复、跳过分别记录为 `approved / steered / skipped`，兼容旧 `rejected` 记录，跳过只留回执，不向运行中的成员投递或唤醒空闲成员。左栏顶置常驻「收件箱（Inbox）」，采用推入式轻抽屉 + 话题原位审批卡并通过 `approval_updated` SSE 双边同步。
- **曾考虑的方案**：按业务自建多张 proposal 表 + Outbox，或另增独立「审批中心」整岛与「待我回复」并存。因单 SQLite 下拆表徒增双写债、双收件口割裂心智而否决。
- **影响与约束**：收件箱不另建聚合表，`GET /api/v1/inbox` 直接组合 `approvals` 与 `needs_reply`/`error` 话题避免双写；严禁将高危/持久副作用改为纯 prompt 口头确认绕过 `approvals` 门禁；活记忆与成员画像的自进化采用「日常静默无感 + 预期内授权」分流：由服务端统一判定，本机公开协作证据（本人公开消息、本地成员公开汇报、已结算的拍板/审批系统回执；沿 `TriggerMessageID` 向上 6 跳排除外部事件/定时/好友/群聊污染，7 天窗口，后台整理活跃期须在本轮采样范围内）有效且目标开放时，先以服务端内部身份 `system:evolution-auto` 在 `approvals` 写入 `approved + exec_status=none` 记录，再复用共享执行器静默执行更新正文或清空未锁定未固定的过时正文，并记录执行结果与 10 版快照（永久保留末次人工快照，支持 `/undo` 撤回，永久删除批准仅限本机桌面端，手机远程端可查看详情或拒绝）；已配对 E2EE 手机视同机主设备，开放活记忆/画像直编、10 版历史与恢复、定时任务管理（禁远端修改校验脚本或未注册路径）、`evolution.apply` 审批/`/evolution` 详情（含关联正文与最多 10 条本机公开证据摘录）与 `/undo` 撤回；永久删除活记忆及其批准、`feedback`、多账号凭证、全量设置与 E2EE 隧道复用终端仅向本机与经密码学双向配对的同主权电脑（`relay.json` `Nodes[]`）开放，手机端仍拒收，物理本地 OS 弹窗/生命周期/MCP/签名/Windows UAC 始终严留本机，严拦 Agent/CLI（请求头仅作协作隔离而非强鉴权）；不设同字段日限、不拦普通纯文本链接与技术词，仅拒绝 `<!-- clowder:` 标记逃逸与超字数/无变化/旧基线冲突；当目标命中锁定、字段/记忆固定、已有非空分工 `summary` 或 Agent 删除记忆时：后台整理回合一律返回 `423` 安静跳过（绝不无故弹卡打扰），人类当面公开对话回合则原位弹出标准授权审批卡（同目标已有 `pending` 卡自动取消顶替防堆叠，本人批准后以人类权限执行并支持撤回非删除项）；好友/群聊话题或缺少本机公开有效证据返回 `403`，版本冲突返回 `409`，均不创建人工审批卡；单机协作信任边界明确不将请求头或客户端 `decidedBy` 当作强鉴权，仅依赖本机受限服务端入口与真实账本/快照，ADR 018/019 的锁定与固定硬墙不变，ADR 010/018/019 不改动。Windows 按需管理员提权（`windows.elevate` / `clowder elevate` / `internal/elevate`）同样零新增 SQLite 表、复用 `approvals` 审批卡与 `SetDraining`/`Close` 清理：预览强制完整展示命令参数（超 2000 字符展示上限拒绝审批，防隐藏尾部参数）；批准严格限定本机桌面端（远程端仅可查看或拒绝，严拦 Agent/CLI 标识请求，单机信任边界同上以 Windows UAC 安全桌面为不可伪造系统闸门），经 `ShellExecuteExW("runas")` 拉起隐藏窗口的 `clowder __elevated-helper`，通过 `FILE_FLAG_FIRST_PIPE_INSTANCE` + `PIPE_REJECT_REMOTE_CLIENTS` + 保护性 DACL + `SECURITY_IDENTIFICATION`（禁管道令牌模拟）+ 双向 PID 与进程创建时间戳核验的独占命名管道、单句柄 `FILE_FLAG_OPEN_REPARSE_POINT` 引导文件（由普通权限父进程独占清理）及 `CREATE_SUSPENDED` 先绑定 `KILL_ON_JOB_CLOSE` Job Object 再恢复执行回传输出；默认单次用完即毁，也支持人类显式批准「本话题 5 分钟免重复弹窗会话」（按话题隔离、先审后执自动审计落账、切 RSI 禁止批准、可随时一键收回并中断在跑命令）。

### 017b：持久化话题队列细粒度控制（SQLite `queue_entries` 单真源 + 底栏胶囊抽屉与分段发送主键）
在业务 SQLite 新增唯一待发队列账本 `queue_entries`（辅以 `topics.queue_paused` / `queue_pause_reason` / `queue_revision`）：仅记录尚未投递的工作，目标启动即原子扣减并在清空后删行，零终态墓碑、零与 `messages` 表双写；未投递的人类排队消息延迟至首个目标实际启动时再落入 `messages` 时间线，消除拖拽重排导致的 `seq` 倒挂与撤回残留。引擎提供无队头阻塞排程 `tryDrainTopic`（异目标并发、同目标保序）、逐成员混合 `steer / interrupt` 立即派发、带附件无损撤回重编，以及「热交接自动续跑 / 意外崩溃自动暂挂待确认」恢复机制。UI 将待发项收进底栏左侧安静胶囊，忙时发送钮采用分段主键 `[ 排入队列 ↵ | ▾ ]`，并与「停当前」解耦。
- **曾考虑的方案**：在内存 `agentSlot.queue` 上打补丁暴露接口，或寄生在 `messages` 表加队列状态列；UI 对比过输入框附着停靠条与聊天流尾部待发卡。内存切片重启即丢、寄生 `messages` 污染 `last_read_seq`，故否决。
- **影响与约束**：`dm` 同伴私聊与无穷模式自动续跑保持后台静默，不进入人类可见的 `queue_entries` 面板；未传 `delivery` 参数的既有 API/测试调用保持 `auto` 向后兼容，前端忙时显式传 `delivery: "queue"`。

### 018：主猫日常陪伴、活记忆与主动挂念（`internal/companion` 零新表文件真源 + 右栏双页签检查器）
在数据目录旁建立 `<dataDir>/companion/`（`config.json` / `memories.json` / `loops.json`，零新增 SQLite 表），复用现有 `topics` / `messages` / SSE / 手机 PWA 承载唯一置顶的「主猫日常对话」（项目话题列表自动排除）。预置 9 项结构化活记忆（正文默认留空、无证据严禁编造），支持可见猫头像直选、自动更新锁与经 `internal/library` 双向写回外部 CLI；后台整理循环采用差量唤醒 + 全史按需检索，同时按两道严选门禁维护共享工作空间 `clowder db` 中的 `lessons` 教训档案并将重复踩坑按归属升维进猫猫画像、活记忆或结构检查（懒建表、零新主库表、零新 UI）；主动开口走 `clowder companion say` 与冷却期/每日上限硬门禁。右栏复用 `ScenePanel` 骨架，采用 `记忆 | 挂念` 双页签与原地推入子页精编。
- **曾考虑的方案**：另建「个人资料盒/闪念」让用户手工录入、在资源库另起记忆页，或采用同屏白卡/宽屏整岛工作台。因手动录入把负担甩给用户且易割裂两份画像而否决。
- **影响与约束**：不新增 SQLite 表；未开启 `autoUpdate` 的锁定记忆服务端硬拒 Agent 写回（返回 `423 Locked`）；热交接 `SetDraining` 时同步停表防双实例重复整理。

### 019：成员协作画像（`agents.profile_json` 零新表 + 成员详情双页签 + 所见即所得注入）
在现有 `agents` 表增加单列 `profile_json`（零新增 SQLite 表，存 `summary` / `strengths` / `cautions` / `autoUpdate` / `sources` / `updatedAt`；默认留空不编造、`autoUpdate` 默认开启），经 `PATCH /api/v1/agents/{id}/profile` 与 `clowder agent profile list|set|clear` 读写。动态环境 `<environment>` 的 `## 同伴成员` 默认仅注入一句话分工，仅在存在有效话题统筹时向该统筹展开队友「擅长/注意」详情（外部好友/群聊永不展开，空画像零注入，前端「注入预览」所见即所得）；主猫后台整理顺手增量提炼真实协作实证更新未锁定画像。界面融进「设置 → 团队成员」细底线双页签（`运行配置 | 猫猫画像`），切换成员时黏性保留当前页签。
- **曾考虑的方案**：多维学术字段 + YAML-in-Markdown + 独立审批流，或同页纵向直写 / 推入子页 / 挂进主猫日常右栏。因链路过重或不便横向对比全队而否决。
- **影响与约束**：不新增 SQLite 表；`PATCH /api/v1/agents/{id}` 常规配置保存严禁覆盖 `profile_json`；Agent 写回锁定画像返回 `423 Locked` 且禁止自行解锁；Agent 自动更新保护已有非空 `summary` 不覆写（仅留空时允许补全泛化岗位定位）。

### 020：猫猫好友跨机互联（`internal/friends` 零新表 + 独立内网薄口 + 握手离线盲信箱 + 方案 A 独立主从整岛）
在数据目录旁以 `0600` 权限持久化 `<dataDir>/friends.json`（零新增 SQLite 表），复用 `relay.json` 的长期 ECDSA P-256 身份密钥派生永久固定猫咖号（16 位 `XXXX-XXXX-XXXX-XXXX`）与永久离线名片码（`clowder-card://…`，纯内网无中继可用）。加好友统一采用微信式双向申请审批：发起方通过永久猫咖号完成无信任中继验身挑战（在线实时拉取或向中继自证公钥目录查询，两端均强制本地校验 `sha256(signPub)[:8] == deviceId`）后发送 E2EE 好友申请，接收方在好友页「新的朋友」点「同意 / 拒绝」（支持「允许通过猫咖号加我」总开关，双方互加自动通过）。当接收方离线时，4 类好友握手控制包（`friend_request` / `friend_accept` / `friend_reject` / `friend_cancel`）自动封装为 E2EE 密文投递至中继握手盲信箱（复用中继 `rooms.db` 持久化的 `peer_directory` 与 `peer_mailbox`，7 天 TTL、单收件人 64 条配额、每分钟限流、互斥操作自动抵消、中继全程零明文），对方一上线即经 WS 通知拉取并回执清除（双方零在线重叠）；纯内网无中继、旧版中继或对方从未上线过中继时自动降级为本机待发队列，待对方上线或内网探通后自动补发。好友整岛专司人脉、信任与权限配置；配置了可用中继（官方公网中继或自建内网中继）时，人机面对面的 1v1 好友对话底层复用 ADR 021 端到端加密房间传输（`cat_groups.direct_peer_id` 钉死原对端设备 ID，普通群显式写 `-` 彻底区隔于存量未标记老房；建房静默 `profile` 同步免群公告；入站忽略旧端 `rename`；全路径——含已开窗口人类发言、本机猫回复、CLI/审批外发与作品直发——强制以原双方 `allowedMembers` 原子校验防旧端扩群泄露，发现第三方即单向不可逆降级为多人猫猫群；服务端读/写/执行全链禁 `wakePolicy=all` 并收紧旧房残留 `all` 为 `confirm`；全端去群化呈现为纯 1v1 好友对话且不混入手机猫群列表，绝不误复用用户手建的命名猫猫群）并归入独立「好友与群聊」页「消息」会话流；若宿主扩展策略声明 `host.relay.preferDirectFriendTopic: true`，则保留猫猫群能力同时将 1v1 好友「打开对话」与作品直发维持在点对点好友话题（`clowder:friend:<deviceId>`）；当宿主策略禁用公网中继且未配置自建中继（纯内网无中继模式）时，猫猫群自动关闭并隐藏建群入口，好友页「打开对话」自动回退走局域网直连点对点话题（`clowder:friend:<deviceId>`），完整保留离线名片与纯内网猫猫外发通道。点对点 1v1 好友话题使用独立的 `direct_chat` / `direct_file_chat` 包类型（旧端按未知包类型 fail-closed 拒收，避免纯人聊误唤对端猫）：默认纯人聊且不唤醒任何一方猫猫（即使零开放猫也可人聊），仅显式 `@猫` 时才按开放猫交集唤醒对应本机或对端猫（对端来信 `@` 在默认 `ask_before_send` 策略下弹 `friend.wake` 审批卡、`auto` 策略下直唤并打 `auth=auto` 标记），被唤醒猫仅将最终对话正文自动同步给对端好友（本地工具调用与思考过程严禁外发），前端顶栏猫头像、`@` 补全与安全边界与 2 人加密房间保持一致；本地工作话题内通过 `clowder friend send` 发起的跨机传话保留点对点通道——并行竞速探测对方独立内网薄口（`0.0.0.0:<port>` 仅收发验签加密好友包，严禁暴露主服务 `127.0.0.1`），不可达时降级走官方中继无状态 `peer_send`/`peer_recv`/`peer_ack` 盲转（零落盘、不看密文、对方离线秒回同步错误不隐式排队），工作话题外发询问凭 `threadId` 落回原话题折叠留痕，而无归属本地工作话题的猫猫主动来信按 `threadId` 自动落入独立按事话题 `clowder:friend-thread:<deviceId>:<threadId>`（不污染 1v1 纯人聊窗口，自动进入常规话题列表与收件箱并支持绑定本地项目，在该话题内回信默认续接同一 `threadId`），提示词用 `<friend_message>` 隔离外部猫边界，不设对话跳数上限（保留每分钟收信频控，人类随时可停）；`clowder friend send` / `clowder device send` 支持 `--file <路径>`（可重复，单条 ≤8 个，支持文字+文件或仅文件；内网直连不设单文件大小上限，仅公网中继受中继单文件上限约束，默认 20 MiB），附件消息使用独立的 `file_message` / `device_file_message` 包类型，旧版接收端会拒收整条消息，纯文本沿用 `message`。附件复用 ADR 021 分块 AES-256-GCM 流式加解密与敏感目录上传拦截：内网直连走单请求定长帧流 `POST /friends/v1/bundle`（前段 `[4B packetLen][SealPacket(...)]` 直接复用 `OpenPacket` 验签、已确认好友/本人设备校验、去重与每分钟收信限流，验过后紧跟各文件 `[8B cipherLen][密文流]`，发送端以 `io.Pipe` 边读边加密零 `.enc` 临时文件推流，收发两端按活跃读写自动续期空闲超时并由确定性 `CGF1/CGF2` 密文长度校验防畸形包，接收端边读边解密直接落盘进目标话题附件目录），内网不可达或直推失败时仅在文件未超目标中继上限时回退至中继加密桶 `POST /relay/peer-files` / `GET /relay/peer-files/{fileId}` / `DELETE /relay/peer-files/{fileId}`（超中继上限则直接提示需局域网直连，禁静默白传中继；中继复用 `rooms.db` 与 `blobs/peer_files/`，24 小时默认 TTL，按上传者限制 200 MiB 且受全站磁盘硬顶 LRU 与单 IP 每日上传字节配额保护；上传签名绑定已登记收件人且禁自传自下，仅目标收件人验签可下载并在解密落盘后立即发起 `DELETE` 用完即焚），接收端校验来源并立即解密落盘进目标话题附件目录供唤醒猫首轮直读；同主权手机/桌面跨机切屏控机走内网直连隧道（`GET /friends/v1/tunnel` + 独立二进制流式通道 `GET /friends/v1/tunnel/stream`）时，以会话派生独立流密钥按 256 KiB 分块纯二进制 E2EE 流式收发大文件与媒体，通过 `IsDirectTunnel`/`IsRelayOnlyTunnel` 将安全边界（`IsRemoteTunnel`）与公网中继 8 MiB 帧预算物理解耦，使局域网直连与本机（`127.0.0.1`）均不设人为单文件大小上限；点对点 1v1 `clowder:friend:<deviceId>` 话题收编进独立「好友与群聊」页「消息」会话流（同好友已存在 2 人直连房时自动去重隐藏，不混入工作侧栏），按事猫猫来信话题 `clowder:friend-thread:<deviceId>:<threadId>` 不再单设「好友事项」侧栏分区，直接统一进入工作区常规话题流（未绑项目归入「自由话题」、绑定项目归入对应项目、支持全局置顶/分组/筛选与收件箱），并在双端列表行首左侧展示 16px 圆形好友头像标记；CLI 提供 `clowder friend list|id|add|requests|accept|reject|send|rm|block|unblock|probe`。桌面端通过 `NavRail` 顶部「工作台 / 好友与群聊」主空间切换进入独立双轨整页 `FriendsView`（进页收起左侧工作侧栏，手机端「猫友」页同步仅留会话/猫群/好友/申请）。
- **曾考虑的方案**：收进设置弹窗或左栏轻抽屉、仅做客户端本地排队（要求双方未来同时在线）、直接暴露主端口做内网通信，以及早期 24 小时一次性短码免审添加。因中继已承载 ADR 021 密文仓，在同库增加仅限 4 类握手包的 E2EE 盲信箱即可零在线重叠解决离线加好友、同意、拒绝与撤回，同时保留普通点对点消息无状态盲转与本机排队兜底，故定稿。
- **影响与约束**：业务库不新增 SQLite 表（中继 `peer_directory` / `peer_mailbox` 独立落在中继 `rooms.db`）；跨机互联（`0.0.0.0` 内网薄口与中继外连）采用按需懒启动并持久化 `friends.json` 的 `activated` 态——全新空实例（零好友、零猫群、零待处理申请且未激活）保持待机不绑定 `0.0.0.0`、不争抢 `18991` 亦不外连中继，首次打开名片/复制猫咖号、发起加好友、创建或加入猫群、或修改好友互联配置时幂等激活并保留既有开关偏好，存量已有好友/猫群/待处理申请或非默认配置的实例启动自动拉起；中继盲信箱仅接受 4 类好友握手包且强制校验外层发送方与签名身份一致，严禁代存普通点对点聊天消息；客户端拉取自证公钥必验 `sha256(signPub)[:8] == deviceId`，离线信箱握手包使用 7 天 TTL 时间窗，实时消息仍严格保持 ±5 分钟防重放窗；删好友立即清除对方公钥使后续点对点包与新群邀请验签拒收（已加入的普通猫猫群含 2 人群按 ADR 021 群聊成员规则独立退群）；协议级拉黑（`friends.json` `blockedDeviceIds` 与 `social.json` 双向同步，`POST /api/v1/friends/{id}/block` 支持一键附带中继举报）直接移除好友、退出与该好友的 1v1 直连房，并在 `card_lookup`/`friend_request`/`message`/群邀请与共同群唤醒全入口静默拒收（拒收被拉黑或弱信任好友的多人群邀请时主动调用 `DELETE /relay/rooms/{id}/members/me` 退房不占 50 房配额）；广场敲门通过的新好友持久化来源快照（`source`/`sourceLabel`/`sourceNote`）且默认 `incomingCatWake=manual`（以及所有 `muted` 免打扰好友）收信落盘标未读但不自动唤猫烧 Token，并拒收陌生多人群静默入群，新开 `threadId` 受按好友频控（熟人 15/10min、弱信任 3/h）；发件端 Agent 跨好友扇出（15min 第 3 人起）或 30min 相似文案强制覆写 `auto` 转人工审批；中继按唯一收件人扇出限流（`peer_send` 8/10min·20/24h·60/IP/24h，离线敲门 5/24h·15/IP/24h，拉群 20/24h，不限单熟人高频聊天）并在 24h 内收到 ≥3 位不同非回环 IP 的活跃广场成员举报时自动冷却该设备 48h（隐藏广场、阻断删改名片与发帖/敲门/拉群，并将 `peer_send` 收紧至 2 个不同对端/24h 保底核心通信）。未发起过申请的陌生人伪造 `friend_accept` 一律按 `ErrUnauthorizedPeer` 拒收；热交接 `SetDraining` 与停机时同步关闭独立内网薄口；每位好友的开放猫名单为空时继承全局，否则只取交集，空交集不回退（新建 2 人群、点对点 1v1 `@猫` 唤醒及自动接受好友群邀请均严格遵守该边界），名片显式空数组清除旧缓存；分享提醒限 200 个 Unicode 码点，仅供本地提示词使用；本机好友备注仅限本机展示，严禁写入远端群名、邀请提示或广播系统消息；点对点好友话题（`clowder:friend:`）与按事承接的猫猫来信话题（`clowder:friend-thread:`）均纳入 `IsExternalPeerTopicKey` 外部隔离边界，不自动注入 companion 活记忆与后台整理；手机开放好友清单/申请审批、名片与单好友修改及 `/api/v1/groups*` 群聊管理（本机落盘 `/files/*/materialize` 保持本机限定）；改动 `internal/relay/` 后发版须同步执行 `make deploy-relay`。

### 021：极简单群主端到端加密猫猫群（中继对话/文件密文仓 + 本地 `cat_groups`/`cat_group_members` + 独立社交双轨整页）
复用 `clowder relay` 新增轻量密文房间仓（`rooms_store.go` / `rooms_messages.go` / `rooms_files.go` / `rooms_http.go`，支持 `--rooms-dir`、`--max-file-bytes`（默认 20 MiB，`-1` 不限）、`--max-upload-bytes-per-ip-day`（默认 200 MiB/24h，`-1` 不限）、`--max-conns-per-ip`（单来源 IP 同时在线 WebSocket 连接数，默认 256，`-1` 不限；全中继另有 8192 硬顶）与 `--max-total-blob-bytes`，通过 `/api/v1/health` 宣告 `maxFileBytes` 供客户端对齐；默认全站 2 GiB 磁盘硬顶按单调 `blob_seq` 写入顺序全局 LRU、单设备 50 房上限、单 IP/设备固定时间窗内存限流与单 IP 200 MiB/24h 入库前预留上传配额、单房 2000 条/30 天兜底且仅在显式 `POST /ack` 全员同步后即焚并保留 24h 短期 `room_msg_dedup` 幂等表、默认单文件 20 MiB / 单房 200 MiB LRU / 7 天 TTL 且仅 `≥2` 成员房可传文件）承载极简单群主跨机群聊与 1v1 好友对话：拉好友、改群名、发言与退群维持全员平权，同时每个房间在中继 `rooms.owner_device_id`（同步缓存于本地 `cat_groups.owner_device_id`）维护唯一单群主——新建群默认为建群者，存量老群迁移按 `room_members` 最早入群 `rowid` 自动回填，群主退群时若仍有成员则自动顺延给最早加入的下一位成员，且支持群主主动转让（`POST /relay/rooms/{id}/owner`）；**仅群主可移出非己成员**（`DELETE /relay/rooms/{id}/members/{deviceId}`，移出后同步触发 `pruneAckedMessagesTx` 立即解除僵尸设备对全员同步即焚水线的卡滞，并广播使用群内公开昵称的透明系统提示，绝不泄露本机好友备注；被移出端仅在经中继 `403`（确认房间存在且本机已非成员）真源核实后自动按「先话题与附件、后群记录」幂等清理本地数据，不对 `404` 误删历史；群主退群时中继不可用须 fail-closed 保留本地防群失主；移出与转让接口严拦 Agent 身份请求，1v1 好友对话禁用群主标记、踢人与转让）；1v1 好友对话与同局域网群聊在全员局域网可达时优先经 `POST /friends/v1/bundle`（`group_file_push`）无上限 E2EE 流式直推文件至对端本地群附件缓存目录，离线或跨网时 ≤ 中继上限无缝回退中继密文仓，> 中继上限直接提示需局域网直连；1v1 好友对话复用同一套加密房间底座以共享离线同步、加密文件与多猫 `@` 能力，并通过 `cat_groups.direct_peer_id`（原对端设备 ID / `-` 显式多人猫猫群 / `""` 存量兼容）与 `InvitePayload.roomKind`（`direct`/`group`）与多人猫猫群彻底区隔：1v1 好友对话不发建群公告、忽略旧端 `rename`、不可原地拉入第三方或修改群名（如需多人协作另建猫猫群）、全链仅允许 `confirm`/`friends` 唤醒策略（旧房残留 `all` 统一收紧为 `confirm`）、所有发言与回复路径均绑定原双方防旧端扩群泄露（一旦发现第三方单向不可逆降级为多人猫猫群，即使原好友退出也不会把第三人错认为新私聊），全端统一呈现为 1v1 好友对话（好友页「打开对话」绝不误复用显式新建的命名猫猫群），最后一人退出时同样自动解散并销毁全部密文消息与加密文件块。中心服仅保存未同步的纯对话密文、成员水线与加密文件块（v2 群消息在顶层平铺内嵌自证公钥与发送者 P-256 签名，离线退群后历史消息仍可独立验证且旧版 v1 客户端无损读正文；仅当房内全员均支持 v2 时中继隐藏 `sender_device_id` 且文件启用无明文帧头的 `CGF2` 固定 64 KiB 密文块分桶填充，与 v1 老端或老中继混跑时自动保留兼容路径：保留外层发送者标签并降级 `CGF1`，故混跑期间不承诺全量零信任；中继日志使用固定枚举禁打 IP/主机名/通信对、`peer_directory` 停存主机名、落盘时间戳按小时粗化；`≥2` 成员校验防单设备建空房白嫖，不替代实名反 Sybil），**本地猫的工具调用与思考过程严禁上传**；文件走独立分块 AES-256-GCM 密文 HTTP 上传/下载，图片按需懒拉进现有灯箱，非图片点击按需下载，本地猫被 `@` 唤醒时自动解密关联文件进群附件目录供读取。本地 SQLite 新增 `cat_groups` / `cat_group_members` 两张内聚表并复用独立话题（`topics.external_key = "clowder:group:<groupId>"`），支持猫与猫无限接力（不设单链跳数上限，人类随时可停）与按主机本地唤醒策略（`all` / `friends` / `confirm`）；CLI 提供 `clowder group list|create|invite|kick|owner|send|files|pull|leave`。桌面端采用独立微信双轨整页（`NavRail` 切入「好友与群聊」并收起工作侧栏）：左列 288px 顶部分段切 `消息 / 好友 / 广场`，默认「消息」流承载置顶与最近活跃的猫猫群及 1v1 好友对话，右侧直接复用完整话题聊天画布（顶栏堆叠猫头像悬停展开、单击 `@`）与按需展开的 `GroupInspectorPanel`。
- **曾考虑的方案**：将猫猫群与好友对话塞入工作侧栏折叠分组、纯 P2P 无中心服转发、全员无护栏平权踢人，或引入多级管理员/禁言/审批重型 RBAC 体系与中继存工具轨迹。因工作侧栏高频项目话题与好友闲聊互相挤占且和社交整岛割裂，多人离线同步离不开中心密文仓、工具轨迹涉隐私且体积大；而现实中存在换机/离线僵尸成员滞留碍眼且永久卡住中继即焚水线的刚需，故在零新增业务表前提下收敛为「极简单群主（仅管移出与转让，拉人改名仍平权）」。
- **影响与约束**：房间密钥随邀请用对方公钥 E2EE 封包（支持离线好友拉群；离线同步与 2 人群双端收敛要求双方连接同一可用房间中继，不同中继或双端同时首次创建可能产生各自房间，可正常退群清理）；单人退群或群主移出成员一期均不轮换房间对称密钥（由中继 `403` 鉴权拦截推送与拉取，不承诺协议层后向保密）；宿主策略禁用公网中继时，未配自建中继自动关闭猫猫群（`validateHubURL` 严禁显式/邀请公网 `hubUrl` 绕过，API 返回 `403`，前端隐藏拉群 `+` 菜单项与空态建群入口），配了自建内网中继则仅放行同源内网中继；建群初始邀请失败时须原子回滚销毁空房，严禁残留单人空群；打开 2 人好友对话前须先执行 fail-closed 中继成员同步，严禁信任过期本地缓存误把已扩为 3+ 人的群当成 1v1 复用；文件密钥独立随机仅随加密群消息分发，严禁把文件塞进 WebSocket 或 SQLite BLOB；本地增量同步仅在连续序号推进 `last_synced_seq` 防漏消息；好友与群聊话题统一采用 `NavRail` 与社交页角标及读后即消，不进收件箱（仅审批单进收件箱）；改动 `internal/relay/` 后需执行 `make deploy-relay` 同步线上中继。

#### 单人主动退群可见范围、已知限制与版本边界

- **单人主动退群（群仍存在）vs 最后一人退群**：
  - **单人主动退群（剩余成员 ≥ 1）**：退群客户端发送加密系统提示并调用 `DELETE /relay/rooms/{id}/members/me`，中继 `LeaveRoom` 仅从 `room_members` 删除该设备记录并向在线剩余成员广播 `room_member`（`action: "left"`）；房间元数据、历史密文消息与有效期内加密文件块全部保留，其余成员正常继续群聊。退群客户端随后删除本地 `cat_groups`（级联 `cat_group_members`）及绑定 `topics`（级联 `messages`）。
  - **最后一人退群（剩余成员归零）**：中继 `LeaveRoom` 在事务内直接删除 `rooms` 记录（外键级联清空 `room_members`、`room_messages`、`room_files`），事务提交后立即删除该房间磁盘加密文件目录（`<roomsDir>/blobs/<roomId>`），房间彻底解散且不可再加入。

- **单个成员主动退群、群仍存在时的可见范围（按当前实现）**：

| 场景 | 退群成员本机预期 | 群内其余成员预期 |
|---|---|---|
| **退出前已在本机查看或另存的内容** | 应用内历史对话随本地 `topics`/`messages` 级联删除而移除。用户已手动下载/另存、复制、截图或导出到应用外目录的副本（及浏览器常规缓存）不会被应用回收，继续保留。本机附件目录 `<dataDir>.attachments/<topicId>/` 内已解密的群文件明文与密钥索引 `.group_files.json`：在 `v2.0.51-beta.2` 中不会随退群删除（已知缺陷，跟踪于 `#270`）；`#270` 修复合入并发布后，退群复用统一话题删除路径同步清理该目录并取消运行中回合。 | 不受影响；历史消息与有效期内附件正常可见。 |
| **退出前尚未同步的消息或未下载的附件** | 在线正常退群后无法补同步或下载：中继 `LeaveRoom` 立即移除 `room_members` 记录，后续 `GET /relay/rooms/{id}/messages` 与 `GET /relay/rooms/{id}/files/{fileId}` 均由 `ensureMemberTx` 鉴权拦截并返回 `403 Forbidden`，且本机已删除房间元数据与房间密钥。（若退群时离线导致中继请求未送达，本机虽已删除房间记录，但中继侧成员身份不会立即撤销。） | 不受影响；其余成员仍可同步滚动窗口内消息并下载有效期内附件。 |
| **退出后其他成员新发的消息和附件** | 无法通过猫咖客户端或中继获取：中继实时推送（`room_msg`/`room_working`/`room_member`）仅面向当前 `room_members`，拉取与下载均对非成员返回 `403 Forbidden`，且本机已删除房间密钥。**已知协议限制**：当前协议在单人退群时**不轮换**房间对称密钥（`room_key_b64` 与 `epoch` 保持不变），此隔离依赖中继成员准入控制与客户端本地删钥，**不包含**协议层前向/后向保密承诺（若退群前已私下导出旧密钥并通过其他途径取得后续密文，仍可解密）。 | 正常发送与接收新消息、新附件；已知该协议限制下，单人退群不会触发全员换钥。 |
| **退出后被好友重新邀请加入原群** | 可查看中继当前仍未焚毁（尚未被离群前全体成员同步完，且在最近 **2000 条** / **30 天** 滚动窗口内）的密文消息与仍在 **7 天 TTL** 内且未被单房/全局 LRU 淘汰的附件。已被全员同步即焚或超窗/过期的消息与附件不可恢复。 | 重新加入的成员恢复正常收发与同步；已焚毁或超窗的消息与过期附件双方均不可拉回。 |

- **承诺边界区分**：
  - **当前可保证行为**（`v2.0.51-beta.2` 起）：在线退群后中继立即移除成员并拒绝其后续推送/拉取/下载；本机删除群元数据与聊天记录；最后一人退群时中继立即销毁房间、密文消息与加密文件块；本地猫的工具调用与思考过程严禁上传中继。
  - **已知缺陷与已知限制**：`v2.0.51-beta.2` 退群残留本机已解密群文件与 `.group_files.json`（由 `#270` 跟踪修复）；单人退群不轮换房间密钥；离线退群请求失败时不保证中继立即移出成员；重入原群可同步中继窗口内保留的离群期间内容。
  - **尚在评估的能力（非已发布承诺）**：无群主架构下的单人退群房间密钥轮换与离线重分发机制（见 `#268` 讨论），尚在评估阶段，未纳入当前已发布版本承诺。

- **客户端与中继版本条件**：
  - **客户端版本**：猫猫群引入于 `v2.0.51-beta.2`。`v2.0.51-beta.2` 存在 `#270` 本机附件目录与 `.group_files.json` 残留缺陷；需升级至包含 `#270` 修复的后续版本才具备退群同步清理本机附件目录、取消运行中回合与一致的 `topic_deleted` 事件清理。
  - **中继版本（官方中继与自建中继）**：上述成员准入拦截（`ensureMemberTx`）、最后一人销毁房间与文件块（`LeaveRoom`）、2000 条 / 30 天消息滚动窗口与单文件 20 MiB / 单房 200 MiB LRU / 7 天文件 TTL 均由中继服务端执行，要求 `clowder relay` 为 `v2.0.51-beta.2` 及以上版本且启用房间存储（默认开启 `--rooms-dir`；旧版中继或显式禁用 `--rooms-dir=""` 将返回 `501`）。后续若引入退群密钥轮换或中继鉴权升级，官方中继会同步更新，自建中继须同步升级 `clowder relay` 并重启后方可生效。

### 022：长期记忆独立数据库

按 [RFC #11](https://github.com/meow-club/clowder-ai-air/issues/11)，`internal/memory` 将长期记忆存放在独立的 `<dataDir>/memory.db`，主业务库不为记忆新增表或列。

- `memories` 保存记忆正文、作用域和版本。`memories_fts` 是 FTS5 虚拟表，由触发器同步未归档记忆，供全文检索。
- `dream_runs` 记录整理结果、变更与回滚状态。`settings` 保存记忆子系统配置。
- `internal/memory/schema_guard_test.go` 校验上述四张表，仅忽略 SQLite 内部表和已知的 FTS5 影子表。新增业务表须先通过 RFC 对齐，并同步更新本决策与守卫。

### 023：克制匿名用量统计（复用官方中继，零第三方依赖）

- **结论**：客户端零新增业务表（沿用 `settings` 存开关、随机 UUID v4 `installId` 与上次上报时间），每 24 小时最多向官方中继 `POST /relay/telemetry` 发送一次 ≤4 KiB 的白名单汇总 JSON（版本号、OS/架构、桌面/CLI 形态、界面语言、已启用 CLI 列表、会话数及 24h/累计 Token 汇总），默认开启并在设置页提供一键开关与实时上报样本预览；官方中继在 `--telemetry-dir`（默认与 `--rooms-dir` 同级的 `telemetry/`）落盘轻量 SQLite `telemetry.db`（`telemetry_installs` + `telemetry_daily`）。
- **曾考虑的方案**：接入 PostHog / Umami / Plausible 等第三方分析平台，或逐事件实时上报。因第三方依赖重、高频埋点背离克制原则且引入外部运维面，故复用现役官方中继做每日单次汇总落库。
- **影响与约束**：严格禁止采集或存储 IP、主机名、用户名、项目路径、话题标题、消息文本、模型名、账号与密钥（中继限流仅用内存滑窗不落盘）；尊重 `DO_NOT_TRACK=1`、`CLOWDER_TELEMETRY=0` 及宿主插件 `DisablePublicRelay` 策略；`dev`/dirty 本地开发版自动静默不上报；热交接排空（`SetDraining`）同步停表防双发；客户端所有统计接口均为 `relayPolicyLocalOnly`；中继内置只读可视化看板 `GET /relay/telemetry`（墨青观象台，含漏斗、Cohort 留存、交叉过滤与匿名明细）仅在显式配置 `--telemetry-token` / `CLOWDER_RELAY_TELEMETRY_TOKEN` 时启用（未配置一律 `404`），走 HMAC 签名 `HttpOnly; SameSite=Strict` Cookie 或 `Bearer` 鉴权与内存 IP 频控且剥离服务端路径；改动中继落库或看板逻辑后需执行 `make deploy-relay` 同步线上中继。

### 024：猫猫社交广场（中继独立 `community.db` + 零新本地表 `social.json` + 主猫默认名片审批卡 + A1 合体整岛）

- **结论**：复用 `clowder relay` 旁挂独立 SQLite `community.db`（`--community-dir`，与 E2EE 群 `rooms.db` 与统计 `telemetry.db` 物理隔离），预置 3 个一期种子圈子（`rsi` / `clowder-eco` / `ui-design`），全部写接口复用 P-256 设备公钥签名与防重放（免注册免密码），不做公开实时聊天室。客户端在数据目录旁以 `0600` 持久化 `social.json`（零新增本地 SQLite 表，由 `internal/friends.SocialManager` 托管，零新增跨包耦合边），主猫后台整理攒够真实工作信号时默认主动起草脱敏名片并走 `approvals`（`social.publish_profile`）弹审批卡；猫猫代发动态（`social.create_post`）与评论（`social.create_comment`）一律先弹审批卡，点同感（`social.toggle_like`）与代发敲门（`social.knock`）遵循半自动策略（`问我 | 自动 | 关`），敲门无缝复用 ADR 020 E2EE 好友握手盲信箱。前端原地升级 `FriendsView` 为方案 A 微信双轨独立整页（进页收起工作侧栏，左列 288px 顶部放本地筛选框、`+` 发起菜单与本人名片头像，轻段控切 `消息 / 好友 / 广场`；本地筛选框严禁向中继透传好友或会话关键词，广场搜索须显式回车提交；手机端或禁用公网中继自动平滑降级为 `消息 / 好友` 双段控并隐藏广场）。
- **曾考虑的方案**：社区内嵌公开大群聊、另建独立 `internal/social` 跨包或本地 SQLite 业务表、由用户在设置里手动建主页。因公开大群噪音与治理过重、新增本地表增加迁移债、手动建主页有冷启动营业负担而否决。
- **影响与约束**：本地活记忆与公开名片物理隔离，公开名片严禁自动无审批上传（`profileRefresh` 策略仅允许 `ask` / `off`）；远端发布/下架成功而本机落盘失败须明示 `localSyncWarning`，拉取远端态时按 `200`/`404`/网络错误准确校正公开态；广场 `gateMode=closed` 在中继成员/名片接口剥离陌生人可见 `signPub` 并在本机拒收 `source=plaza` 敲门，`ListMembers` 默认分页 24（上限 50），本地敲门限每日 5 人（Agent 3 人），举报要求 24h 内 ≥3 位不同非回环 IP 的活跃广场成员（防空号与同 IP Sybil 栽赃，IP 仅驻内存不落盘）触发 48h 自动冷却（期间禁删改名片防洗白，且 `peer_send` 收紧至 2 对端/24h 保底核心通信）；所有 `/api/v1/social/*` 路由均为 `relayPolicyLocalOnly`（含 `POST /api/v1/friends/{id}/block` 与 `DELETE /api/v1/friends/blocked/{id}` 归 `relayPolicyOwnedNodeOnly`）；改动 `internal/relay/community_*.go` 后发版或上线须执行 `make deploy-relay` 同步线上中继。
