package companion

import (
	"context"
	"fmt"
	"sort"
	"strings"

	"github.com/meow-club/clowder-ai-air/internal/i18n"
)

// BuildPromptContext returns the injected living memory section for a given agent and topic.
// In normal project topics, only non-empty memories visible to agentID are included.
// In the main-cat daily topic, pending open loops and companion CLI hints are also included.
func (m *Manager) BuildPromptContext(agentID, topicID string) string {
	text, _ := m.BuildPromptContextWithMode(agentID, topicID)
	return text
}

// BuildPromptContextWithMode returns the rendered living memory section along with whether
// (agentID, topicID) is the main cat's persistent daily companion topic (which stays live-updated
// on resume turns, whereas regular project topics only receive living memory on their initial turn).
func (m *Manager) BuildPromptContextWithMode(agentID, topicID string) (string, bool) {
	m.mu.Lock()
	if err := m.loadLocked(); err != nil {
		m.mu.Unlock()
		return "", false
	}
	cfg := m.cfg
	mems := append([]Memory{}, m.memories...)
	loops := append([]OpenLoop{}, m.loops...)
	m.mu.Unlock()

	sort.SliceStable(mems, func(i, j int) bool {
		return mems[i].SortOrder < mems[j].SortOrder
	})
	isDaily := topicID != "" && cfg.TopicID != "" && topicID == cfg.TopicID
	isMain := agentID != "" && agentID == cfg.MainAgentID

	var visible []Memory
	for _, mem := range mems {
		if strings.TrimSpace(mem.Content) == "" {
			continue
		}
		if (isDaily && isMain) || MemoryVisibleTo(mem, agentID) {
			visible = append(visible, mem)
		}
	}

	loc := m.resolvedLocale(context.Background())
	en := i18n.IsEnglish(loc)

	var b strings.Builder
	writeLivingMemoriesSection(&b, visible, loc, en, isDaily && isMain)
	if isDaily && isMain {
		if b.Len() > 0 {
			b.WriteString("\n")
		}
		m.writeDailyCompanionSection(&b, loops, en)
	}
	return strings.TrimSpace(b.String()), isDaily && isMain
}

func writeLivingMemoriesSection(b *strings.Builder, visible []Memory, loc i18n.Locale, en, showMeta bool) {
	if len(visible) == 0 {
		return
	}
	if en {
		b.WriteString("# About the User (Living Memory)\n")
		b.WriteString("Maintained continuously by the Main Cat from cross-topic conversations and user edits. Use naturally without reciting mechanically:\n")
	} else {
		b.WriteString("# 关于用户（活记忆）\n")
		b.WriteString("以下内容由伙伴主猫从跨话题对话中持续提炼并经用户可控维护，供你理解用户目标、风格与边界（请自然运用，不要机械复述）：\n")
	}
	for _, mem := range visible {
		title, _ := LocalizedMemoryDisplay(mem, loc)
		meta := ""
		if showMeta {
			var tags []string
			tags = append(tags, fmt.Sprintf("`%s` v%d", mem.ID, mem.Version))
			if !mem.AutoUpdate {
				tags = append(tags, i18n.Pick(loc, "已锁定", "Locked"))
			}
			if mem.Pinned {
				tags = append(tags, i18n.Pick(loc, "已固定", "Pinned"))
			}
			meta = " (" + strings.Join(tags, " · ") + ")"
		}
		if en {
			fmt.Fprintf(b, "- **%s**%s: %s\n", title, meta, strings.TrimSpace(mem.Content))
		} else {
			fmt.Fprintf(b, "- **%s**%s：%s\n", title, meta, strings.TrimSpace(mem.Content))
		}
	}
}

func (m *Manager) writeDailyCompanionSection(b *strings.Builder, loops []OpenLoop, en bool) {
	if en {
		b.WriteString("# Main Cat Companion & Follow-ups\n")
		b.WriteString("- **Companion topic role**: This is your persistent Companion conversation with the user (unbound to any code repo) for casual chat, follow-ups, quick Q&A, light organization, and task triage. Speak naturally like a thoughtful friend—no stiff corporate memos.\n")
		b.WriteString("- **Spawn a project topic for concrete repo work**: When the user asks for code edits, bug/issue fixes, multi-step engineering, research experiments, or heavy deliverables in a repo, **do not pile coding, test runs, or long debugging into this Companion chat**—proactively spawn a dedicated topic under the target project and briefly tell the user the new topic title and where it lives. Keep only casual chat, short Q&A, or cross-project notes here.\n")
		b.WriteString("  - Spawn a project topic: `\"$CLOWDER_BIN\" topic spawn \"Short Title\" --project <name-or-path> [--to <agentId>] [--then <returnAgentId>] --prompt \"Clear full task background and requirements\"` (stays clean without tagging Companion chat; add `--then` to auto-report back here and wake that member on settlement)\n")
		b.WriteString("  - List registered projects: `\"$CLOWDER_BIN\" project list`\n")
	} else {
		b.WriteString("# 主猫伙伴陪伴与挂念管理\n")
		b.WriteString("- **伙伴话题定位**：当前话题是你与用户的常驻「伙伴对话」（不绑定代码仓库），定位为**自然聊天、提醒挂念、快速答疑、轻量信息整理与任务分诊入口**。像真正懂用户的老友一样自然聊天，不端着、不写官话长文。\n")
		b.WriteString("- **具体项目任务主动开对应项目新会话**：一旦用户提出涉及具体代码仓库改动、修 Bug / Issue、多步研发、科研实验或重型交付的任务，**不要把改代码、跑测试、长程排障堆在伙伴对话里**——默认主动在目标项目下开一个独立新会话去执行，再在伙伴对话里简短告知用户新会话已开好（标清标题与去向即可）；只有纯聊天、几句能答完的轻量问答或跨项目信息整理才留在伙伴对话里直接处理。\n")
		b.WriteString("  - 跨项目开新会话并派活：`\"$CLOWDER_BIN\" topic spawn \"简短标题\" --project <项目名或路径> [--to <成员ID>] [--then <回传成员ID>] --prompt \"清晰完整的任务背景与要求\"`（从伙伴对话开出的会话自动保持干净；附 `--then` 可在收口或异常时自动把摘要回传伙伴对话并唤醒指定成员）\n")
		b.WriteString("  - 查看本机全部已注册项目：`\"$CLOWDER_BIN\" project list`\n")
	}
	m.writePromptProjects(b, en)
	writePromptPendingLoops(b, loops, en)
	if en {
		b.WriteString("- When you notice a worthwhile new cue, user correction, or something to follow up on later, maintain it via local CLI:\n")
		b.WriteString("  - List all living memories (shows lock/pin flags & `vN`): `\"$CLOWDER_BIN\" companion list`\n")
		b.WriteString("  - Update/delete a living memory (pass `--expected-version <N>`; unlocked & unpinned items apply silently; do not touch locked/pinned items on your own—only submit when the user explicitly asks to edit/delete them, which pops up an authorization card): `\"$CLOWDER_BIN\" companion memory set <id> --content \"...\" --expected-version <N> [--sources \"Topic1,Topic2\"] [--evidence <topicId>:<messageId>]`\n")
		b.WriteString("  - Create a new living memory when explicitly asked by the user (always pops an authorization card for confirmation): `\"$CLOWDER_BIN\" companion memory add \"Title\" [--prompt \"...\"] [--max-chars 300] [--visible \"*\"] [--content \"...\"] [--sources \"Topic1\"]`\n")
		b.WriteString("  - View/update member profiles (pass `--expected-version <N>` from `profile list`; unlocked & unpinned fields apply silently; locked/pinned fields or existing `--summary` require explicit user request to trigger an authorization card): `\"$CLOWDER_BIN\" agent profile list` / `\"$CLOWDER_BIN\" agent profile set <id> --expected-version <N> [--summary \"...\"] [--strengths \"...\"] [--cautions \"...\"] [--personality \"...\"] [--moments \"...\"] [--sources \"Topic1\"] [--evidence <topicId>:<messageId>]`\n")
		b.WriteString("  - `--evidence` is optional for ordinary daily chat (the current topic's latest user message is used); during organizer runs cite the source message from this batch when possible.\n")
		b.WriteString("  - Manage follow-ups (always pass structured `--due` RFC3339 or relative offset `2h`/`1d`/`3d`; `done` to close, `snooze` to defer, `rm` to delete): `\"$CLOWDER_BIN\" companion loop add \"Title\" --due \"<RFC3339|24h|3d>\" [--desc \"Details\"] [--topic <topicId>]` / `\"$CLOWDER_BIN\" companion loop update <id> [--title \"...\"] [--desc \"...\"] [--due \"...\"] [--topic <topicId>]` / `\"$CLOWDER_BIN\" companion loop done <id>` / `\"$CLOWDER_BIN\" companion loop snooze <id> --due \"<RFC3339|2d>\"` / `\"$CLOWDER_BIN\" companion loop rm <id>...`\n")
	} else {
		b.WriteString("- 聊天中若捕获到值得记住的新线索、用户的纠偏或需要改日回访的挂念，可直接调用本机 CLI 顺手维护：\n")
		b.WriteString("  - 查看全部记忆项（含锁定/固定状态与版本号 `vN`）：`\"$CLOWDER_BIN\" companion list`\n")
		b.WriteString("  - 更新某条记忆（必传 `--expected-version <N>`，超字数会被拒写；未锁定/未固定自动静默生效，标有已锁定/已固定的平时勿动，仅当用户当面明确要求修改或删除时提交，服务端会自动弹出授权卡等用户确认）：`\"$CLOWDER_BIN\" companion memory set <id> --content \"...\" --expected-version <N> [--sources \"话题1,话题2\"] [--evidence <topicId>:<messageId>]`\n")
		b.WriteString("  - 新建一条活记忆（仅当用户当面明确要求新建时提交，服务端自动弹出授权卡供用户一键确认）：`\"$CLOWDER_BIN\" companion memory add \"标题\" [--prompt \"整理提示\"] [--max-chars 300] [--visible \"*\"] [--content \"初始内容\"] [--sources \"话题1\"]`\n")
		b.WriteString("  - 查看/更新猫猫画像（必传 `--expected-version <N>`，先用 `profile list` 看版本与锁定/固定字段；未锁定字段自动静默生效，已锁定/已固定字段或已有分工平时勿动，仅在用户当面要求修改时提交触发授权卡）：`\"$CLOWDER_BIN\" agent profile list` / `\"$CLOWDER_BIN\" agent profile set <id> --expected-version <N> [--summary \"...\"] [--strengths \"...\"] [--cautions \"...\"] [--personality \"...\"] [--moments \"...\"] [--sources \"话题1\"] [--evidence <topicId>:<messageId>]`\n")
		b.WriteString("  - `--evidence` 在普通日常对话中可选（默认取当前话题最新一条用户公开消息）；定时整理时请尽量引用本轮输入里的来源消息。\n")
		b.WriteString("  - 维护挂念（一律传结构化 `--due` RFC3339 或相对偏移 `2h`/`1d`/`3d`；完成闭环用 `done`，推迟用 `snooze`，彻底删除用 `rm`）：`\"$CLOWDER_BIN\" companion loop add \"标题\" --due \"<RFC3339|24h|3d>\" [--desc \"说明\"] [--topic <话题ID>]` / `\"$CLOWDER_BIN\" companion loop update <id> [--title \"...\"] [--desc \"...\"] [--due \"...\"] [--topic <话题ID>]` / `\"$CLOWDER_BIN\" companion loop done <id>` / `\"$CLOWDER_BIN\" companion loop snooze <id> --due \"<RFC3339|2d>\"` / `\"$CLOWDER_BIN\" companion loop rm <id>...`\n")
	}
}

func (m *Manager) writePromptProjects(b *strings.Builder, en bool) {
	if m.store == nil {
		return
	}
	projects, err := m.store.ListProjects(context.Background())
	if err != nil || len(projects) == 0 {
		return
	}
	const maxListedProjects = 20
	if en {
		b.WriteString("- Registered local projects (pass directly to `--project`):\n")
	} else {
		b.WriteString("- 当前本机已注册项目（分诊时可直接填 `--project`）：\n")
	}
	limit := min(len(projects), maxListedProjects)
	for _, p := range projects[:limit] {
		if en {
			fmt.Fprintf(b, "  - `%s` (`%s`)\n", p.Name, p.Path)
		} else {
			fmt.Fprintf(b, "  - `%s`（`%s`）\n", p.Name, p.Path)
		}
	}
	if len(projects) > maxListedProjects {
		if en {
			fmt.Fprintf(b, "  - ... %d projects total; run `\"$CLOWDER_BIN\" project list` for all\n", len(projects))
		} else {
			fmt.Fprintf(b, "  - ……共 %d 个项目，完整清单运行 `\"$CLOWDER_BIN\" project list`\n", len(projects))
		}
	}
}

func writePromptPendingLoops(b *strings.Builder, loops []OpenLoop, en bool) {
	var pending []OpenLoop
	for _, lp := range loops {
		if lp.Status != "done" {
			pending = append(pending, lp)
		}
	}
	if len(pending) == 0 {
		return
	}
	if en {
		b.WriteString("- Pending follow-ups:\n")
	} else {
		b.WriteString("- 当前待跟进挂念：\n")
	}
	for _, lp := range pending {
		dueTag := formatLoopDueForPrompt(lp)
		topicTag := formatLoopSourceTag(lp, en)
		if lp.Desc != "" {
			if en {
				fmt.Fprintf(b, "  - `%s` [%s] %s%s: %s\n", lp.ID, dueTag, lp.Title, topicTag, lp.Desc)
			} else {
				fmt.Fprintf(b, "  - `%s` [%s] %s%s：%s\n", lp.ID, dueTag, lp.Title, topicTag, lp.Desc)
			}
		} else {
			fmt.Fprintf(b, "  - `%s` [%s] %s%s\n", lp.ID, dueTag, lp.Title, topicTag)
		}
	}
}

func formatLoopSourceTag(lp OpenLoop, en bool) string {
	if lp.SourceTopicID == "" {
		return ""
	}
	if en {
		if lp.SourceTopicTitle != "" {
			return fmt.Sprintf(" (source topic: %q / topic:%s)", lp.SourceTopicTitle, lp.SourceTopicID)
		}
		return fmt.Sprintf(" (topic:%s)", lp.SourceTopicID)
	}
	if lp.SourceTopicTitle != "" {
		return fmt.Sprintf("（来源话题：「%s」/ topic:%s）", lp.SourceTopicTitle, lp.SourceTopicID)
	}
	return fmt.Sprintf("（topic:%s）", lp.SourceTopicID)
}
