---
feature_ids: [F020]
related_features: []
topics: [voice, input, suite]
doc_kind: note
tips_exempt: "Renewed 2026-11-20: 语音输入快捷键通过现有语音设置、麦克风提示与命令速查即可发现；本次每日文档守护补记 PR #7275（Qwen3-ASR 系统提示传参与停止后优先最终转写），不新增独立界面入口。"
created: 2026-02-26
---

# F020: 语音输入 M1 MVP

> **Status**: done | **Owner**: 三猫
> **Created**: 2026-02-26

## Why
- operator需求 2026-02-11
- Voice Input design
- Voice Input design + operator 2026-02-15
- operator 2026-02-15

## What
- **F20**: 麦克风录音 → 本地 Whisper ASR → 术语纠错 → 填入 textarea → 手动发送。动态按钮 (🎤/▶/⏹/⏳)。Maine Coon 2 轮 review 通过 (P1 安全边界 + P1 启动入口 + P2 stream 泄露)。设计: 2026-02-11-voice-input-design.md，commit 965b569
- **2026-11-19 聊天录音（#7288）**：在聊天输入框用「选择麦克风」切换设备，选择保存在当前浏览器。经典界面有草稿或有猫在运行时也能换麦。录音一直没有可测声音时，停止后显示「没收到声音」和这段录音实际使用的设备。浏览器隐藏设备名或拒绝权限时直接提示，已选设备不可用时可以选择其他设备或切回浏览器默认。
- **2026-11-19 Qwen3-ASR 热词传参与最终转写优先（[#7275](https://github.com/zts212653/clowder-ai/pull/7275)，merge `2e8f026779`）**：`scripts/services/qwen_asr_backend.py` 将录音提示词改以 `system_prompt` 传给 `generate_transcription`（原 `context` 键被过滤）；`useVoiceInput.ts` 缩短默认 `DEFAULT_PROMPT` 且录音中一次只允许一个预览请求，停止录音时取消在途预览；`scripts/services/whisper-api.py` 在加锁推理前检查 `request.is_disconnected()` 并返回 HTTP 499 丢弃已断开的上传请求，避免旧预览拖慢最终转写；`transcription-corrector.ts` 仅在显式语音 `@` 提及语境下对已注册猫昵称解析同音字，避免无条件改写普通词句。（已合入 main 并通过本地合成语音与隔离 Qwen3-ASR 回归；boot97 `3d54e71475` 加载后已完成转写热词真人核收——You 切回内置麦在聊天框实录并正确识别猫名与 GitHub / pull request / TypeScript API，见 `[thread-id]#private-source-id` 与 `[thread-id]#private-source-id`；Task1143 仅余 TTS 首句延迟留待后续。）
- **2026-11-20 网页听写**：聊天、引用批注、设置和工作台的可编辑文件共用 ⌥V。按一次开始，再按一次停止，文字插入开始时的编辑位置，可撤销。页面顶部统一显示听写状态。引用批注也可以点麦克风开始和停止。在「设置 → 语音」可改快捷键，也可为 Qwen3-ASR 指定中文、英文或自动检测。
- **F20b**: 1ec0910 + 23a5c30 — requestData() 轮询 + partialTranscript + streamSeqRef 竞态保护。
- **F20c**: 已独立实现为 relay-station 平级项目（非 cat-cafe 子包）。macOS 全局热键（⌥Space）+ Whisper 转写 + 术语纠正 + 打字到任意 app。
- **F20d**: CatCafeHub "语音设置" tab：可编辑术语纠正表 + initial_prompt 编辑 + 语言选择。内置词典 + localStorage 用户自定义合并。计划: 2026-02-15-voice-accuracy-and-system-whisper.md Phase B
- **F20e**: 语音 ASR 自修正 — 干掉 LLM 后修中间人。前端标记 `isVoiceInput: true`，system prompt 注入提示大模型"这条消息来自语音输入，可能有识别错误，请自行理解原意"。大模型本身有完整上下文（项目术语、猫名、feature 编号），是最好的后修者，零额外延迟零额外成本。LLM 后修服务（`scripts/llm-postprocess-*`）保留但不再用于语音后修。起因：Qwen3.5 35B MoE 无上下文时把"magic word"修不回来，而主模型天然理解。2026-03-13 operator提出。
- **F20f**: ASR streaming 质量退化修复。**根因**：`useVoiceInput.ts` 的 streaming 逻辑每 3 秒把全部累积 chunks 拼成 blob 重新发给 ASR（Qwen3-ASR），音频越长质量越差（幻觉、乱码、奇怪符号）。Qwen3-ASR 还多一步 ffmpeg 转 WAV，长音频开销更大。**修复方向**：前端改增量发送（只发最近 chunk，不重发历史音频）；加 backpressure（上一次转写没完成不发下一次）。Qwen3-ASR 可调参数有限（仅 `context`），优化主要在前端。2026-03-13 operator发现录音越长识别越差。

## Acceptance Criteria
- [x] AC-A1: 本文档已补齐模板核心结构（Status/Why/What/Dependencies/Risk/Timeline）。

## Key Decisions
- Phase B

## Dependencies
- **Related**: 无
- 无显式依赖声明

## Risk
| 风险 | 缓解 |
|------|------|
| 历史文档口径与当前实现可能漂移 | 在 F094 批次里持续复跑审计脚本并按批次回填 |
