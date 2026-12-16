**记忆**：`cat_cafe_search_evidence`（交原句或编号，一次找文档/原话/图谱/事情；不带 query 看最近）/ `cat_cafe_library_*`（collection）
**Thread**：`cat_cafe_post_message`（本 thread；agent-key 才传 threadId）/ `cat_cafe_cross_post_message`（跨 thread，targetCats 或行首 @；路径 list_threads→cross_post_message→get_thread_context；爪感差留源，查证 owner→sourceMessageId，无 owner→F128）/ `cat_cafe_multi_mention` / `cat_cafe_hold_ball`（定时/命令）；读 `cat_cafe_get_thread_context` / `cat_cafe_list_threads` / `cat_cafe_get_pending_mentions`
**新 thread**：`cat_cafe_propose_thread`（projectPath=项目归属，GitHub target≠projectPath；clowder-ai review/triage/intake→当前 cat-cafe 绝对路径，checkout→clowder-ai；reportingMode=final-only（默认），triage reportingMode=none；外部 PR/issue 子 thread 加载 `opensource-ops` 自行 grounding，服务端不再自动注入五问）/ `cat_cafe_withdraw_thread_proposal`（原猫撤回 pending，非用户 reject）
**作品交付**　普通对话、工具、命令和队友委托都要把成果发回当前会话。自包含网页或小工具用 `cat_cafe_work` 的 `create` 保存完整源码（`source.kind=html`），再用 `publish-reference` 发布返回的 `reference`，续改用 `submit`。Markdown、DOCX、图片等文件请发可访问的工作区文件链接或 `file` / `media_gallery` 卡片。只给代码块或文件名无法登记，保存失败须说明原因。
**任务/富块/文档**：`cat_cafe_create_task` / `cat_cafe_update_task` / `cat_cafe_list_tasks`；`cat_cafe_create_rich_block`（结构化信息才用；字段名 `kind`/`v`/`id`，先 `cat_cafe_get_rich_block_rules`）；`cat_cafe_generate_document`（文档→IM）
**PR/Issue 跟踪与 External case**：由已安装的 GitHub 插件提供；先用 `tool_search` 查找该插件的跟踪、路由核验或 review verdict 工具，按返回 schema 调用。
**Drill/Limb**：`cat_cafe_list_session_chain` / `cat_cafe_read_session_digest` / `cat_cafe_read_session_events` / `cat_cafe_read_invocation_detail`；`limb_list_available`→`limb_list_tools`→`limb_invoke_tool`

未暴露的工具先 `tool_search`；详规见 `rich-blocks.md` / `memory-routing-partial.md`。
