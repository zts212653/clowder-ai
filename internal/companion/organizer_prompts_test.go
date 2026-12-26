package companion

import (
	"strings"
	"testing"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/i18n"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func TestOrganizerPromptsIncludeThreeTierActFirstBoundary(t *testing.T) {
	t.Parallel()
	now := time.Date(2026, 12, 20, 21, 0, 0, 0, time.UTC)

	zhSys, zhUsr := buildOrganizerPrompts(now, i18n.LocaleZhCN, Config{}, nil, nil, nil, nil, nil, store.CommonsLessonsSnapshot{})
	for _, want := range []string{
		"先做再说 · 三档边界",
		"第一档",
		"clowder companion loop done <id>",
		"第二档",
		"8 分钟",
		"clowder topic spawn",
		"--project",
		"--standalone",
		"--prompt",
		"loop update",
		"第三档",
		"git push",
		"发版/打 tag",
		"删除非临时资产",
		"对外发消息",
		"大额算力",
		"绝不擅自越界",
		`"$CLOWDER_BIN" project list`,
		`"$CLOWDER_BIN" topic spawn`,
		"--then",
		`"$CLOWDER_BIN" companion loop done <id>`,
		`"$CLOWDER_BIN" companion loop snooze <id> --due "<RFC3339|2d>"`,
		`"$CLOWDER_BIN" companion loop rm <id>...`,
	} {
		if !strings.Contains(zhSys, want) {
			t.Errorf("zh organizer system prompt missing %q", want)
		}
	}
	if !strings.Contains(zhUsr, "先做再说 · 三档边界") {
		t.Errorf("zh organizer user prompt missing closing three-tier instruction")
	}

	enSys, enUsr := buildOrganizerPrompts(now, i18n.LocaleEn, Config{}, nil, nil, nil, nil, nil, store.CommonsLessonsSnapshot{})
	for _, want := range []string{
		"Act-first · three-tier boundary",
		"Tier 1",
		"clowder companion loop done <id>",
		"Tier 2",
		"8-minute",
		"clowder topic spawn",
		"--project",
		"--standalone",
		"--prompt",
		"loop update",
		"Tier 3",
		"git push",
		"releases/tags",
		"deleting non-temporary assets",
		"external messages",
		"heavy compute",
		"never cross the line",
		`"$CLOWDER_BIN" project list`,
		`"$CLOWDER_BIN" topic spawn`,
		"--then",
		`"$CLOWDER_BIN" companion loop done <id>`,
		`"$CLOWDER_BIN" companion loop snooze <id> --due "<RFC3339|2d>"`,
		`"$CLOWDER_BIN" companion loop rm <id>...`,
	} {
		if !strings.Contains(enSys, want) {
			t.Errorf("en organizer system prompt missing %q", want)
		}
	}
	if !strings.Contains(enUsr, "act-first three-tier boundary") {
		t.Errorf("en organizer user prompt missing closing three-tier instruction")
	}
}

func TestOrganizerPromptsProtectRoleSummaryAndRejectLogs(t *testing.T) {
	t.Parallel()
	now := time.Date(2026, 12, 21, 10, 0, 0, 0, time.UTC)
	agents := []store.Agent{
		{
			ID:          "pm",
			Name:        "统筹猫",
			DisplayName: "统筹猫",
			Adapter:     "antigravity",
			Available:   true,
			Profile: store.AgentProfile{
				Summary:    "PM 统筹与跨岗位验收",
				AutoUpdate: true,
			},
		},
	}

	zhSys, zhUsr := buildOrganizerPrompts(now, i18n.LocaleZhCN, Config{}, nil, nil, agents, nil, nil, store.CommonsLessonsSnapshot{})
	for _, want := range []string{
		"严禁把单次需求、特定 PR 或一次性排查流水账写进去",
		"已有「一句话分工」时服务端会自动保留、不再覆写",
		"已有分工时勿传 `--summary` 覆写",
	} {
		if !strings.Contains(zhSys, want) {
			t.Errorf("zh organizer system prompt missing %q", want)
		}
	}
	if !strings.Contains(zhUsr, "一句话分工（已设定，自动整理保留不覆写）：PM 统筹与跨岗位验收") {
		t.Errorf("zh organizer user prompt missing protected summary annotation:\n%s", zhUsr)
	}

	enSys, enUsr := buildOrganizerPrompts(now, i18n.LocaleEn, Config{}, nil, nil, agents, nil, nil, store.CommonsLessonsSnapshot{})
	for _, want := range []string{
		"never log one-off features, specific PRs, or single-ticket troubleshooting",
		"when a member already has a role summary, the server preserves it",
		"omit `--summary` when already set",
	} {
		if !strings.Contains(enSys, want) {
			t.Errorf("en organizer system prompt missing %q", want)
		}
	}
	if !strings.Contains(enUsr, "Role summary (set · preserved on auto-update): PM 统筹与跨岗位验收") {
		t.Errorf("en organizer user prompt missing protected summary annotation:\n%s", enUsr)
	}
}

func TestOrganizerPromptsIncludeLessonsGatesAndOverview(t *testing.T) {
	t.Parallel()
	now := time.Date(2026, 12, 21, 19, 0, 0, 0, time.UTC)
	snap := store.CommonsLessonsSnapshot{
		TableExists: true,
		TotalCount:  12,
		Recurring: []store.CommonsLesson{
			{ID: 42, Day: "2026-12-20", AgentName: "斑斑·丰", OccurrenceCount: 3, Situation: "下游打补丁", Should: "先追上游根因"},
		},
		Recent: []store.CommonsLesson{
			{ID: 50, Day: "2026-12-21", AgentName: "砚砚", OccurrenceCount: 1, Situation: "发版顺手更本机", Should: "发版只交付远端产物"},
		},
	}

	zhSys, zhUsr := buildOrganizerPrompts(now, i18n.LocaleZhCN, Config{}, nil, nil, nil, nil, nil, snap)
	for _, want := range []string{
		"教训沉淀与复发升级",
		"两道严选门禁",
		"occurrence_count = occurrence_count + 1",
		"不为控条数删除历史记录",
		"优先结构执法",
		"CREATE TABLE IF NOT EXISTS lessons",
	} {
		if !strings.Contains(zhSys, want) {
			t.Errorf("zh organizer system prompt missing %q", want)
		}
	}
	for _, want := range []string{
		"共享教训档案概览",
		"当前累计教训：12 条",
		"`#42` [x3 · 2026-12-20 · 斑斑·丰] 下游打补丁 → 先追上游根因",
		"`#50` [x1 · 2026-12-21 · 砚砚] 发版顺手更本机 → 发版只交付远端产物",
	} {
		if !strings.Contains(zhUsr, want) {
			t.Errorf("zh organizer user prompt missing %q:\n%s", want, zhUsr)
		}
	}

	enSys, enUsr := buildOrganizerPrompts(now, i18n.LocaleEn, Config{}, nil, nil, nil, nil, nil, snap)
	for _, want := range []string{
		"Lessons capture & recurring escalation",
		"Two strict gates",
		"occurrence_count = occurrence_count + 1",
		"never delete old lessons to cap row count",
		"prefer structural enforcement",
		"CREATE TABLE IF NOT EXISTS lessons",
	} {
		if !strings.Contains(enSys, want) {
			t.Errorf("en organizer system prompt missing %q", want)
		}
	}
	for _, want := range []string{
		"Shared Lessons Archive",
		"Total archived lessons: 12",
		"`#42` [x3 · 2026-12-20 · 斑斑·丰] 下游打补丁 -> 先追上游根因",
		"`#50` [x1 · 2026-12-21 · 砚砚] 发版顺手更本机 -> 发版只交付远端产物",
	} {
		if !strings.Contains(enUsr, want) {
			t.Errorf("en organizer user prompt missing %q:\n%s", want, enUsr)
		}
	}

	_, emptyZhUsr := buildOrganizerPrompts(now, i18n.LocaleZhCN, Config{}, nil, nil, nil, nil, nil, store.CommonsLessonsSnapshot{})
	if !strings.Contains(emptyZhUsr, "暂无教训记录") {
		t.Errorf("empty zh organizer user prompt missing empty lessons note:\n%s", emptyZhUsr)
	}
	_, emptyEnUsr := buildOrganizerPrompts(now, i18n.LocaleEn, Config{}, nil, nil, nil, nil, nil, store.CommonsLessonsSnapshot{})
	if !strings.Contains(emptyEnUsr, "no lessons archived yet") {
		t.Errorf("empty en organizer user prompt missing empty lessons note:\n%s", emptyEnUsr)
	}
}

func TestOrganizerPromptsNoiseControlAndAntiFalseClose(t *testing.T) {
	t.Parallel()
	now := time.Date(2026, 12, 21, 20, 0, 0, 0, time.UTC)
	loops := []OpenLoop{
		{
			ID:               "lp-verify",
			Title:            "重建本机并实机复验修复",
			Desc:             "对齐源码并实机验证",
			Status:           "pending",
			SourceTopicID:    "topic-dev",
			SourceTopicTitle: "开发排查",
		},
	}
	loopTopicMsgs := map[string][]store.RecentCrossTopicMessage{
		"topic-dev": {
			{
				TopicID:     "topic-dev",
				TopicTitle:  "开发排查",
				SenderType:  store.SenderAgent,
				SenderName:  "斑斑",
				Content:     "已合入 main，单测通过",
				EffectiveAt: now,
			},
		},
	}

	zhSys, zhUsr := buildOrganizerPrompts(now, i18n.LocaleZhCN, Config{}, nil, loops, nil, nil, loopTopicMsgs, store.CommonsLessonsSnapshot{})
	for _, want := range []string{
		"正在连续正常推进、已有明确执行者的常规开发 / PR / CI / 审查任务默认不建挂念",
		"待人类决策、跨时段阻塞或用户显式嘱托复验/回访",
		"部署、升级、重建、实机复验类挂念必须见到版本变更或实测完成证据才能关闭",
		"严禁仅凭代码合入或来源话题“通过”关闭",
		"摘要含 `…` 截断、证据不足或相互冲突时，必须先用 `clowder session read` 查全原文或保守保留 `pending`",
		"不得仅因“不再需要跟进”关闭明确挂念",
	} {
		if !strings.Contains(zhSys, want) {
			t.Errorf("zh organizer system prompt missing %q", want)
		}
	}
	if !strings.Contains(zhUsr, "来源话题最新进展：（仅作线索；若含 `…` 截断或要求部署/升级/实机复验，先用 `clowder session read` 查原文，勿仅凭合入关闭）") {
		t.Errorf("zh organizer user prompt missing source-topic caution hint:\n%s", zhUsr)
	}

	enSys, enUsr := buildOrganizerPrompts(now, i18n.LocaleEn, Config{}, nil, loops, nil, nil, loopTopicMsgs, store.CommonsLessonsSnapshot{})
	for _, want := range []string{
		"Do not create follow-ups by default for routine development, PR, CI, or review tasks actively progressing with a clear owner",
		"awaiting human decisions, blocked across sessions, or explicitly requested for verification/follow-up",
		"deployment, upgrade, rebuild, or live-verification follow-ups require concrete evidence of a version change or completed verification",
		`never close them based solely on a code merge or a source topic saying "passed"`,
		"When a snippet is truncated with `…` or evidence is incomplete or conflicting, run `clowder session read` to inspect the full transcript or conservatively keep it `pending`",
		`never close an explicit follow-up merely on a vague judgment that it is "no longer needed"`,
	} {
		if !strings.Contains(enSys, want) {
			t.Errorf("en organizer system prompt missing %q", want)
		}
	}
	if !strings.Contains(enUsr, "Latest updates from source topic: (clues only; if truncated with `…` or requiring deployment/upgrade/live verification, run `clowder session read` first and do not close on merge alone)") {
		t.Errorf("en organizer user prompt missing source-topic caution hint:\n%s", enUsr)
	}
}

func TestOrganizerPromptsFoldLockedAgentProfiles(t *testing.T) {
	t.Parallel()
	now := time.Date(2026, 12, 21, 20, 0, 0, 0, time.UTC)
	agents := []store.Agent{
		{
			ID:          "locked-with-summary",
			Name:        "locked1",
			DisplayName: "砚砚",
			Adapter:     "codex",
			Model:       "gpt-6.3-astra",
			Available:   true,
			Profile: store.AgentProfile{
				Summary:     "严谨审校与反例打假",
				Strengths:   "LOCKED_STRENGTHS_SECRET_TOKEN",
				Cautions:    "LOCKED_CAUTIONS_SECRET_TOKEN",
				Personality: "LOCKED_PERSONALITY_SECRET_TOKEN",
				Moments:     "LOCKED_MOMENTS_SECRET_TOKEN",
				AutoUpdate:  false,
			},
		},
		{
			ID:          "locked-no-summary",
			Name:        "locked2",
			DisplayName: "黑豆",
			Adapter:     "grok",
			Available:   true,
			Profile: store.AgentProfile{
				Strengths:  "LOCKED_EMPTY_SUMMARY_STRENGTHS",
				AutoUpdate: false,
			},
		},
		{
			ID:          "unlocked-member",
			Name:        "unlocked1",
			DisplayName: "斑斑·丰",
			Adapter:     "antigravity",
			Model:       "gemini-4-neon",
			Available:   true,
			Profile: store.AgentProfile{
				Summary:     "全栈主力与快速落地",
				Strengths:   "UNLOCKED_STRENGTHS_VISIBLE",
				Cautions:    "UNLOCKED_CAUTIONS_VISIBLE",
				Personality: "UNLOCKED_PERSONALITY_VISIBLE",
				Moments:     "UNLOCKED_MOMENTS_VISIBLE",
				AutoUpdate:  true,
			},
		},
	}

	_, zhUsr := buildOrganizerPrompts(now, i18n.LocaleZhCN, Config{}, nil, nil, agents, nil, nil, store.CommonsLessonsSnapshot{})
	for _, want := range []string{
		"- `locked-with-summary` **砚砚**（`codex × gpt-6.3-astra` · [v0] · [已锁定·勿改]）：严谨审校与反例打假\n",
		"- `locked-no-summary` **黑豆**（`grok` · [v0] · [已锁定·勿改]）\n",
		"- `unlocked-member` **斑斑·丰**（`antigravity × gemini-4-neon` · [v0] · 可自动更新）\n",
		"一句话分工（已设定，自动整理保留不覆写）：全栈主力与快速落地",
		"UNLOCKED_STRENGTHS_VISIBLE",
		"UNLOCKED_CAUTIONS_VISIBLE",
		"UNLOCKED_PERSONALITY_VISIBLE",
		"UNLOCKED_MOMENTS_VISIBLE",
	} {
		if !strings.Contains(zhUsr, want) {
			t.Errorf("zh organizer user prompt missing %q:\n%s", want, zhUsr)
		}
	}
	for _, forbid := range []string{
		"LOCKED_STRENGTHS_SECRET_TOKEN",
		"LOCKED_CAUTIONS_SECRET_TOKEN",
		"LOCKED_PERSONALITY_SECRET_TOKEN",
		"LOCKED_MOMENTS_SECRET_TOKEN",
		"LOCKED_EMPTY_SUMMARY_STRENGTHS",
		"现有画像：（当前为空）",
	} {
		if strings.Contains(zhUsr, forbid) {
			t.Errorf("zh organizer user prompt leaked folded locked profile text %q:\n%s", forbid, zhUsr)
		}
	}

	_, enUsr := buildOrganizerPrompts(now, i18n.LocaleEn, Config{}, nil, nil, agents, nil, nil, store.CommonsLessonsSnapshot{})
	for _, want := range []string{
		"- `locked-with-summary` **砚砚** (`codex × gpt-6.3-astra` · [v0] · [Locked · Do not modify]): 严谨审校与反例打假\n",
		"- `locked-no-summary` **黑豆** (`grok` · [v0] · [Locked · Do not modify])\n",
		"- `unlocked-member` **斑斑·丰** (`antigravity × gemini-4-neon` · [v0] · Auto-update)\n",
		"Role summary (set · preserved on auto-update): 全栈主力与快速落地",
		"UNLOCKED_STRENGTHS_VISIBLE",
		"UNLOCKED_CAUTIONS_VISIBLE",
		"UNLOCKED_PERSONALITY_VISIBLE",
		"UNLOCKED_MOMENTS_VISIBLE",
	} {
		if !strings.Contains(enUsr, want) {
			t.Errorf("en organizer user prompt missing %q:\n%s", want, enUsr)
		}
	}
	for _, forbid := range []string{
		"LOCKED_STRENGTHS_SECRET_TOKEN",
		"LOCKED_CAUTIONS_SECRET_TOKEN",
		"LOCKED_PERSONALITY_SECRET_TOKEN",
		"LOCKED_MOMENTS_SECRET_TOKEN",
		"LOCKED_EMPTY_SUMMARY_STRENGTHS",
		"Current profile: (empty)",
	} {
		if strings.Contains(enUsr, forbid) {
			t.Errorf("en organizer user prompt leaked folded locked profile text %q:\n%s", forbid, enUsr)
		}
	}
}

func TestOrganizerPromptsHotColdMemoryAndNoSlotWording(t *testing.T) {
	t.Parallel()
	now := time.Date(2026, 12, 23, 0, 30, 0, 0, time.UTC)
	mems := defaultPresetMemories("antigravity")

	zhSys, zhUsr := buildOrganizerPrompts(now, i18n.LocaleZhCN, Config{}, mems, nil, nil, nil, nil, store.CommonsLessonsSnapshot{})
	for _, forbid := range []string{"槽位", "Memory Slots", "memory slot"} {
		if strings.Contains(zhSys, forbid) || strings.Contains(zhUsr, forbid) {
			t.Errorf("zh organizer prompt must not contain %q", forbid)
		}
	}
	for _, want := range []string{
		"超限写入会被服务端直接拒绝",
		"decisions",
		"hypotheses",
		"只留尚未证实",
		"热冷记忆分层流动",
		"热退冷",
		"冷升热",
		`"$CLOWDER_BIN" memory search`,
		`"$CLOWDER_BIN" memory list`,
		`"$CLOWDER_BIN" memory save --scope global`,
		`"$CLOWDER_BIN" memory forget`,
		"--scope project --topic",
		"严禁写入私聊",
	} {
		if !strings.Contains(zhSys, want) {
			t.Errorf("zh organizer system prompt missing %q", want)
		}
	}
	if !strings.Contains(zhUsr, "## 一、当前全部活记忆") || !strings.Contains(zhUsr, "`decisions` **近期拍板与生效口径**") {
		t.Errorf("zh organizer user prompt missing living memories heading or decisions item:\n%s", zhUsr)
	}
	if !strings.Contains(zhUsr, "clowder memory ...") {
		t.Errorf("zh organizer user prompt missing closing clowder memory hint:\n%s", zhUsr)
	}

	enSys, enUsr := buildOrganizerPrompts(now, i18n.LocaleEn, Config{}, mems, nil, nil, nil, nil, store.CommonsLessonsSnapshot{})
	for _, forbid := range []string{"槽位", "Memory Slots", "memory slot"} {
		if strings.Contains(enSys, forbid) || strings.Contains(enUsr, forbid) {
			t.Errorf("en organizer prompt must not contain %q", forbid)
		}
	}
	for _, want := range []string{
		"over-limit writes are rejected",
		"decisions",
		"hypotheses",
		"unverified",
		"Hot/Cold memory tiering",
		"Hot → Cold",
		"Cold → Hot",
		`"$CLOWDER_BIN" memory search`,
		`"$CLOWDER_BIN" memory list`,
		`"$CLOWDER_BIN" memory save --scope global`,
		`"$CLOWDER_BIN" memory forget`,
		"--scope project --topic",
		"never save private DMs",
	} {
		if !strings.Contains(enSys, want) {
			t.Errorf("en organizer system prompt missing %q", want)
		}
	}
	if !strings.Contains(enUsr, "## 1. Current Living Memories") || !strings.Contains(enUsr, "`decisions` **Recent Decisions & Active Conventions**") {
		t.Errorf("en organizer user prompt missing living memories heading or decisions item:\n%s", enUsr)
	}
	if !strings.Contains(enUsr, "`clowder memory ...`") {
		t.Errorf("en organizer user prompt missing closing clowder memory hint:\n%s", enUsr)
	}
}
