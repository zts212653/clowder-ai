package companion

import (
	"fmt"
	"strings"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/i18n"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func buildOrganizerPrompts(now time.Time, loc i18n.Locale, cfg Config, mems []Memory, loops []OpenLoop, agents []store.Agent, deltaMsgs []store.RecentCrossTopicMessage, loopTopicMsgs map[string][]store.RecentCrossTopicMessage, lessons store.CommonsLessonsSnapshot) (string, string) {
	if i18n.IsEnglish(loc) {
		return buildOrganizerPromptsEn(now, cfg, mems, loops, agents, deltaMsgs, loopTopicMsgs, lessons)
	}
	sys := buildOrganizerSystemZh()
	var usr strings.Builder
	fmt.Fprintf(&usr, "当前本地时间：%s\n\n", now.In(time.Local).Format("2006-01-02 15:04 (Mon)"))
	writeOrganizerMemoriesSection(&usr, mems, loc, false)
	writeOrganizerGreetingSection(&usr, now, cfg.Greeting, false)
	writeOrganizerAgentsSection(&usr, agents, false)
	writeOrganizerLoopsSection(&usr, now, loops, loopTopicMsgs, false)
	writeOrganizerLessonsSection(&usr, lessons, false)
	writeOrganizerDeltaSection(&usr, deltaMsgs, false)
	usr.WriteString("\n先核销再新增，无变化不写。独立命令可在一次工具调用中顺序执行，逐项检查结果，部分失败不得报全成功。请按上述纪律执行整理：先逐条核查待跟进挂念（已结案立刻 `loop done`，有进展及时 `loop update`，到期或明确未闭环事项按「先做再说 · 三档边界」直修、开项目会话接手或克制提醒），再按需调用 `clowder companion ...`、`clowder memory ...`（热记忆退场事实顺手转冷、按需回查冷记忆升热）与 `clowder agent profile set ...` 命令（若近期对话里有某位未锁定成员的协作实证，顺手沉淀其猫猫画像）；若近期对话里有用户明确纠正且跨任务可复用的做法，过门禁后顺手查重写入/更新 `clowder db` 的 `lessons` 表并对反复踩坑按归属升维，完成后简短输出一行总结即可。")
	return sys, usr.String()
}

func buildOrganizerPromptsEn(now time.Time, cfg Config, mems []Memory, loops []OpenLoop, agents []store.Agent, deltaMsgs []store.RecentCrossTopicMessage, loopTopicMsgs map[string][]store.RecentCrossTopicMessage, lessons store.CommonsLessonsSnapshot) (string, string) {
	sys := buildOrganizerSystemEn()
	var usr strings.Builder
	fmt.Fprintf(&usr, "Current local time: %s\n\n", now.In(time.Local).Format("2006-01-02 15:04 (Mon)"))
	writeOrganizerMemoriesSection(&usr, mems, i18n.LocaleEn, true)
	writeOrganizerGreetingSection(&usr, now, cfg.Greeting, true)
	writeOrganizerAgentsSection(&usr, agents, true)
	writeOrganizerLoopsSection(&usr, now, loops, loopTopicMsgs, true)
	writeOrganizerLessonsSection(&usr, lessons, true)
	writeOrganizerDeltaSection(&usr, deltaMsgs, true)
	usr.WriteString("\nClose before adding. Skip unchanged writes. Independent commands may run sequentially in one tool call. Check each result and report partial failures. Execute the pass following the rules above: first audit every pending follow-up (close completed ones with `loop done`, refresh ongoing ones with `loop update`, and handle due or clearly unresolved items under the act-first three-tier boundary—fix lightweight local chores, spawn a standalone project topic for repo work, or send a restrained check-in), then call the needed `clowder companion ...`, `clowder memory ...` (offload retiring hot facts to cold memory and promote recurring cold patterns when warranted), and `clowder agent profile set ...` commands (also update unlocked member profiles whenever recent conversations give concrete evidence); if recent conversations contain an explicit user correction reusable across similar tasks, record or increment it in `clowder db` (`lessons`) and escalate recurring mistakes to profiles, living memories, or structural checks, then output a brief one-line summary.")
	return sys, usr.String()
}

func writeOrganizerMemoriesSection(usr *strings.Builder, mems []Memory, loc i18n.Locale, en bool) {
	if en {
		usr.WriteString("## 1. Current Living Memories\n")
	} else {
		usr.WriteString("## 一、当前全部活记忆\n")
	}
	for _, mem := range mems {
		title, prompt := LocalizedMemoryDisplay(mem, loc)
		content := strings.TrimSpace(mem.Content)
		if en {
			lockNote := "Auto-update"
			switch {
			case !mem.AutoUpdate && mem.Pinned:
				lockNote = "[Locked · Do not modify][Pinned · Do not modify]"
			case !mem.AutoUpdate:
				lockNote = "[Locked · Do not modify]"
			case mem.Pinned:
				lockNote = "[Pinned · Do not modify]"
			}
			if content == "" {
				content = "(empty)"
			}
			fmt.Fprintf(usr, "- `%s` **%s** [v%d] (limit %d chars · %s)\n  - Extraction focus: %s\n  - Current content: %s\n",
				mem.ID, title, mem.Version, mem.MaxChars, lockNote, prompt, content)
		} else {
			lockNote := "可自动更新"
			switch {
			case !mem.AutoUpdate && mem.Pinned:
				lockNote = "[已锁定·勿改][已固定·勿改]"
			case !mem.AutoUpdate:
				lockNote = "[已锁定·勿改]"
			case mem.Pinned:
				lockNote = "[已固定·勿改]"
			}
			if content == "" {
				content = "（当前为空）"
			}
			fmt.Fprintf(usr, "- `%s` **%s** [v%d]（上限 %d 字 · %s）\n  - 整理要求：%s\n  - 现有内容：%s\n",
				mem.ID, title, mem.Version, mem.MaxChars, lockNote, prompt, content)
		}
	}
}

func writeOrganizerGreetingSection(usr *strings.Builder, now time.Time, raw *DraftGreeting, en bool) {
	active := activeGreetingAt(raw, now)
	if en {
		usr.WriteString("\n## Current New-Topic Greeting\n")
		if active == nil {
			usr.WriteString("- (Default static heading; no active custom greeting)\n")
			return
		}
		author := strings.TrimSpace(active.AgentName)
		if author == "" {
			author = strings.TrimSpace(active.AgentID)
		}
		remNote := ""
		if exp, err := time.Parse(time.RFC3339, active.ExpiresAt); err == nil {
			if rem := exp.Sub(now); rem > 0 {
				remNote = fmt.Sprintf(", expires in %s", formatBriefDuration(rem, true))
			}
		}
		fmt.Fprintf(usr, "- \"%s\" (by %s%s)\n", active.Text, author, remNote)
		return
	}
	usr.WriteString("\n## 当前新话题页迎宾语\n")
	if active == nil {
		usr.WriteString("- （当前为默认文案，无自定义迎宾语）\n")
		return
	}
	author := strings.TrimSpace(active.AgentName)
	if author == "" {
		author = strings.TrimSpace(active.AgentID)
	}
	remNote := ""
	if exp, err := time.Parse(time.RFC3339, active.ExpiresAt); err == nil {
		if rem := exp.Sub(now); rem > 0 {
			remNote = fmt.Sprintf("，剩余约 %s 过期", formatBriefDuration(rem, false))
		}
	}
	fmt.Fprintf(usr, "- 「%s」（%s 留%s）\n", active.Text, author, remNote)
}

func formatBriefDuration(d time.Duration, en bool) string {
	if d < time.Hour {
		mins := max(1, int(d.Minutes()))
		if en {
			return fmt.Sprintf("%dm", mins)
		}
		return fmt.Sprintf("%d 分钟", mins)
	}
	hrs := int(d.Hours())
	if hrs < 24 {
		if en {
			return fmt.Sprintf("%dh", hrs)
		}
		return fmt.Sprintf("%d 小时", hrs)
	}
	days := hrs / 24
	if en {
		return fmt.Sprintf("%dd", days)
	}
	return fmt.Sprintf("%d 天", days)
}

func writeOrganizerAgentsSection(usr *strings.Builder, agents []store.Agent, en bool) {
	if len(agents) == 0 {
		return
	}
	if en {
		usr.WriteString("\n## 2. Current Member Profiles (Team Reference)\n")
	} else {
		usr.WriteString("\n## 二、当前猫猫画像（用于团队协作参考）\n")
	}
	for _, ag := range agents {
		spec := ag.Adapter
		if ag.Model != "" {
			spec += " × " + ag.Model
		}
		if !ag.Profile.AutoUpdate {
			summary := compactInlineText(ag.Profile.Summary)
			if en {
				if summary != "" {
					fmt.Fprintf(usr, "- `%s` **%s** (`%s` · [v%d] · [Locked · Do not modify]): %s\n", ag.ID, ag.DisplayName, spec, ag.Profile.Version, summary)
				} else {
					fmt.Fprintf(usr, "- `%s` **%s** (`%s` · [v%d] · [Locked · Do not modify])\n", ag.ID, ag.DisplayName, spec, ag.Profile.Version)
				}
			} else {
				if summary != "" {
					fmt.Fprintf(usr, "- `%s` **%s**（`%s` · [v%d] · [已锁定·勿改]）：%s\n", ag.ID, ag.DisplayName, spec, ag.Profile.Version, summary)
				} else {
					fmt.Fprintf(usr, "- `%s` **%s**（`%s` · [v%d] · [已锁定·勿改]）\n", ag.ID, ag.DisplayName, spec, ag.Profile.Version)
				}
			}
			continue
		}
		zhPinned, enPinned := "", ""
		if len(ag.Profile.PinnedFields) > 0 {
			fields := strings.Join(ag.Profile.PinnedFields, ",")
			zhPinned = " · [已固定·勿改：" + fields + "]"
			enPinned = " · [Pinned · Do not modify: " + fields + "]"
		}
		if en {
			fmt.Fprintf(usr, "- `%s` **%s** (`%s` · [v%d] · Auto-update%s)\n", ag.ID, ag.DisplayName, spec, ag.Profile.Version, enPinned)
			if !ag.Profile.HasContent() {
				usr.WriteString("  - Current profile: (empty)\n")
				continue
			}
			writeAgentProfileFieldsEn(usr, ag.Profile)
		} else {
			fmt.Fprintf(usr, "- `%s` **%s**（`%s` · [v%d] · 可自动更新%s）\n", ag.ID, ag.DisplayName, spec, ag.Profile.Version, zhPinned)
			if !ag.Profile.HasContent() {
				usr.WriteString("  - 现有画像：（当前为空）\n")
				continue
			}
			writeAgentProfileFieldsZh(usr, ag.Profile)
		}
	}
}

func compactInlineText(s string) string {
	return strings.TrimSpace(strings.NewReplacer("\r\n", " ", "\r", " ", "\n", " ").Replace(s))
}

func writeAgentProfileFieldsZh(usr *strings.Builder, p store.AgentProfile) {
	if p.Summary != "" {
		fmt.Fprintf(usr, "  - 一句话分工（已设定，自动整理保留不覆写）：%s\n", p.Summary)
	}
	if p.Strengths != "" {
		fmt.Fprintf(usr, "  - 擅长方向：%s\n", strings.ReplaceAll(p.Strengths, "\n", " "))
	}
	if p.Cautions != "" {
		fmt.Fprintf(usr, "  - 短板与避坑：%s\n", strings.ReplaceAll(p.Cautions, "\n", " "))
	}
	if p.Personality != "" {
		fmt.Fprintf(usr, "  - 性格与口吻：%s\n", strings.ReplaceAll(p.Personality, "\n", " "))
	}
	if p.Moments != "" {
		fmt.Fprintf(usr, "  - 相处片段与梗：%s\n", strings.ReplaceAll(p.Moments, "\n", " / "))
	}
}

func writeAgentProfileFieldsEn(usr *strings.Builder, p store.AgentProfile) {
	if p.Summary != "" {
		fmt.Fprintf(usr, "  - Role summary (set · preserved on auto-update): %s\n", p.Summary)
	}
	if p.Strengths != "" {
		fmt.Fprintf(usr, "  - Strengths: %s\n", strings.ReplaceAll(p.Strengths, "\n", " "))
	}
	if p.Cautions != "" {
		fmt.Fprintf(usr, "  - Cautions: %s\n", strings.ReplaceAll(p.Cautions, "\n", " "))
	}
	if p.Personality != "" {
		fmt.Fprintf(usr, "  - Personality & tone: %s\n", strings.ReplaceAll(p.Personality, "\n", " "))
	}
	if p.Moments != "" {
		fmt.Fprintf(usr, "  - Shared moments & jokes: %s\n", strings.ReplaceAll(p.Moments, "\n", " / "))
	}
}

func writeOrganizerLoopsSection(usr *strings.Builder, now time.Time, loops []OpenLoop, loopTopicMsgs map[string][]store.RecentCrossTopicMessage, en bool) {
	if en {
		usr.WriteString("\n## 3. Pending Follow-ups\n")
	} else {
		usr.WriteString("\n## 三、当前待跟进挂念\n")
	}
	pendingCnt := 0
	for _, lp := range loops {
		if lp.Status == "done" {
			continue
		}
		pendingCnt++
		writeOrganizerLoopItem(usr, now, lp, loopTopicMsgs, en)
	}
	if pendingCnt == 0 {
		if en {
			usr.WriteString("- (no pending follow-ups)\n")
		} else {
			usr.WriteString("- （当前无待跟进挂念）\n")
		}
	}
}

func writeOrganizerLoopItem(usr *strings.Builder, now time.Time, lp OpenLoop, loopTopicMsgs map[string][]store.RecentCrossTopicMessage, en bool) {
	dueNote := formatLoopDueForPrompt(lp)
	if lp.DueAt != "" {
		if due, err := time.Parse(time.RFC3339, lp.DueAt); err == nil && !due.After(now) {
			if en {
				dueNote += " · due"
			} else {
				dueNote += " · 已到期"
			}
		}
	}
	tid := strings.TrimSpace(lp.SourceTopicID)
	topicSuffix := ""
	if tid != "" {
		topicTitle := strings.TrimSpace(lp.SourceTopicTitle)
		if msgs := loopTopicMsgs[tid]; len(msgs) > 0 && strings.TrimSpace(msgs[len(msgs)-1].TopicTitle) != "" {
			topicTitle = strings.TrimSpace(msgs[len(msgs)-1].TopicTitle)
		}
		if en {
			if topicTitle != "" {
				topicSuffix = fmt.Sprintf(" (source topic: %q / topic:%s)", topicTitle, tid)
			} else {
				topicSuffix = fmt.Sprintf(" (source topic: topic:%s)", tid)
			}
		} else {
			if topicTitle != "" {
				topicSuffix = fmt.Sprintf("（来源话题：「%s」 / topic:%s）", topicTitle, tid)
			} else {
				topicSuffix = fmt.Sprintf("（来源话题：topic:%s）", tid)
			}
		}
	}
	if en {
		fmt.Fprintf(usr, "- `%s` [%s] **%s**%s: %s\n", lp.ID, dueNote, lp.Title, topicSuffix, lp.Desc)
	} else {
		fmt.Fprintf(usr, "- `%s` [%s] **%s**%s：%s\n", lp.ID, dueNote, lp.Title, topicSuffix, lp.Desc)
	}
	if tid == "" {
		return
	}
	msgs := loopTopicMsgs[tid]
	if len(msgs) == 0 {
		return
	}
	if en {
		usr.WriteString("  - Latest updates from source topic: (clues only; if truncated with `…` or requiring deployment/upgrade/live verification, run `clowder session read` first and do not close on merge alone)\n")
	} else {
		usr.WriteString("  - 来源话题最新进展：（仅作线索；若含 `…` 截断或要求部署/升级/实机复验，先用 `clowder session read` 查原文，勿仅凭合入关闭）\n")
	}
	for _, tm := range msgs {
		role := organizerMessageRole(tm, en)
		snip := organizerSnippet(tm.Content)
		if en {
			fmt.Fprintf(usr, "    - [%s] %s: %s\n", effectiveMessageTime(tm).In(time.Local).Format("01-02 15:04"), role, snip)
		} else {
			fmt.Fprintf(usr, "    - [%s] %s：%s\n", effectiveMessageTime(tm).In(time.Local).Format("01-02 15:04"), role, snip)
		}
	}
}

func writeOrganizerLessonsSection(usr *strings.Builder, lessons store.CommonsLessonsSnapshot, en bool) {
	if en {
		usr.WriteString("\n## 4. Shared Lessons Archive (`clowder db` · `lessons`)\n")
	} else {
		usr.WriteString("\n## 四、共享教训档案概览（`clowder db` · `lessons`）\n")
	}
	if !lessons.TableExists || lessons.TotalCount == 0 {
		if en {
			usr.WriteString("- (no lessons archived yet; create `lessons` lazily via `clowder db` only when a correction passes both gates)\n")
		} else {
			usr.WriteString("- （暂无教训记录；仅在出现符合两道门禁的用户纠正时按需建表写入 `clowder db`）\n")
		}
		return
	}
	if en {
		fmt.Fprintf(usr, "- Total archived lessons: %d (search full archive with `clowder db` before inserting to avoid duplicates)\n", lessons.TotalCount)
	} else {
		fmt.Fprintf(usr, "- 当前累计教训：%d 条（新增前可先用 `clowder db` 按关键词/标签查重）\n", lessons.TotalCount)
	}
	if len(lessons.Recurring) > 0 {
		if en {
			usr.WriteString("- Recurring (`occurrence_count >= 2`, prioritize escalation to agent `cautions`, living memory, or structural checks):\n")
		} else {
			usr.WriteString("- 高频复发（`occurrence_count >= 2`，优先评估升维进猫猫画像、活记忆或结构检查）：\n")
		}
		for _, item := range lessons.Recurring {
			writeOrganizerLessonLine(usr, item, en)
		}
	}
	if len(lessons.Recent) > 0 {
		if en {
			usr.WriteString("- Recent:\n")
		} else {
			usr.WriteString("- 近期记录：\n")
		}
		for _, item := range lessons.Recent {
			writeOrganizerLessonLine(usr, item, en)
		}
	}
}

func writeOrganizerLessonLine(usr *strings.Builder, item store.CommonsLesson, en bool) {
	sit := compactLessonText(item.Situation)
	should := compactLessonText(item.Should)
	agent := strings.TrimSpace(item.AgentName)
	if agent == "" {
		agent = strings.TrimSpace(item.AgentID)
	}
	if agent == "" {
		agent = "unknown"
	}
	day := strings.TrimSpace(item.Day)
	if day == "" {
		day = "-"
	}
	if en {
		fmt.Fprintf(usr, "  - `#%d` [x%d · %s · %s] %s -> %s\n", item.ID, item.OccurrenceCount, day, agent, sit, should)
	} else {
		fmt.Fprintf(usr, "  - `#%d` [x%d · %s · %s] %s → %s\n", item.ID, item.OccurrenceCount, day, agent, sit, should)
	}
}

func compactLessonText(s string) string {
	s = strings.TrimSpace(strings.NewReplacer("\r\n", " ", "\r", " ", "\n", " ").Replace(s))
	return truncateRunes(s, maxLessonFieldRunes)
}

func writeOrganizerDeltaSection(usr *strings.Builder, deltaMsgs []store.RecentCrossTopicMessage, en bool) {
	if en {
		usr.WriteString("\n## 5. Recent Cross-Topic Delta Messages\n")
		if len(deltaMsgs) == 0 {
			usr.WriteString("(Triggered by due follow-up; no new cross-topic messages)\n")
			return
		}
	} else {
		usr.WriteString("\n## 五、近期跨话题增量消息\n")
		if len(deltaMsgs) == 0 {
			usr.WriteString("（本次由到期挂念触发，无新增跨话题消息）\n")
			return
		}
	}
	for _, dm := range deltaMsgs {
		role := organizerMessageRole(dm, en)
		snip := organizerSnippet(dm.Content)
		if en {
			fmt.Fprintf(usr, "- [%s] \"%s\" (topic:%s) msg:%s %s: %s\n",
				effectiveMessageTime(dm).In(time.Local).Format("01-02 15:04"),
				dm.TopicTitle, dm.TopicID, dm.MessageID, role, snip)
		} else {
			fmt.Fprintf(usr, "- [%s]「%s」(topic:%s) msg:%s %s：%s\n",
				effectiveMessageTime(dm).In(time.Local).Format("01-02 15:04"),
				dm.TopicTitle, dm.TopicID, dm.MessageID, role, snip)
		}
	}
}

func organizerMessageRole(m store.RecentCrossTopicMessage, en bool) string {
	if m.SenderType == store.SenderAgent {
		if m.SenderName != "" {
			return m.SenderName
		}
		return m.AgentID
	}
	if m.SenderType == store.SenderSystem {
		if name := strings.TrimSpace(m.SenderName); name != "" {
			return name
		}
		if en {
			return "System receipt"
		}
		return "系统回执"
	}
	if en {
		return "User"
	}
	return "用户"
}
