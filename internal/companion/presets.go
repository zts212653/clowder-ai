package companion

import (
	"slices"
	"strings"

	"github.com/meow-club/clowder-ai-air/internal/i18n"
)

type presetMemoryLocale struct {
	zhTitle       string
	enTitle       string
	legacyTitles  []string
	zhPrompt      string
	enPrompt      string
	legacyPrompts []string
}

var presetMemoryLocales = map[string]presetMemoryLocale{
	"persona": {
		zhTitle:  "人物画像",
		enTitle:  "User Profile",
		zhPrompt: "提炼性格底色、思维与决策风格、审美和沟通偏好，原地重写不堆过程。",
		enPrompt: "Distill core traits, thinking and decision style, aesthetic taste, and communication preferences; rewrite in place without logging process.",
	},
	"projects": {
		zhTitle:  "近期项目与看法",
		enTitle:  "Active Projects & Views",
		zhPrompt: "记录当前活跃主线、当前进度以及聊天中流露的真实评价与纠结点；近期硬拍板与生效口径归入 decisions，不混塞。",
		enPrompt: "Track active projects, current progress, candid opinions, and trade-offs expressed in conversation; keep recent hard decisions and active conventions in decisions instead.",
		legacyPrompts: []string{
			"记录当前活跃主线、进度以及聊天中流露的真实评价与纠结点。",
			"Track active projects, current progress, candid opinions, and trade-offs expressed in conversation.",
		},
	},
	"decisions": {
		zhTitle:  "近期拍板与生效口径",
		enTitle:  "Recent Decisions & Active Conventions",
		zhPrompt: "只记录近 1–2 周跨话题生效的硬决定、默认口径与阶段性约定，过时或已落入代码/文档即删，避免挤占 projects 和 boundary。",
		enPrompt: "Record only hard decisions, active conventions, and cross-topic defaults from the past 1–2 weeks; remove once outdated or codified in code/docs so projects and boundary stay clean.",
	},
	"northstar": {
		zhTitle:  "跨项目北极星",
		enTitle:  "North Star & Principles",
		zhPrompt: "穿透多个项目与历次推倒重来，提炼共通的终极期待与不可妥协的红线。",
		enPrompt: "Capture the overarching long-term goals and non-negotiable red lines that span across projects.",
	},
	"boundary": {
		zhTitle:  "相处边界",
		enTitle:  "Working Boundaries",
		zhPrompt: "记录长期稳定的沟通节奏、反感的催促或说教口吻、协作禁忌与明确不想被管的事；短期口径与临时拍板归入 decisions。",
		enPrompt: "Note stable communication cadence, tones to avoid (nagging/lecturing), collaboration boundaries, and areas to leave alone; put short-term conventions and recent decisions in decisions.",
		legacyPrompts: []string{
			"记录偏好的沟通节奏、反感的催促或说教口吻以及明确不想被管的事。",
			"Note preferred communication cadence, tones to avoid (nagging/lecturing), and areas the user explicitly wants left alone.",
		},
	},
	"life-goals": {
		zhTitle:  "生活目标与念想",
		enTitle:  "Personal Goals & Wishes",
		zhPrompt: "记录工作之外长期想做成的生活目标、习惯改善与真实进展。",
		enPrompt: "Record personal life goals, habit improvements, and genuine progress outside of work.",
	},
	"body": {
		zhTitle:  "身体与精力线索",
		enTitle:  "Health & Energy Cues",
		zhPrompt: "追踪作息波动、饮食与运动线索、近期不适（如头疼）及交叉印证的潜在诱因。",
		enPrompt: "Track sleep/schedule shifts, diet/exercise cues, recent discomfort, and cross-referenced potential triggers.",
	},
	"hypotheses": {
		zhTitle: "待求证猜想",
		enTitle: "Open Hypotheses",
		legacyTitles: []string{
			"行为模式与猜想",
			"Patterns & Hypotheses",
		},
		zhPrompt: "只留尚未证实的猜想、言行落差与待求证问题（附线索来源）；一旦证实即迁入 persona 或 boundary 并从此处原地删除，证伪直接删除，不与画像两头重复。",
		enPrompt: "Keep only unverified hypotheses, gaps between words and actions, and open questions to test (with clues); once confirmed, move into persona or boundary and delete from here; delete immediately if disproved—never duplicate persona.",
		legacyPrompts: []string{
			"捕捉言行落差、反复出现的借口与隐性诱因，标明证据来源与下次待求证的问题。",
			"Spot recurring patterns, excuses, or hidden triggers with concrete evidence and open questions to verify later.",
		},
	},
	"people": {
		zhTitle:  "关键人物与关系",
		enTitle:  "Key People & Relationships",
		zhPrompt: "记录聊天里反复出现的重要人物、协作角色与近期交集。",
		enPrompt: "Note important collaborators, family members, and recent interactions mentioned across conversations.",
	},
	"radar": {
		zhTitle:  "关注领域与兴趣",
		enTitle:  "Interests & Radar",
		zhPrompt: "记录长期关注的前沿生态、产品参考与生活兴趣。",
		enPrompt: "Track long-term areas of curiosity, product inspirations, and personal interests.",
	},
}

// LocalizedMemoryDisplay returns the localized (title, prompt) for display/prompt injection
// without ever mutating persisted memory records. User-edited titles/prompts are always preserved as-is.
func LocalizedMemoryDisplay(mem Memory, loc i18n.Locale) (string, string) {
	meta, ok := presetMemoryLocales[mem.ID]
	if !ok {
		return mem.Title, mem.Prompt
	}
	title := mem.Title
	trimmedTitle := strings.TrimSpace(mem.Title)
	if trimmedTitle == meta.zhTitle || trimmedTitle == meta.enTitle || slices.Contains(meta.legacyTitles, trimmedTitle) {
		title = i18n.Pick(loc, meta.zhTitle, meta.enTitle)
	}
	prompt := mem.Prompt
	trimmedPrompt := strings.TrimSpace(mem.Prompt)
	if trimmedPrompt == meta.zhPrompt || trimmedPrompt == meta.enPrompt || slices.Contains(meta.legacyPrompts, trimmedPrompt) {
		prompt = i18n.Pick(loc, meta.zhPrompt, meta.enPrompt)
	}
	return title, prompt
}

type presetMemorySpec struct {
	id        string
	maxChars  int
	allAgents bool
}

var defaultPresetMemorySpecs = []presetMemorySpec{
	{"persona", 200, true},
	{"projects", 250, true},
	{"decisions", 250, true},
	{"northstar", 200, true},
	{"boundary", 150, true},
	{"life-goals", 150, false},
	{"body", 180, false},
	{"hypotheses", 220, false},
	{"people", 150, false},
	{"radar", 150, false},
}

// backfillPresetIDs lists built-in presets introduced after the original 9-item starter set.
// Existing instances receive each ID at most once (tracked via Config.SeededPresetIDs) so
// user deletions and locks are always respected.
var backfillPresetIDs = []string{"decisions"}

func presetMemoryFromSpec(spec presetMemorySpec, mainAgentID string, sortOrder int) Memory {
	meta := presetMemoryLocales[spec.id]
	vis := []string{}
	if spec.allAgents {
		vis = []string{AllAgentsToken}
	} else if mainAgentID != "" {
		vis = []string{mainAgentID}
	}
	return Memory{
		ID:            spec.id,
		Title:         meta.zhTitle,
		Prompt:        meta.zhPrompt,
		MaxChars:      spec.maxChars,
		VisibleAgents: vis,
		AutoUpdate:    true,
		SyncCLI:       false,
		Content:       "",
		Sources:       []string{},
		SortOrder:     sortOrder,
	}
}

func presetMemoryByID(id, mainAgentID string) (Memory, bool) {
	for i, spec := range defaultPresetMemorySpecs {
		if spec.id == id {
			return presetMemoryFromSpec(spec, mainAgentID, i+1), true
		}
	}
	return Memory{}, false
}

// defaultPresetMemories returns the starter living memory definitions.
// All contents intentionally start empty: never fabricate facts before real conversations.
func defaultPresetMemories(mainAgentID string) []Memory {
	out := make([]Memory, 0, len(defaultPresetMemorySpecs))
	for i, spec := range defaultPresetMemorySpecs {
		out = append(out, presetMemoryFromSpec(spec, mainAgentID, i+1))
	}
	return out
}

func dailyTopicTitleForLocale(loc i18n.Locale) string {
	return i18n.Pick(loc, "伙伴", "Companion")
}

// normalizeLegacyDailyTopicTitle migrates historical default titles ("<name> · 日常",
// "<name> · Daily", "日常", "Daily") to pure "伙伴" / "Companion" in their original
// language. It is idempotent and preserves user-customized titles verbatim.
func normalizeLegacyDailyTopicTitle(title string) (string, bool) {
	trimmed := strings.TrimSpace(title)
	if trimmed == "" {
		return title, false
	}
	if trimmed == "日常" {
		return "伙伴", true
	}
	if trimmed == "Daily" {
		return "Companion", true
	}
	if strings.HasSuffix(trimmed, " · 日常") {
		if strings.TrimSpace(strings.TrimSuffix(trimmed, " · 日常")) != "" {
			return "伙伴", true
		}
	}
	if strings.HasSuffix(trimmed, " · Daily") {
		if strings.TrimSpace(strings.TrimSuffix(trimmed, " · Daily")) != "" {
			return "Companion", true
		}
	}
	return title, false
}
