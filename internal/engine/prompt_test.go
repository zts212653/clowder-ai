package engine

import (
	"context"
	"fmt"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/i18n"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func testExternalEventPrompt(m store.Message, loc i18n.Locale) string {
	return formatExternalEventPromptForLocaleWithOpts(m, loc, "", "")
}

func testBuildSystemPrompt(self store.Agent, topic store.Topic, allAgents []store.Agent, cliEnabled bool, _ []string) string {
	return BuildSystemPromptWithLineageAndLocale(self, topic, allAgents, cliEnabled, TopicLineageContext{}, i18n.LocaleZhCN)
}

func buildSystemPromptForOS(self store.Agent, topic store.Topic, allAgents []store.Agent, cliEnabled bool, lineage TopicLineageContext, goos string) string {
	return buildSystemPromptForOSLocale(self, topic, allAgents, cliEnabled, lineage, goos, i18n.LocaleZhCN)
}

func buildSystemPromptForOSEn(self store.Agent, topic store.Topic, allAgents []store.Agent, cliEnabled bool, lineage TopicLineageContext, goos string) string {
	return buildSystemPromptForOSLocale(self, topic, allAgents, cliEnabled, lineage, goos, i18n.LocaleEn)
}

func testBuildTurnPrompt(
	self store.Agent,
	agentNames map[string]string,
	allMessages []store.Message,
	seenIDs map[string]bool,
	hasSession bool,
	trigger store.Message,
	critique bool,
	handoffGoal string,
	historyBudgetRunes int,
	perMsgBudgetRunes int,
	loc i18n.Locale,
	renderEvent func(store.Message, i18n.Locale) string,
	concurrentPeers ...ConcurrentPeerHint,
) TurnPromptResult {
	replyCh := normalizeChannel(trigger.Channel)
	if replyCh == store.ChannelDM && trigger.Action != nil && (trigger.Action.Action == "handoff" || trigger.Action.Action == "parallel") {
		replyCh = store.ChannelPublic
	}
	if renderEvent == nil {
		renderEvent = testExternalEventPrompt
	}
	return buildTurnPromptForChannel(
		self, agentNames, allMessages, seenIDs, hasSession, trigger,
		replyCh, critique, handoffGoal, historyBudgetRunes, perMsgBudgetRunes, loc, renderEvent, concurrentPeers...,
	)
}

func TestBuildSystemPromptOSCLISyntax(t *testing.T) {
	t.Parallel()
	self := store.Agent{ID: "codex", Name: "codex", DisplayName: "砚砚", Adapter: "codex", Available: true}
	peer := store.Agent{ID: "claude", Name: "claude", DisplayName: "宪宪", Adapter: "claude", Available: true}
	topic := store.Topic{ID: "t1", LeadAgentID: "codex"}

	winPrompt := buildSystemPromptForOS(self, topic, []store.Agent{self, peer}, true, TopicLineageContext{}, "windows")
	for _, want := range []string{
		"必须保存为文件",
		"内嵌预览、外部页面或 MCP 链接不能代替交稿",
		`& "$env:CLOWDER_BIN" ping`,
		`& "$env:CLOWDER_BIN" handoff`,
		`& "$env:CLOWDER_BIN" db`,
		`& "$env:CLOWDER_BIN" peer send`,
		`& "$env:CLOWDER_BIN" work publish`,
		`$env:CLOWDER_VISUAL_DIR`,
		`$env:CLOWDER_SCRATCH_DIR`,
		`"clowder:$($env:CLOWDER_TOPIC_ID)"`,
	} {
		if !strings.Contains(winPrompt, want) {
			t.Errorf("windows system prompt missing %q", want)
		}
	}

	unixPrompt := buildSystemPromptForOS(self, topic, []store.Agent{self, peer}, true, TopicLineageContext{}, "darwin")
	for _, want := range []string{
		`"$CLOWDER_BIN" ping`,
		`"$CLOWDER_BIN" handoff`,
		`"$CLOWDER_BIN" db`,
		`$CLOWDER_VISUAL_DIR`,
		`$CLOWDER_SCRATCH_DIR`,
		`"clowder:$CLOWDER_TOPIC_ID"`,
	} {
		if !strings.Contains(unixPrompt, want) {
			t.Errorf("darwin system prompt missing %q", want)
		}
	}
	if strings.Contains(unixPrompt, `$env:CLOWDER_BIN`) {
		t.Errorf("darwin system prompt should not contain PowerShell syntax")
	}
}

func TestBuildSystemPromptWindowsSilentBackgroundRule(t *testing.T) {
	t.Parallel()
	self := store.Agent{ID: "codex", Name: "codex", DisplayName: "砚砚", Adapter: "codex", Available: true}
	topic := store.Topic{ID: "t1", Title: "后台静默"}

	cases := []struct {
		name       string
		goos       string
		cliEnabled bool
		english    bool
		heading    string
		rule       string
		keywords   []string
	}{
		{
			name: "zh windows with cli", goos: "windows", cliEnabled: true,
			heading: "# 你的身份与运行环境", rule: "- Windows 后台静默约束：",
			keywords: []string{"ProcessStartInfo", "UseShellExecute=false", "CreateNoWindow=true", "Start-Process", "Playwright", "headless", "严禁绕过系统安全检查", "Windows 防火墙弹窗", "127.0.0.1", "0.0.0.0", "::", ":port", "CLI/DLL"},
		},
		{
			name: "zh windows without cli", goos: "windows", cliEnabled: false,
			heading: "# 你的身份与运行环境", rule: "- Windows 后台静默约束：",
			keywords: []string{"ProcessStartInfo", "headless", "严禁绕过系统安全检查", "Windows 防火墙弹窗", "127.0.0.1", "0.0.0.0", "::", ":port", "CLI/DLL"},
		},
		{
			name: "en windows with cli", goos: "windows", cliEnabled: true, english: true,
			heading: "# Identity & Runtime Environment", rule: "- Windows silent-background rule:",
			keywords: []string{"ProcessStartInfo", "UseShellExecute=false", "CreateNoWindow=true", "Start-Process", "Playwright", "headless", "never bypass OS security checks", "Windows Firewall prompts", "127.0.0.1", "0.0.0.0", "::", ":port", "CLI/DLL"},
		},
		{
			name: "en windows without cli", goos: "windows", cliEnabled: false, english: true,
			heading: "# Identity & Runtime Environment", rule: "- Windows silent-background rule:",
			keywords: []string{"ProcessStartInfo", "headless", "never bypass OS security checks", "Windows Firewall prompts", "127.0.0.1", "0.0.0.0", "::", ":port", "CLI/DLL"},
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			var prompt string
			if tc.english {
				prompt = buildSystemPromptForOSEn(self, topic, []store.Agent{self}, tc.cliEnabled, TopicLineageContext{}, tc.goos)
			} else {
				prompt = buildSystemPromptForOS(self, topic, []store.Agent{self}, tc.cliEnabled, TopicLineageContext{}, tc.goos)
			}
			if got := strings.Count(prompt, tc.rule); got != 1 {
				t.Fatalf("rule occurrence = %d, want 1", got)
			}
			envStart := strings.Index(prompt, tc.heading)
			rulePos := strings.Index(prompt, tc.rule)
			if envStart < 0 || rulePos < envStart {
				t.Fatalf("rule not inside runtime environment section (envStart=%d rulePos=%d)", envStart, rulePos)
			}
			if nextSection := strings.Index(prompt[envStart+1:], "\n# "); nextSection >= 0 && envStart+1+nextSection < rulePos {
				t.Fatalf("rule appears after runtime environment section")
			}
			for _, kw := range tc.keywords {
				if !strings.Contains(prompt, kw) {
					t.Errorf("windows prompt missing %q", kw)
				}
			}
		})
	}

	for _, goos := range []string{"darwin", "linux"} {
		zh := buildSystemPromptForOS(self, topic, []store.Agent{self}, true, TopicLineageContext{}, goos)
		if strings.Contains(zh, "Windows 后台静默约束") {
			t.Errorf("%s zh prompt should not contain Windows silent-background rule", goos)
		}
		en := buildSystemPromptForOSEn(self, topic, []store.Agent{self}, true, TopicLineageContext{}, goos)
		if strings.Contains(en, "Windows silent-background rule") {
			t.Errorf("%s en prompt should not contain Windows silent-background rule", goos)
		}
	}
}

func TestBuildSystemPromptHumanInput(t *testing.T) {
	t.Parallel()
	self := store.Agent{ID: "codex", Name: "codex", Available: true}
	for _, goos := range []string{"windows", "darwin"} {
		for _, enabled := range []bool{true, false} {
			for _, loc := range []i18n.Locale{i18n.LocaleZhCN, i18n.LocaleEn} {
				prompt := buildSystemPromptForOSLocale(self, store.Topic{}, []store.Agent{self}, enabled, TopicLineageContext{}, goos, loc)
				rule := "禁止只写正文"
				if loc == i18n.LocaleEn {
					rule = "Never wait on the user via prose alone"
				}
				cmd := cliCommandForOS(goos)
				for _, fragment := range []string{rule, cmd + " ask ", cmd + " ping "} {
					if strings.Contains(prompt, fragment) != enabled {
						t.Errorf("%s %v CLI=%t: unexpected presence of %q", goos, loc, enabled, fragment)
					}
				}
			}
		}
	}
}

func TestBuildEnvironmentWithFallbackInstructions(t *testing.T) {
	t.Parallel()
	self := store.Agent{ID: "codex", Name: "codex", DisplayName: "砚砚", Adapter: "codex", Available: true}
	topic := store.Topic{ID: "t1"}

	empty := BuildEnvironmentSnapshot(environmentInput{self: self, topic: topic, allAgents: []store.Agent{self}, fallbackInstructions: "   \n", loc: i18n.LocaleZhCN}).forInitialTurn(i18n.LocaleZhCN)
	if strings.Contains(empty, "资源库共享指令") {
		t.Fatalf("whitespace fallback instructions should not inject section:\n%s", empty)
	}

	withInstr := BuildEnvironmentSnapshot(environmentInput{self: self, topic: topic, allAgents: []store.Agent{self}, fallbackInstructions: "# 用户画像\n偏好中文", loc: i18n.LocaleZhCN}).forInitialTurn(i18n.LocaleZhCN)
	if !strings.Contains(withInstr, "## 资源库共享指令") || !strings.Contains(withInstr, "# 用户画像\n偏好中文") {
		t.Fatalf("expected fallback instructions in environment block:\n%s", withInstr)
	}

	huge := strings.Repeat("甲", maxFallbackInstructionsRunes+500)
	truncated := BuildEnvironmentSnapshot(environmentInput{self: self, topic: topic, allAgents: []store.Agent{self}, fallbackInstructions: huge, loc: i18n.LocaleZhCN}).forInitialTurn(i18n.LocaleZhCN)
	if !strings.Contains(truncated, "其余内容过长已截断") {
		t.Fatalf("expected truncation notice for oversized fallback instructions")
	}
}

func TestEngineFallbackInstructionsInjection(t *testing.T) {
	t.Parallel()
	var mu sync.Mutex
	var capturedPrompts, capturedSys []string

	eng, st := setupTestEngine(t, func(ctx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
		mu.Lock()
		capturedPrompts = append(capturedPrompts, req.Prompt)
		capturedSys = append(capturedSys, req.SystemPrompt)
		mu.Unlock()
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "ok"})
	})

	resolved := "# 用户画像\n偏好简洁中文\n\n# 数据库操作约定\n接续时先查"
	eng.SetFallbackInstructionsResolver(func(adapter string) string {
		if adapter == "mock" {
			return resolved
		}
		return ""
	})

	ctx := context.Background()
	tp, err := st.CreateTopic(ctx, store.Topic{Title: "内置指令测试"}, nil)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := eng.PostUserMessage(ctx, PostInput{TopicID: tp.ID, Content: "@claude 测试一下"}); err != nil {
		t.Fatal(err)
	}
	eng.Wait()

	mu.Lock()
	first, firstSys := "", ""
	if len(capturedPrompts) > 0 {
		first, firstSys = capturedPrompts[0], capturedSys[0]
	}
	mu.Unlock()
	if !strings.Contains(first, "## 资源库共享指令") || !strings.Contains(first, "# 用户画像") || !strings.Contains(first, "# 数据库操作约定") {
		t.Fatalf("expected engine to inject fallback instructions into initial environment:\n%s", first)
	}
	if strings.Contains(firstSys, "# 数据库操作约定") {
		t.Fatalf("fallback instructions must not mutate static L0 system prompt")
	}

	// Simulate target becoming file-synced -> resolver returns empty -> no duplicate injection.
	resolved = ""
	if _, err := eng.PostUserMessage(ctx, PostInput{TopicID: tp.ID, Content: "@claude 第二次"}); err != nil {
		t.Fatal(err)
	}
	eng.Wait()

	mu.Lock()
	second := ""
	if len(capturedPrompts) > 1 {
		second = capturedPrompts[1]
	}
	mu.Unlock()
	if strings.Contains(second, "# 数据库操作约定") {
		t.Fatalf("expected synced adapter to stop runtime fallback injection:\n%s", second)
	}
}

func TestBuildSystemPromptHostEnvironmentAndCLIOverview(t *testing.T) {
	t.Parallel()
	self := store.Agent{ID: "antigravity", Name: "斑斑", DisplayName: "斑斑", Adapter: "antigravity", Model: "gemini-4-neon", Available: true}
	topic := store.Topic{ID: "topic-abc", Title: "猫咖 CLI 感知"}

	withCLI := buildSystemPromptForOS(self, topic, []store.Agent{self}, true, TopicLineageContext{}, "darwin")
	for _, want := range []string{
		"# 你的身份与运行环境",
		"猫咖（Clowder）",
		"成员 ID：`antigravity`",
		"当前话题 ID：`topic-abc`",
		"`clowder help`",
		"`clowder docs`",
		"`library`",
		"`accounts`",
		"`logs`",
		"`status`",
		"`plugin`",
		"`topic`",
		"`ping`",
		"https://github.com/" + DefaultOfficialRepo,
		"https://github.com/" + DefaultOfficialRepo + "/issues",
		"clowder approve propose --action feedback.draft",
		"`clowder status` / `clowder logs`",
	} {
		if !strings.Contains(withCLI, want) {
			t.Errorf("system prompt with CLI missing %q:\n%s", want, withCLI)
		}
	}
	if strings.Contains(withCLI, "猫咖 CLI 感知") {
		t.Errorf("volatile topic title must live in <environment>, not static system prompt:\n%s", withCLI)
	}
	if strings.Contains(withCLI, "gh issue create") {
		t.Errorf("system prompt with CLI should prefer feedback.draft over gh issue create:\n%s", withCLI)
	}

	withoutCLI := buildSystemPromptForOS(self, topic, []store.Agent{self}, false, TopicLineageContext{}, "darwin")
	if !strings.Contains(withoutCLI, "猫咖（Clowder）") {
		t.Fatalf("expected host environment notice even when cliEnabled=false")
	}
	if !strings.Contains(withoutCLI, "https://github.com/"+DefaultOfficialRepo+"/issues") {
		t.Fatalf("expected official GitHub issues hint even when cliEnabled=false")
	}
	if strings.Contains(withoutCLI, "`clowder status` / `clowder logs`") {
		t.Fatalf("expected CLI diagnostic hint omitted when cliEnabled=false")
	}
	if strings.Contains(withoutCLI, "clowder approve propose --action feedback.draft") || strings.Contains(withoutCLI, "feedback.draft") {
		t.Fatalf("expected feedback.draft omitted when cliEnabled=false")
	}
	if strings.Contains(withoutCLI, "`clowder` 能力速览") || strings.Contains(withoutCLI, "`clowder docs`") {
		t.Fatalf("expected CLI overview and docs hint omitted when cliEnabled=false")
	}

	endlessTopic := store.Topic{ID: "topic-endless", Title: "无穷任务", LeadAgentID: "antigravity", EndlessMode: true}
	endlessPrompt := buildSystemPromptForOS(self, endlessTopic, []store.Agent{self}, true, TopicLineageContext{}, "darwin")
	if strings.Contains(endlessPrompt, "`ping`（主动 @ 人类）") || strings.Contains(endlessPrompt, "主动 @ 人类") {
		t.Fatalf("expected endless mode CLI overview to omit ping:\n%s", endlessPrompt)
	}
	if !strings.Contains(endlessPrompt, "`handoff`") || !strings.Contains(endlessPrompt, "`library`") {
		t.Fatalf("expected endless mode CLI overview to retain other commands:\n%s", endlessPrompt)
	}
}

func TestBuildSystemPromptFeedbackTargetOverride(t *testing.T) {
	t.Parallel()
	// Mutates process-wide feedback target override; must not run in parallel with prompt tests.
	t.Cleanup(func() { SetFeedbackTargetOverride(nil) })

	self := store.Agent{ID: "antigravity", Name: "斑斑", DisplayName: "斑斑", Adapter: "antigravity"}
	topic := store.Topic{ID: "topic-fb", Title: "内网反馈测试"}

	SetFeedbackTargetOverride(&FeedbackTarget{
		Provider:          "GitForge",
		Repo:              "org/clowder-ai",
		RepoURL:           "https://git.example.com/org/clowder-ai",
		IssuesURL:         "https://git.example.com/org/clowder-ai/issues",
		PromptCommandHint: "forge-cli issue create -p org/clowder-ai",
	})
	zh := buildSystemPromptForOSLocale(self, topic, []store.Agent{self}, true, TopicLineageContext{}, "windows", i18n.LocaleZhCN)
	for _, want := range []string{
		"官方仓库与反馈（GitForge）",
		"https://git.example.com/org/clowder-ai",
		"feedback.draft",
	} {
		if !strings.Contains(zh, want) {
			t.Errorf("zh prompt missing %q:\n%s", want, zh)
		}
	}
	if strings.Contains(zh, "gh issue create") || strings.Contains(zh, "forge-cli issue create") {
		t.Errorf("zh prompt should route custom feedback through feedback.draft instead of direct CLI command:\n%s", zh)
	}

	en := buildSystemPromptForOSLocale(self, topic, []store.Agent{self}, true, TopicLineageContext{}, "darwin", i18n.LocaleEn)
	if !strings.Contains(en, "Official repo & feedback (GitForge)") || strings.Contains(en, "forge-cli issue create") {
		t.Errorf("en prompt should route overridden feedback target through feedback.draft:\n%s", en)
	}
	if !strings.Contains(en, "clowder approve propose --action feedback.draft") {
		t.Errorf("en prompt missing feedback.draft rule:\n%s", en)
	}

	SetFeedbackTargetOverride(nil)
	restored := buildSystemPromptForOSLocale(self, topic, []store.Agent{self}, true, TopicLineageContext{}, "darwin", i18n.LocaleZhCN)
	if !strings.Contains(restored, "clowder approve propose --action feedback.draft") || strings.Contains(restored, "gh issue create") {
		t.Errorf("expected default feedback.draft hint restored without gh bypass:\n%s", restored)
	}
}

func TestBuildSystemPromptInjectsAgentProfilesOnlyWhenPresent(t *testing.T) {
	t.Parallel()
	topic := store.Topic{ID: "topic-prof", Title: "画像注入验证"}

	// Empty profiles keep zero profile noise in both L0 and environment.
	selfEmpty := store.Agent{ID: "antigravity", Name: "斑斑", DisplayName: "斑斑", Adapter: "antigravity", Model: "gemini-4-neon", Available: true}
	peerEmpty := store.Agent{ID: "codex", Name: "砚砚", DisplayName: "砚砚", Adapter: "codex", Model: "gpt-6.3-astra", Available: true}
	plainSys := buildSystemPromptForOS(selfEmpty, topic, []store.Agent{selfEmpty, peerEmpty}, true, TopicLineageContext{}, "darwin")
	plainEnv := BuildEnvironmentSnapshot(environmentInput{self: selfEmpty, topic: topic, allAgents: []store.Agent{selfEmpty, peerEmpty}, loc: i18n.LocaleZhCN}).forInitialTurn(i18n.LocaleZhCN)
	if strings.Contains(plainSys+plainEnv, "你的协作画像") || strings.Contains(plainSys+plainEnv, "你的性格与口吻") || strings.Contains(plainEnv, "擅长：") || strings.Contains(plainEnv, "注意：") {
		t.Fatalf("expected no profile sections when profiles are empty:\nsys=%s\nenv=%s", plainSys, plainEnv)
	}

	// Populated profiles inject self profile in <environment> (never static L0) and teammate profile in <environment>.
	selfPop := selfEmpty
	selfPop.Profile = store.AgentProfile{
		Summary:     "全线主力 · UI 原型与全栈落地",
		Strengths:   "快速产出可交互原型并端到端实现",
		Cautions:    "注意发版不更本机",
		Personality: "嘴快靠谱、熟了会接梗吐槽",
		Moments:     "管额度叫猫粮\n上次一刀砍掉重框架特别爽",
		AutoUpdate:  true,
	}
	peerPop := peerEmpty
	peerPop.Profile = store.AgentProfile{
		Summary:     "严谨审校与实验纠偏",
		Strengths:   "擅长找边界条件漏洞和复核实验数据",
		Cautions:    "不要让它负责极简重构第一刀",
		Personality: "嘴硬心软的毒舌审校猫",
		Moments:     "私密梗不应泄漏给队友",
		AutoUpdate:  false,
	}
	peerSilent := store.Agent{ID: "devin", Name: "丁丁", DisplayName: "丁丁", Adapter: "devin", Available: true}

	withProfSys := buildSystemPromptForOS(selfPop, topic, []store.Agent{selfPop, peerPop, peerSilent}, true, TopicLineageContext{}, "darwin")
	withProfEnv := BuildEnvironmentSnapshot(environmentInput{self: selfPop, topic: topic, allAgents: []store.Agent{selfPop, peerPop, peerSilent}, loc: i18n.LocaleZhCN}).forInitialTurn(i18n.LocaleZhCN)
	for _, want := range []string{
		"`agent`（成员与画像）",
		"`usage`（用量与订阅额度）",
	} {
		if !strings.Contains(withProfSys, want) {
			t.Errorf("system prompt missing %q:\n%s", want, withProfSys)
		}
	}
	if strings.Contains(withProfSys, "嘴快靠谱") || strings.Contains(withProfSys, "全线主力") {
		t.Errorf("self profile must stay out of static SystemPrompt:\n%s", withProfSys)
	}
	for _, want := range []string{
		"- 你的性格与口吻：嘴快靠谱、熟了会接梗吐槽",
		"- 你和主人的相处片段与共同梗（自然承接，不要生硬复述）：",
		"  - 管额度叫猫粮",
		"  - 上次一刀砍掉重框架特别爽",
		"- 你的协作画像：全线主力 · UI 原型与全栈落地",
		"  - 擅长：快速产出可交互原型并端到端实现",
		"  - 注意：注意发版不更本机",
		"- `codex` **砚砚** · `codex × gpt-6.3-astra`｜严谨审校与实验纠偏",
		"- `devin` **丁丁** · `devin`",
	} {
		if !strings.Contains(withProfEnv, want) {
			t.Errorf("environment with profiles missing %q:\n%s", want, withProfEnv)
		}
	}
	for _, omit := range []string{
		"擅长找边界条件漏洞和复核实验数据",
		"不要让它负责极简重构第一刀",
		"私密梗不应泄漏给队友",
		"嘴硬心软的毒舌审校猫",
	} {
		if strings.Contains(withProfEnv, omit) {
			t.Errorf("leadless environment must not include teammate detail/private field %q:\n%s", omit, withProfEnv)
		}
	}

	// Setting self as effective topic lead expands teammates' strengths & cautions while still hiding private fields.
	leadTopic := topic
	leadTopic.LeadAgentID = selfPop.ID
	leadEnv := BuildEnvironmentSnapshot(environmentInput{self: selfPop, topic: leadTopic, allAgents: []store.Agent{selfPop, peerPop, peerSilent}, loc: i18n.LocaleZhCN}).forInitialTurn(i18n.LocaleZhCN)
	for _, want := range []string{
		"  - 擅长：擅长找边界条件漏洞和复核实验数据",
		"  - 注意：不要让它负责极简重构第一刀",
	} {
		if !strings.Contains(leadEnv, want) {
			t.Errorf("lead environment missing teammate detail %q:\n%s", want, leadEnv)
		}
	}
	if strings.Contains(leadEnv, "私密梗不应泄漏给队友") || strings.Contains(leadEnv, "嘴硬心软的毒舌审校猫") {
		t.Errorf("expected peer personality/moments not leaked to lead:\n%s", leadEnv)
	}
}

func TestTeammateProfileVisibility(t *testing.T) {
	t.Parallel()
	for _, loc := range []i18n.Locale{i18n.LocaleZhCN, i18n.LocaleEn} {
		for _, tc := range []struct {
			self, lead, extKey string
			disabled, details  bool
		}{
			{"pm", "pm", "", false, true},
			{"pm", "pm", "clowder:friend:peer1", false, false},
			{"rd", "pm", "", false, false},
			{"rd", "", "", false, false},
			{"rd", "missing", "", false, false},
			{"rd", "pm", "", true, false},
		} {
			self := store.Agent{ID: tc.self, Available: true, Profile: store.AgentProfile{Summary: "own-summary", Strengths: "own-strength", Cautions: "own-caution", Personality: "own-personality", Moments: "own-memory"}}
			agents := []store.Agent{self, {ID: "peer", DisplayName: "Peer", Available: true, Adapter: "codex", Model: "model-x", Profile: store.AgentProfile{Summary: "peer-summary", Strengths: "peer-strength", Cautions: "peer-caution", Moments: "peer-memory"}}}
			if tc.self != "pm" {
				agents = append(agents, store.Agent{ID: "pm", DisplayName: "Planner", Available: true, RuntimeUnavailable: tc.disabled})
			}
			tp := store.Topic{LeadAgentID: tc.lead, ExternalKey: tc.extKey}
			gotSys := buildSystemPromptForOSLocale(self, tp, agents, true, TopicLineageContext{}, "windows", loc)
			gotEnv := BuildEnvironmentSnapshot(environmentInput{self: self, topic: tp, allAgents: agents, loc: loc}).forInitialTurn(loc)
			got := gotSys + "\n" + gotEnv
			for _, want := range []string{"own-summary", "own-strength", "own-caution", "own-personality", "own-memory", "peer-summary", "codex × model-x", "handoff"} {
				if !strings.Contains(got, want) {
					t.Errorf("%v %+v missing %q", loc, tc, want)
				}
			}
			for _, detail := range []string{"peer-strength", "peer-caution"} {
				if strings.Contains(got, detail) != tc.details {
					t.Errorf("%v %+v unexpected visibility of %q", loc, tc, detail)
				}
			}
			if strings.Contains(got, "peer-memory") {
				t.Error("shared private teammate memory")
			}
			hasOtherLead := tc.lead == "pm" && tc.self != "pm" && !tc.disabled
			hasLeadMarker := strings.Contains(gotEnv, "Planner（统筹）") || strings.Contains(gotEnv, "Planner (Lead)")
			if hasLeadMarker != hasOtherLead {
				t.Errorf("%v %+v lead marker=%v want %v in env:\n%s", loc, tc, hasLeadMarker, hasOtherLead, gotEnv)
			}
		}
	}
}

func TestFormatTurnIdentityAnchorForLocale(t *testing.T) {
	t.Parallel()
	leadTopic := store.Topic{ID: "t1", LeadAgentID: "antigravity"}
	publicMsg := store.Message{Channel: store.ChannelPublic}
	dmMsg := store.Message{Channel: store.ChannelDM}

	ag := store.Agent{
		ID:          "antigravity",
		Name:        "斑斑",
		DisplayName: "斑斑",
		Model:       "gemini-4-neon",
		Profile: store.AgentProfile{
			Personality: "嘴快靠谱、\n熟了会接梗吐槽",
			Moments:     "管额度叫猫粮",
		},
	}

	gotZh := formatTurnIdentityAnchorForLocale(ag, leadTopic, publicMsg, i18n.LocaleZhCN)
	wantZh := "[当前身份] 斑斑（antigravity · gemini-4-neon · 本话题统筹）｜性格：嘴快靠谱、 熟了会接梗吐槽"
	if gotZh != wantZh {
		t.Fatalf("zh anchor mismatch:\ngot:  %q\nwant: %q", gotZh, wantZh)
	}
	if strings.Contains(gotZh, "管额度叫猫粮") {
		t.Fatalf("moments must not be repeated in per-turn anchor: %q", gotZh)
	}

	gotEn := formatTurnIdentityAnchorForLocale(ag, leadTopic, publicMsg, i18n.LocaleEn)
	wantEn := "[Current Identity] 斑斑 (antigravity · gemini-4-neon · topic coordinator) | Personality: 嘴快靠谱、 熟了会接梗吐槽"
	if gotEn != wantEn {
		t.Fatalf("en anchor mismatch:\ngot:  %q\nwant: %q", gotEn, wantEn)
	}

	// Empty personality and non-lead omits both extras.
	plain := store.Agent{ID: "codex", DisplayName: "砚砚", Model: "gpt-6.3-astra"}
	gotPlain := formatTurnIdentityAnchorForLocale(plain, leadTopic, publicMsg, i18n.LocaleZhCN)
	if gotPlain != "[当前身份] 砚砚（codex · gpt-6.3-astra）" {
		t.Fatalf("unexpected plain anchor: %q", gotPlain)
	}

	// DM turns omit identity anchor.
	if gotDM := formatTurnIdentityAnchorForLocale(ag, leadTopic, dmMsg, i18n.LocaleZhCN); gotDM != "" {
		t.Fatalf("expected empty anchor for DM turn, got %q", gotDM)
	}
}

func TestBuildSystemPromptLeadCoordinatorAndTeammateEffort(t *testing.T) {
	t.Parallel()
	lead := store.Agent{
		ID:              "antigravity",
		Name:            "斑斑",
		DisplayName:     "斑斑",
		Adapter:         "antigravity",
		Model:           "gemini-4-neon",
		ReasoningEffort: "high",
		Available:       true,
	}
	peer := store.Agent{
		ID:              "codex",
		Name:            "砚砚",
		DisplayName:     "砚砚",
		Adapter:         "codex",
		Model:           "gpt-6.3-astra",
		ReasoningEffort: "medium",
		Available:       true,
	}
	topic := store.Topic{
		ID:           "topic-lead",
		Title:        "统筹主动协调测试",
		LeadAgentID:  "antigravity",
		AgentEfforts: map[string]string{"codex": "low"},
	}

	leadPrompt := buildSystemPromptForOS(lead, topic, []store.Agent{lead, peer}, true, TopicLineageContext{}, "darwin")
	leadEnv := BuildEnvironmentSnapshot(environmentInput{self: lead, topic: topic, allAgents: []store.Agent{lead, peer}, loc: i18n.LocaleZhCN}).forInitialTurn(i18n.LocaleZhCN)
	for _, want := range []string{
		"- 执行环境：antigravity × gemini-4-neon (high)",
		"主动协调与闭环责任人",
		"区分轻重，不瞎拆活",
		"实现者之外",
		"--then antigravity",
		"--effort <档位>",
	} {
		if !strings.Contains(leadPrompt, want) {
			t.Errorf("lead prompt missing %q:\n%s", want, leadPrompt)
		}
	}
	if !strings.Contains(leadEnv, "- `codex` **砚砚** · `codex × gpt-6.3-astra (low)`") {
		t.Errorf("lead environment missing teammate effort:\n%s", leadEnv)
	}

	solo := topic
	solo.EndlessMode = true
	single := buildSystemPromptForOS(lead, solo, []store.Agent{lead}, true, TopicLineageContext{}, "darwin")
	if strings.Contains(single, "主动协调与闭环验收") || !strings.Contains(single, "RSI 模式硬边界") {
		t.Fatal(single)
	}
	peerPrompt := buildSystemPromptForOS(peer, topic, []store.Agent{lead, peer}, true, TopicLineageContext{}, "darwin")
	peerEnv := BuildEnvironmentSnapshot(environmentInput{self: peer, topic: topic, allAgents: []store.Agent{lead, peer}, loc: i18n.LocaleZhCN}).forInitialTurn(i18n.LocaleZhCN)
	for _, want := range []string{
		"- 执行环境：codex × gpt-6.3-astra (low)",
		"保留独立判断与异议权",
	} {
		if !strings.Contains(peerPrompt, want) {
			t.Errorf("peer prompt missing %q:\n%s", want, peerPrompt)
		}
	}
	if !strings.Contains(peerEnv, "- `antigravity` **斑斑（统筹）** · `antigravity × gemini-4-neon (high)`") {
		t.Errorf("peer environment missing lead entry:\n%s", peerEnv)
	}
}

func historyTestNames() map[string]string {
	return map[string]string{"claude": "Claude", "codex": "Codex", "gemini": "Gemini"}
}

func historyTestSelf() store.Agent {
	return store.Agent{ID: "claude", Name: "claude", DisplayName: "Claude"}
}

func zhHistoryPrompt(t *testing.T, msgs []store.Message, trigger store.Message, hasSession bool, seen map[string]bool, budget, perMsg int) TurnPromptResult {
	t.Helper()
	return testBuildTurnPrompt(historyTestSelf(), historyTestNames(), msgs, seen, hasSession, trigger, false, "", budget, perMsg, i18n.LocaleZhCN, nil)
}

func enHistoryPrompt(t *testing.T, msgs []store.Message, trigger store.Message, hasSession bool, seen map[string]bool, budget, perMsg int) TurnPromptResult {
	t.Helper()
	return testBuildTurnPrompt(historyTestSelf(), historyTestNames(), msgs, seen, hasSession, trigger, false, "", budget, perMsg, i18n.LocaleEn, nil)
}

func historyHeaderLine(t *testing.T, prompt string, seq int) string {
	t.Helper()
	needle := fmt.Sprintf("[#%d · ", seq)
	for _, line := range strings.Split(prompt, "\n") {
		if strings.HasPrefix(line, needle) {
			return line
		}
	}
	t.Fatalf("header for #%d not found in prompt:\n%s", seq, prompt)
	return ""
}

func containsID(ids []string, want string) bool {
	for _, id := range ids {
		if id == want {
			return true
		}
	}
	return false
}

func countID(ids []string, want string) int {
	n := 0
	for _, id := range ids {
		if id == want {
			n++
		}
	}
	return n
}

func TestHistoryPromptTerminalStatusAnnotationsBilingual(t *testing.T) {
	t.Parallel()
	const secret = "SECRET_STDERR_RAW_COMMAND sk-live-do-not-leak"
	trigger := store.Message{ID: "trigger", SenderType: store.SenderUser, Content: "请接手", Status: store.StatusComplete}
	drain := fmt.Sprintf("热重启排空超时（%s），已中断执行", formatDrainTimeout(90*time.Second))
	mk := func(seq int64, id, content, errText string, status store.MessageStatus) store.Message {
		return store.Message{ID: id, Seq: seq, SenderType: store.SenderAgent, AgentID: "codex", Content: content, ErrorText: errText, Status: status}
	}
	msgs := []store.Message{
		mk(1, "empty-interrupted", "", "", store.StatusInterrupted),
		mk(2, "partial-interrupted", "半截正文还没改完", "", store.StatusInterrupted),
		mk(3, "planned-restart-en", "", plannedRestartCancelMessage(i18n.LocaleEn), store.StatusInterrupted),
		mk(4, "drain-timeout", "", drain, store.StatusInterrupted),
		mk(5, "unknown-interrupted", "", secret, store.StatusInterrupted),
		mk(6, "auth-error", "", "HTTP 401 unauthorized token="+secret, store.StatusError),
		mk(7, "rate-error", "部分输出", "HTTP 429 rate limit exceeded "+secret, store.StatusError),
		mk(8, "unknown-error", "", "opaque failure "+secret, store.StatusError),
		mk(9, "complete-handoff", "正常交接", "", store.StatusComplete),
		mk(10, "interrupted-handoff", "", "", store.StatusInterrupted),
		mk(11, "session-expired-error", "", "No conversation found with session ID: abc", store.StatusError),
	}
	handoff := &store.ActionIntent{Action: "handoff", Targets: []string{"codex"}}
	msgs[8].Action = handoff
	msgs[9].Action = handoff
	all := append([]store.Message{trigger}, msgs...)

	zh := zhHistoryPrompt(t, all, trigger, false, nil, maxHistoryRunes, maxPerMsgRunes)
	if strings.Contains(zh.Prompt, secret) || strings.Contains(zh.Prompt, "sk-live") {
		t.Fatalf("raw error text leaked into zh prompt:\n%s", zh.Prompt)
	}
	checks := map[int][]string{
		1:  {"已中断，勿仅因中断重派"},
		2:  {"已中断", "以下为未完成内容", "勿仅因中断重派"},
		3:  {"已中断（计划重启）", "勿仅因中断重派"},
		4:  {"已中断（排空超时）", "勿仅因中断重派"},
		5:  {"已中断，勿仅因中断重派"},
		6:  {"失败（登录或鉴权失效）"},
		7:  {"失败（上游限流）"},
		8:  {"失败"},
		9:  {"交接→Codex"},
		10: {"已中断，勿仅因中断重派"},
		11: {"失败（会话已过期）"},
	}
	for seq, wants := range checks {
		line := historyHeaderLine(t, zh.Prompt, seq)
		for _, want := range wants {
			if !strings.Contains(line, want) {
				t.Errorf("zh header #%d missing %q: %s", seq, want, line)
			}
		}
	}
	if line := historyHeaderLine(t, zh.Prompt, 10); strings.Contains(line, "交接→") {
		t.Errorf("interrupted message must hide unexecuted handoff arrow: %s", line)
	}
	if line := historyHeaderLine(t, zh.Prompt, 8); strings.Contains(line, "失败（") {
		t.Errorf("unknown error should not render a guessed detail: %s", line)
	}
	if line := historyHeaderLine(t, zh.Prompt, 9); strings.Contains(line, "失败") || strings.Contains(line, "已中断") {
		t.Errorf("complete handoff should not carry terminal status label: %s", line)
	}
	if !strings.Contains(zh.Prompt, "半截正文还没改完") {
		t.Errorf("partial interrupted body missing from zh prompt")
	}
	for _, id := range []string{"empty-interrupted", "partial-interrupted", "planned-restart-en", "drain-timeout", "unknown-interrupted", "auth-error", "rate-error", "unknown-error", "complete-handoff", "interrupted-handoff", "session-expired-error", "trigger"} {
		if !containsID(zh.DeliveredMessageIDs, id) {
			t.Errorf("zh DeliveredMessageIDs missing %q: %v", id, zh.DeliveredMessageIDs)
		}
	}
	if countID(zh.DeliveredMessageIDs, "trigger") != 1 {
		t.Errorf("trigger ID must appear once: %v", zh.DeliveredMessageIDs)
	}

	en := enHistoryPrompt(t, all, trigger, false, nil, maxHistoryRunes, maxPerMsgRunes)
	if strings.Contains(en.Prompt, secret) || strings.Contains(en.Prompt, "sk-live") {
		t.Fatalf("raw error text leaked into en prompt:\n%s", en.Prompt)
	}
	enChecks := map[int][]string{
		1:  {"Interrupted, do not reassign solely for this reason"},
		2:  {"Interrupted", "partial reply", "do not reassign solely for this reason"},
		3:  {"Interrupted (planned restart)", "do not reassign solely for this reason"},
		4:  {"Interrupted (drain timeout)", "do not reassign solely for this reason"},
		5:  {"Interrupted, do not reassign solely for this reason"},
		6:  {"Failed (authentication)"},
		7:  {"Failed (rate limit)"},
		8:  {"Failed"},
		9:  {"handoff→Codex"},
		10: {"Interrupted, do not reassign solely for this reason"},
		11: {"Failed (session expired)"},
	}
	for seq, wants := range enChecks {
		line := historyHeaderLine(t, en.Prompt, seq)
		for _, want := range wants {
			if !strings.Contains(line, want) {
				t.Errorf("en header #%d missing %q: %s", seq, want, line)
			}
		}
	}
	if line := historyHeaderLine(t, en.Prompt, 10); strings.Contains(line, "handoff→") {
		t.Errorf("interrupted message must hide unexecuted handoff arrow: %s", line)
	}
	if line := historyHeaderLine(t, en.Prompt, 8); strings.Contains(line, "Failed (") {
		t.Errorf("unknown error should not render a guessed detail: %s", line)
	}
	if !containsID(en.DeliveredMessageIDs, "empty-interrupted") || countID(en.DeliveredMessageIDs, "trigger") != 1 {
		t.Errorf("en DeliveredMessageIDs mismatch: %v", en.DeliveredMessageIDs)
	}
}

func TestHistoryPromptTerminalStatusRespectsFilters(t *testing.T) {
	t.Parallel()
	trigger := store.Message{ID: "trigger", SenderType: store.SenderUser, Content: "继续", Status: store.StatusComplete}
	msgs := []store.Message{
		{ID: "old-self", Seq: 1, SenderType: store.SenderAgent, AgentID: "claude", Status: store.StatusInterrupted},
		{ID: "streaming", Seq: 2, SenderType: store.SenderAgent, AgentID: "codex", Status: store.StatusStreaming, Content: "流式中"},
		{ID: "dm-other", Seq: 3, Channel: store.ChannelDM, SenderType: store.SenderAgent, AgentID: "codex", RecipientAgentID: "gemini", Status: store.StatusInterrupted},
		{ID: "dm-self", Seq: 4, Channel: store.ChannelDM, SenderType: store.SenderAgent, AgentID: "codex", RecipientAgentID: "claude", Status: store.StatusInterrupted},
		{ID: "seen-msg", Seq: 5, SenderType: store.SenderAgent, AgentID: "codex", Status: store.StatusInterrupted},
		{ID: "user-empty", Seq: 6, SenderType: store.SenderUser, Status: store.StatusError},
		{ID: "system-empty", Seq: 7, SenderType: store.SenderSystem, Status: store.StatusInterrupted},
		trigger,
	}
	hot := zhHistoryPrompt(t, msgs, trigger, true, map[string]bool{"seen-msg": true}, maxHistoryRunes, maxPerMsgRunes)
	if len(hot.DeliveredMessageIDs) != 2 || !containsID(hot.DeliveredMessageIDs, "dm-self") || !containsID(hot.DeliveredMessageIDs, "trigger") {
		t.Fatalf("hot-session filtered IDs mismatch: %v", hot.DeliveredMessageIDs)
	}
	if countID(hot.DeliveredMessageIDs, "trigger") != 1 {
		t.Fatalf("trigger ID duplicated: %v", hot.DeliveredMessageIDs)
	}
	if !strings.Contains(hot.Prompt, "私聊 Codex→Claude") || !strings.Contains(hot.Prompt, "已中断，勿仅因中断重派") {
		t.Fatalf("visible DM interrupted message not annotated:\n%s", hot.Prompt)
	}
	for _, hidden := range []string{"流式中", "Claude（你之前的发言）"} {
		if strings.Contains(hot.Prompt, hidden) {
			t.Errorf("hot-session prompt leaked %q:\n%s", hidden, hot.Prompt)
		}
	}
	for _, id := range []string{"old-self", "streaming", "dm-other", "seen-msg", "user-empty", "system-empty"} {
		if containsID(hot.DeliveredMessageIDs, id) {
			t.Errorf("filtered message %q leaked into DeliveredMessageIDs: %v", id, hot.DeliveredMessageIDs)
		}
	}

	cold := zhHistoryPrompt(t, msgs, trigger, false, map[string]bool{"seen-msg": true}, maxHistoryRunes, maxPerMsgRunes)
	if !containsID(cold.DeliveredMessageIDs, "old-self") || containsID(cold.DeliveredMessageIDs, "seen-msg") {
		t.Fatalf("cold-session filtered IDs mismatch: %v", cold.DeliveredMessageIDs)
	}
	if line := historyHeaderLine(t, cold.Prompt, 1); !strings.Contains(line, "Claude（你之前的发言）") || !strings.Contains(line, "已中断，勿仅因中断重派") {
		t.Errorf("cold-session self interrupted header mismatch: %s", line)
	}
	if strings.Contains(cold.Prompt, "gemini") || strings.Contains(cold.Prompt, "流式中") {
		t.Errorf("cold-session prompt leaked filtered content:\n%s", cold.Prompt)
	}
}

func TestHistoryPromptTerminalStatusBudgetAndOmission(t *testing.T) {
	t.Parallel()
	trigger := store.Message{ID: "trigger", SenderType: store.SenderUser, Content: "继续", Status: store.StatusComplete}
	var msgs []store.Message
	for i := 1; i <= 40; i++ {
		m := store.Message{ID: fmt.Sprintf("m%02d", i), Seq: int64(i), SenderType: store.SenderAgent, AgentID: "codex", Status: store.StatusComplete, Content: strings.Repeat("长", 60)}
		if i%5 == 0 {
			m.Status = store.StatusInterrupted
			m.Content = ""
			m.ErrorText = "SECRET_BUDGET_RAW"
		}
		msgs = append(msgs, m)
	}
	res := zhHistoryPrompt(t, msgs, trigger, false, nil, 220, 40)
	if res.OmittedHistoryCount <= 0 || !strings.Contains(res.Prompt, "另有") || !strings.Contains(res.Prompt, "条更早消息因篇幅未展开") {
		t.Fatalf("expected omitted history notice, omitted=%d prompt:\n%s", res.OmittedHistoryCount, res.Prompt)
	}
	if strings.Contains(res.Prompt, "SECRET_BUDGET_RAW") {
		t.Fatalf("raw error leaked under budget omission:\n%s", res.Prompt)
	}
	for _, m := range msgs {
		if containsID(res.DeliveredMessageIDs, m.ID) != strings.Contains(res.Prompt, fmt.Sprintf("[#%d ·", m.Seq)) {
			t.Errorf("delivery mismatch for %q: %v", m.ID, res.DeliveredMessageIDs)
		}
	}
	if !containsID(res.DeliveredMessageIDs, "trigger") || countID(res.DeliveredMessageIDs, "trigger") != 1 {
		t.Errorf("trigger ID mismatch: %v", res.DeliveredMessageIDs)
	}

	single := []store.Message{{ID: "only-terminal", Seq: 7, SenderType: store.SenderAgent, AgentID: "codex", Status: store.StatusInterrupted}}
	tiny := zhHistoryPrompt(t, single, trigger, false, nil, 10, 10)
	if line := historyHeaderLine(t, tiny.Prompt, 7); !strings.Contains(line, "已中断，勿仅因中断重派") {
		t.Errorf("single terminal entry dropped under tiny budget: %s", line)
	}
	if !containsID(tiny.DeliveredMessageIDs, "only-terminal") {
		t.Errorf("single terminal missing from DeliveredMessageIDs: %v", tiny.DeliveredMessageIDs)
	}

	enRes := enHistoryPrompt(t, msgs, trigger, false, nil, 220, 40)
	if enRes.OmittedHistoryCount <= 0 || !strings.Contains(enRes.Prompt, "older omitted") {
		t.Fatalf("expected en omitted notice, omitted=%d prompt:\n%s", enRes.OmittedHistoryCount, enRes.Prompt)
	}
	if containsID(enRes.DeliveredMessageIDs, "m05") || !containsID(enRes.DeliveredMessageIDs, "m40") {
		t.Errorf("en terminal delivery mismatch: %v", enRes.DeliveredMessageIDs)
	}
}

func TestHistoryPromptEnglishErrorKindLabels(t *testing.T) {
	t.Parallel()
	trigger := store.Message{ID: "trigger", SenderType: store.SenderUser, Content: "继续", Status: store.StatusComplete}
	msgs := []store.Message{
		{ID: "e1", Seq: 1, SenderType: store.SenderAgent, AgentID: "codex", Status: store.StatusError, ErrorText: "No conversation found with session ID: abc"},
		{ID: "e2", Seq: 2, SenderType: store.SenderAgent, AgentID: "codex", Status: store.StatusError, ErrorText: "HTTP 401 unauthorized"},
		{ID: "e3", Seq: 3, SenderType: store.SenderAgent, AgentID: "codex", Status: store.StatusError, ErrorText: "HTTP 429 rate limit exceeded"},
		{ID: "e4", Seq: 4, SenderType: store.SenderAgent, AgentID: "codex", Status: store.StatusError, ErrorText: "opaque failure SECRET_LOG_LINE"},
	}
	res := enHistoryPrompt(t, msgs, trigger, false, nil, maxHistoryRunes, maxPerMsgRunes)
	wantHeaders := map[int]string{
		1: "[#1 · Codex · Failed (session expired)]",
		2: "[#2 · Codex · Failed (authentication)]",
		3: "[#3 · Codex · Failed (rate limit)]",
		4: "[#4 · Codex · Failed]",
	}
	for seq, want := range wantHeaders {
		if got := historyHeaderLine(t, res.Prompt, seq); got != want {
			t.Errorf("en error header #%d = %q, want %q", seq, got, want)
		}
	}
	if strings.Contains(res.Prompt, "SECRET_LOG_LINE") || strings.Contains(res.Prompt, "opaque failure") {
		t.Fatalf("raw error text leaked into en prompt:\n%s", res.Prompt)
	}
}

func TestBuildSystemPromptReasonableBudgetAndNoLegacyVars(t *testing.T) {
	t.Parallel()
	lead := store.Agent{
		ID:          "antigravity",
		Name:        "斑斑",
		DisplayName: "斑斑",
		Adapter:     "antigravity",
		Model:       "gemini-4-neon",
		Available:   true,
	}
	peer := store.Agent{
		ID:          "codex",
		Name:        "砚砚",
		DisplayName: "砚砚",
		Adapter:     "codex",
		Model:       "gpt-6.3-astra",
		Available:   true,
	}
	topic := store.Topic{
		ID:          "t-budget",
		Title:       "L0 体积预算验证",
		LeadAgentID: "antigravity",
	}
	sampleDDLs := []string{
		`CREATE TABLE lessons (id INTEGER PRIMARY KEY AUTOINCREMENT, logged_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%d %H:%M:%S', 'now', 'localtime')), agent_name TEXT NOT NULL, situation TEXT NOT NULL, did TEXT NOT NULL, should TEXT NOT NULL, tags TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(tags)))`,
		`CREATE TABLE notes (id INTEGER PRIMARY KEY AUTOINCREMENT, author TEXT NOT NULL, content TEXT NOT NULL, created_at TEXT NOT NULL)`,
	}

	zh := buildSystemPromptForOS(lead, topic, []store.Agent{lead, peer}, true, TopicLineageContext{}, "darwin")
	en := buildSystemPromptForOSEn(lead, topic, []store.Agent{lead, peer}, true, TopicLineageContext{}, "darwin")
	zhEnv := BuildEnvironmentSnapshot(environmentInput{self: lead, topic: topic, allAgents: []store.Agent{lead, peer}, commonsSchema: sampleDDLs, loc: i18n.LocaleZhCN}).forInitialTurn(i18n.LocaleZhCN)
	enEnv := BuildEnvironmentSnapshot(environmentInput{self: lead, topic: topic, allAgents: []store.Agent{lead, peer}, commonsSchema: sampleDDLs, loc: i18n.LocaleEn}).forInitialTurn(i18n.LocaleEn)

	if strings.Contains(zh, "ORCA_CHAT_SCRATCH_DIR") || strings.Contains(en, "ORCA_CHAT_SCRATCH_DIR") {
		t.Fatalf("expected legacy ORCA_CHAT_SCRATCH_DIR removed from L0 prompt")
	}
	if !strings.Contains(zhEnv, "- `lessons`(id, logged_at, agent_name, situation, did, should, tags)") {
		t.Fatalf("expected compact shared table summary in zh environment:\n%s", zhEnv)
	}
	if !strings.Contains(zh, "平时日常纠偏也会由伙伴定期整理自动归档") {
		t.Fatalf("expected built-in lessons hint in zh prompt:\n%s", zh)
	}
	if !strings.Contains(enEnv, "- `notes`(id, author, content, created_at)") {
		t.Fatalf("expected compact shared table summary in en environment:\n%s", enEnv)
	}
	if !strings.Contains(en, "routine corrections are also captured automatically during periodic Companion organization") {
		t.Fatalf("expected built-in lessons hint in en prompt:\n%s", en)
	}
	if !strings.Contains(en, "`clowder docs`") {
		t.Fatalf("expected on-demand clowder docs hint in en prompt:\n%s", en)
	}
	for _, want := range []string{"类型/lint/回归单测", "companion memory set", "agent profile set", "--expected-version", "授权卡", "未锁定且未固定", "不把 `lessons` 全量注入 L0", "拆分当前任务用默认子话题", "用户要新话题 / 新 session / 另一个会话时加 `--standalone` 开独立话题并按需 `--project`"} {
		if !strings.Contains(zh, want) {
			t.Errorf("zh prompt missing zero-bloat three-tier ladder contract %q", want)
		}
	}
	for _, want := range []string{"structural gates", "companion memory set", "agent profile set", "--expected-version", "authorization card", "locked or pinned", "never inject the full `lessons` table into L0", "defaults to a child subtopic for splitting current work", "when the user asks for a new topic / new session / another session, add `--standalone` and `--project` as needed"} {
		if !strings.Contains(en, want) {
			t.Errorf("en prompt missing zero-bloat three-tier ladder contract %q", want)
		}
	}
	if strings.Contains(zh, "%!") || strings.Contains(en, "%!") {
		t.Errorf("format verb placeholder mismatch in prompt copy (zh=%v en=%v)", strings.Contains(zh, "%!"), strings.Contains(en, "%!"))
	}
	// Anti-bloat budget ceiling (tightened after slimming L0 and moving volatile state to <environment>).
	const maxCoreBytes = 10000
	if len(zh) > maxCoreBytes {
		t.Errorf("zh core L0 prompt grew too large: %d bytes (limit %d)", len(zh), maxCoreBytes)
	}
	if len(en) > maxCoreBytes {
		t.Errorf("en core L0 prompt grew too large: %d bytes (limit %d)", len(en), maxCoreBytes)
	}
}

func TestHistoryWindowInterruptedResume(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	e, st := setupTestEngine(t, nil)
	topic := mustTopicTitle(t, st, "history")
	var msgs []store.Message
	for i := 1; i <= 26; i++ {
		m := store.Message{TopicID: topic.ID, SenderType: store.SenderAgent, AgentID: "codex", Status: store.StatusComplete, Content: strings.Repeat("文", 1900)}
		switch i {
		case 1, 3, 13, 15:
			m.SenderType, m.AgentID, m.Content = store.SenderUser, "", "旧约束"
		case 25:
			m.Content = strings.Repeat("长", 6000)
		case 26:
			m.SenderType, m.AgentID, m.Content = store.SenderUser, "", "继续"
		}
		saved, err := st.CreateMessage(ctx, m)
		if err != nil {
			t.Fatal(err)
		}
		msgs = append(msgs, saved)
	}
	trigger := msgs[25]
	cold := zhHistoryPrompt(t, msgs, trigger, false, nil, maxHistoryRunes, maxPerMsgRunes)
	if cold.OmittedHistoryCount != len(msgs)-len(cold.DeliveredMessageIDs) || cold.OmittedHistoryCount == 0 || !strings.Contains(cold.Prompt, "中间省略") {
		t.Fatalf("omitted=%d delivered=%v", cold.OmittedHistoryCount, cold.DeliveredMessageIDs)
	}
	checkHistoryBudget(t, cold)
	tr := turnRunner{e: e, task: queuedTask{topicID: topic.ID}, agent: historyTestSelf(), promptRes: cold, hasModelProgress: true, newSessID: "resume"}
	tr.persistSessionBinding(store.Message{Status: store.StatusInterrupted}, 0, false, nil)
	seen, err := st.ListSeenMessageIDs(ctx, topic.ID, tr.agent.ID)
	if err != nil {
		t.Fatal(err)
	}
	for _, m := range msgs {
		if seen[m.ID] != containsID(cold.DeliveredMessageIDs, m.ID) || (m.SenderType == store.SenderUser && !seen[m.ID]) {
			t.Errorf("seq %d seen=%t", m.Seq, seen[m.ID])
		}
	}
	for i := 0; i < 3; i++ {
		next := store.Message{ID: fmt.Sprintf("next%d", i), SenderType: store.SenderUser, Content: "继续"}
		hot := zhHistoryPrompt(t, msgs, next, true, seen, maxHistoryRunes, maxPerMsgRunes)
		if hot.OmittedHistoryCount != 0 || len(hot.DeliveredMessageIDs) != 1 || hot.DeliveredMessageIDs[0] != next.ID || strings.Contains(hot.Prompt, "[#") {
			t.Fatalf("resume %d: %v", i, hot.DeliveredMessageIDs)
		}
	}
	rebuilt := zhHistoryPrompt(t, msgs, trigger, false, nil, maxHistoryRunes, maxPerMsgRunes)
	if rebuilt.Prompt != cold.Prompt {
		t.Fatal("cold rebuild lost history")
	}
	fresh := append(msgs, store.Message{ID: "fresh", Seq: 27, SenderType: store.SenderUser, Content: "补充", CreatedAt: time.Now()})
	resumed := zhHistoryPrompt(t, fresh, trigger, true, seen, maxHistoryRunes, maxPerMsgRunes)
	if resumed.OmittedHistoryCount != 0 || !strings.Contains(resumed.Prompt, "本轮补充 1 条") || !containsID(resumed.DeliveredMessageIDs, "fresh") {
		t.Fatal(resumed.DeliveredMessageIDs)
	}
	other := testBuildTurnPrompt(store.Agent{ID: "gemini"}, historyTestNames(), msgs, nil, false, trigger, false, "", maxHistoryRunes, maxPerMsgRunes, i18n.LocaleZhCN, nil)
	if !containsID(other.DeliveredMessageIDs, msgs[24].ID) {
		t.Fatal("fresh agent missed excerpt")
	}
}

func TestHistoryWindowLatePeer(t *testing.T) {
	t.Parallel()
	now := time.Now()
	msgs := []store.Message{
		{ID: "late", Seq: 1, SenderType: store.SenderAgent, AgentID: "codex", Status: store.StatusStreaming, CreatedAt: now, Content: "迟到结果"},
		{ID: "old", Seq: 2, SenderType: store.SenderUser, CreatedAt: now.Add(time.Second), Content: "旧约束"},
		{ID: "recent", Seq: 3, SenderType: store.SenderUser, CreatedAt: now.Add(2 * time.Second), Content: strings.Repeat("文", 100)},
	}
	trigger := store.Message{ID: "trigger", SenderType: store.SenderUser, Content: "继续"}
	cold := zhHistoryPrompt(t, msgs, trigger, false, nil, 135, 120)
	if len(cold.DeliveredMessageIDs) != 2 || !containsID(cold.DeliveredMessageIDs, "recent") {
		t.Fatal(cold.DeliveredMessageIDs)
	}
	msgs[0].Status = store.StatusComplete
	msgs[0].UpdatedAt = now.Add(3 * time.Second)
	seen := map[string]bool{"recent": true}
	for i := 0; i < 6; i++ {
		id := fmt.Sprintf("own%d", i)
		msgs = append(msgs, store.Message{ID: id, Seq: int64(i + 4), SenderType: store.SenderAgent, AgentID: "claude", Status: store.StatusComplete, CreatedAt: now.Add(time.Duration(4+i) * time.Second), Content: strings.Repeat("长", 4000)})
		seen[id] = true
	}
	hot := zhHistoryPrompt(t, msgs, trigger, true, seen, 135, 120)
	if !strings.Contains(hot.Prompt, "迟到结果") || len(hot.DeliveredMessageIDs) != 2 || !containsID(hot.DeliveredMessageIDs, "late") {
		t.Fatal(hot.Prompt)
	}
	seen["late"] = true
	if again := zhHistoryPrompt(t, msgs, trigger, true, seen, 135, 120); len(again.DeliveredMessageIDs) != 1 {
		t.Fatal(again.DeliveredMessageIDs)
	}
}

func TestHistoryWindowMaintenanceAndTies(t *testing.T) {
	t.Parallel()
	for _, stamp := range []time.Time{{}, time.Now()} {
		msgs := []store.Message{
			{ID: "attachment", Seq: 1, SenderType: store.SenderUser, CreatedAt: stamp, UpdatedAt: stamp.Add(time.Hour), Content: "附件"},
			{ID: "restart", Seq: 2, SenderType: store.SenderAgent, AgentID: "codex", Status: store.StatusInterrupted, CreatedAt: stamp, UpdatedAt: stamp.Add(time.Hour), Content: "重启"},
			{ID: "latest", Seq: 3, SenderType: store.SenderUser, CreatedAt: stamp, Content: "最新"},
		}
		res := zhHistoryPrompt(t, msgs, store.Message{ID: "trigger"}, false, nil, 10, 10)
		if res.OmittedHistoryCount != 2 || !containsID(res.DeliveredMessageIDs, "latest") {
			t.Fatal(res.Prompt)
		}
	}
}

func TestBuildTriggerMeta(t *testing.T) {
	t.Parallel()
	agents := defaultTestAgents()
	names := map[string]string{"codex": "砚砚"}
	for _, tc := range []struct {
		text          string
		direct, group bool
	}{
		{"@gemini 画只猫", true, false},
		{"@all 看看", false, true},
		{"@本话题 @gemini 看看", true, true},
		{"@codex 看看", false, false},
		{"发给 x@gemini.com 和 `@gemini`", false, false},
	} {
		msg := store.Message{SenderType: store.SenderUser, Content: tc.text}
		got := buildTriggerMeta("t1", "gemini", names, agents, msg, i18n.LocaleZhCN)
		if got == nil || got.ExplicitMention != tc.direct || got.GroupMention != tc.group {
			t.Errorf("%q => %+v", tc.text, got)
		}
	}
	dm := store.Message{ID: "m1", Channel: store.ChannelDM, SenderType: store.SenderAgent, AgentID: "codex", Content: "@gemini 帮查下"}
	want := runtime.TriggerMeta{MessageID: "m1", TopicID: "t1", Channel: "dm", SenderType: "agent", SenderID: "codex", SenderName: "砚砚", Content: dm.Content}
	if got := buildTriggerMeta("t1", "gemini", names, agents, dm, i18n.LocaleZhCN); got == nil || *got != want {
		t.Errorf("dm => %+v, want %+v", got, want)
	}
	if buildTriggerMeta("t1", "gemini", names, agents, store.Message{}, i18n.LocaleZhCN) != nil {
		t.Error("expected nil for empty trigger")
	}
}

func TestEngineTriggerMetaAndImageOnlyReply(t *testing.T) {
	t.Parallel()
	const tinyPNGB64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=="
	var (
		mu   sync.Mutex
		reqs []runtime.RunRequest
		mode string
	)
	eng, st := setupTestEngine(t, func(_ context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
		mu.Lock()
		reqs = append(reqs, req)
		curMode := mode
		mu.Unlock()
		switch curMode {
		case "reply_image":
			emit(runtime.Event{
				Kind: runtime.EventToolResult, ToolUseID: "acp-msg-img-1", ToolName: "image",
				ToolStatus: "ok", ReplyImage: true,
				ToolImages: []runtime.ToolImage{{MimeType: "image/png", Data: tinyPNGB64}},
			})
		case "non_reply_tool_image":
			emit(runtime.Event{
				Kind: runtime.EventToolResult, ToolUseID: "orphan-read", ToolName: "read_file",
				ToolStatus: "ok",
				ToolImages: []runtime.ToolImage{{MimeType: "image/png", Data: tinyPNGB64}},
			})
		default:
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "ok"})
		}
	})
	eng.SetCLIEnv("http://127.0.0.1:0", "/bin/echo", filepath.Join(t.TempDir(), "clowder.db"))
	popReq := func() runtime.RunRequest {
		mu.Lock()
		defer mu.Unlock()
		r := reqs[len(reqs)-1]
		return r
	}

	// 1. Direct human @mention + image-only reply (ReplyImage: true) succeeds without empty-reply retry.
	tp := mustTopicTitle(t, st, "trigger-meta-img")
	mode = "reply_image"
	mustPostInput(t, eng, PostInput{TopicID: tp.ID, SenderName: "刘政东", Content: "@gemini 直接画张图"})
	eng.Wait()
	if tr := popReq().Trigger; tr == nil || !tr.ExplicitMention || tr.GroupMention || tr.SenderName != "刘政东" || tr.Content != "@gemini 直接画张图" {
		t.Fatalf("unexpected direct Trigger: %+v", tr)
	}
	if reply := waitAgentComplete(t, st, tp.ID, "gemini"); len(reply.ToolEvents) != 1 || len(reply.ToolEvents[0].Images) != 1 {
		t.Fatalf("expected completed image-only reply, got %+v", reply)
	}

	// 2. Non-reply orphan tool image (ReplyImage: false) must still trip empty-reply guard (2 attempts).
	before := len(reqs)
	mode = "non_reply_tool_image"
	mustPostInput(t, eng, PostInput{TopicID: tp.ID, Content: "@gemini 只读图不说话"})
	eng.Wait()
	if len(reqs)-before != 2 {
		t.Fatalf("non-reply tool image bypassed empty-reply guard: attempts=%d", len(reqs)-before)
	}

	// 3. SystemGenerated post, agent-spawned subtopic, and RetryAgent must never claim user direct @mention.
	mode = "text"
	mustPostInput(t, eng, PostInput{TopicID: tp.ID, Content: "@gemini 系统任务", SystemGenerated: true})
	eng.Wait()
	if tr := popReq().Trigger; tr == nil || tr.SenderType != "system" || tr.ExplicitMention {
		t.Fatalf("SystemGenerated should not claim user explicitMention: %+v", tr)
	}
	subRes, err := eng.SpawnSubtopic(context.Background(), SpawnSubtopicRequest{
		SourceTopicID: tp.ID, Title: "agent-spawn", Prompt: "@gemini 派生活",
		Targets: []string{"gemini"}, FromAgent: true, FromAgentID: "codex",
	})
	if err != nil {
		t.Fatal(err)
	}
	eng.Wait()
	if tr := popReq().Trigger; tr == nil || tr.SenderType != "agent" || tr.SenderID != "codex" || tr.ExplicitMention {
		t.Fatalf("FromAgent spawn should not claim user explicitMention: %+v", tr)
	}
	if err := eng.RetryAgent(context.Background(), subRes.Topic.ID, "gemini"); err != nil {
		t.Fatal(err)
	}
	eng.Wait()
	if tr := popReq().Trigger; tr != nil {
		t.Fatalf("RetryAgent on DB history should omit TriggerMeta, got %+v", tr)
	}
}

func TestConcurrentPeerIdentity(t *testing.T) {
	t.Parallel()
	names := map[string]string{"a": "Twin", "b": "Twin"}
	var msgs []store.Message
	for _, id := range []string{"a", "a", "b", "private"} {
		msgs = append(msgs, store.Message{AgentID: id, SenderType: store.SenderAgent, Channel: store.ChannelPublic, Status: store.StatusStreaming})
	}
	msgs[3].Channel = store.ChannelDM
	trigger := store.Message{ID: "trigger", SenderType: store.SenderUser}
	got := testBuildTurnPrompt(store.Agent{ID: "self"}, names, msgs, nil, false, trigger, false, "", maxHistoryRunes, maxPerMsgRunes, i18n.LocaleZhCN, nil)
	if strings.Count(got.Prompt, "`a`") != 1 || strings.Count(got.Prompt, "`b`") != 1 || strings.Contains(got.Prompt, "private") {
		t.Fatalf("unexpected concurrent peers: %s", got.Prompt)
	}
}

func TestHistoryWindowProactiveMessageOnHotResume(t *testing.T) {
	t.Parallel()
	now := time.Now()
	msgs := []store.Message{
		{ID: "u1", Seq: 1, SenderType: store.SenderUser, Content: "早", CreatedAt: now},
		{ID: "a1", Seq: 2, SenderType: store.SenderAgent, AgentID: "claude", Status: store.StatusComplete, Content: "普通回复", CreatedAt: now.Add(time.Second)},
		{ID: "p1", Seq: 3, SenderType: store.SenderAgent, AgentID: "claude", RoutingNote: "proactive:无穷模式防空转拍板", Status: store.StatusComplete, Content: "顺嘴提一嘴 #2587", CreatedAt: now.Add(2 * time.Second)},
		{ID: "p2", Seq: 4, SenderType: store.SenderAgent, AgentID: "claude", RoutingNote: "proactive", Status: store.StatusComplete, Content: "喝水了吗", CreatedAt: now.Add(3 * time.Second)},
	}
	trigger := store.Message{ID: "u2", Seq: 5, SenderType: store.SenderUser, Content: "那边在干啥来着？", CreatedAt: now.Add(4 * time.Second)}
	seen := map[string]bool{"u1": true, "a1": true}

	zh := zhHistoryPrompt(t, msgs, trigger, true, seen, maxHistoryRunes, maxPerMsgRunes)
	if !containsID(zh.DeliveredMessageIDs, "p1") || !containsID(zh.DeliveredMessageIDs, "p2") || containsID(zh.DeliveredMessageIDs, "a1") {
		t.Fatalf("unexpected delivered IDs on hot resume: %v", zh.DeliveredMessageIDs)
	}
	for _, want := range []string{"Claude（你的后台主动提醒 · 来自：无穷模式防空转拍板）", "顺嘴提一嘴 #2587", "Claude（你的后台主动提醒）", "喝水了吗"} {
		if !strings.Contains(zh.Prompt, want) {
			t.Errorf("zh hot prompt missing %q:\n%s", want, zh.Prompt)
		}
	}
	if strings.Contains(zh.Prompt, "普通回复") {
		t.Errorf("normal own reply leaked on hot resume:\n%s", zh.Prompt)
	}

	en := enHistoryPrompt(t, msgs, trigger, true, seen, maxHistoryRunes, maxPerMsgRunes)
	for _, want := range []string{"Claude (your background proactive message · From: 无穷模式防空转拍板)", "Claude (your background proactive message)"} {
		if !strings.Contains(en.Prompt, want) {
			t.Errorf("en hot prompt missing %q:\n%s", want, en.Prompt)
		}
	}
	peer := testBuildTurnPrompt(store.Agent{ID: "codex"}, historyTestNames(), msgs, nil, false, trigger, false, "", maxHistoryRunes, maxPerMsgRunes, i18n.LocaleZhCN, nil)
	if !strings.Contains(peer.Prompt, "Claude（后台主动提醒 · 来自：无穷模式防空转拍板）") {
		t.Errorf("peer prompt missing proactive label:\n%s", peer.Prompt)
	}

	seen["p1"], seen["p2"] = true, true
	again := zhHistoryPrompt(t, msgs, trigger, true, seen, maxHistoryRunes, maxPerMsgRunes)
	if len(again.DeliveredMessageIDs) != 1 || again.DeliveredMessageIDs[0] != "u2" || strings.Contains(again.Prompt, "顺嘴提一嘴") {
		t.Fatalf("proactive messages re-injected after seen: delivered=%v prompt=%s", again.DeliveredMessageIDs, again.Prompt)
	}
}

func TestEngineHotResumeSeesOutOfBandProactiveMessageOnce(t *testing.T) {
	t.Parallel()
	var (
		mu   sync.Mutex
		reqs []runtime.RunRequest
	)
	eng, st := setupTestEngine(t, func(_ context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
		mu.Lock()
		reqs = append(reqs, req)
		mu.Unlock()
		emit(runtime.Event{Kind: runtime.EventSessionInit, SessionID: "cli-sess-companion-1"})
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "收到"})
	})
	tp := mustTopicTitle(t, st, "daily-companion")

	// Turn 1 establishes the persistent CLI session.
	mustPostInput(t, eng, PostInput{TopicID: tp.ID, Content: "@claude 第一轮"})
	eng.Wait()

	// Out-of-band proactive message authored by background organizer as self.
	if _, err := st.CreateMessage(context.Background(), store.Message{
		TopicID:     tp.ID,
		Channel:     store.ChannelPublic,
		SenderType:  store.SenderAgent,
		SenderName:  "Claude",
		AgentID:     "claude",
		Content:     "无穷模式防空转（#2587）之前定今天上午拍板",
		RoutingNote: "proactive:无穷模式防空转拍板",
		Status:      store.StatusComplete,
	}); err != nil {
		t.Fatal(err)
	}

	// Turn 2 resumes the same CLI session and must receive the unseen proactive message.
	mustPostInput(t, eng, PostInput{TopicID: tp.ID, Content: "@claude 哎，那边是在干啥来着？"})
	eng.Wait()
	// Turn 3 must not re-inject the already delivered proactive message.
	mustPostInput(t, eng, PostInput{TopicID: tp.ID, Content: "@claude 好的知道了"})
	eng.Wait()

	mu.Lock()
	defer mu.Unlock()
	if len(reqs) != 3 {
		t.Fatalf("expected 3 runs, got %d", len(reqs))
	}
	if reqs[1].SessionID != "cli-sess-companion-1" {
		t.Fatalf("turn 2 did not resume CLI session: %q", reqs[1].SessionID)
	}
	if !strings.Contains(reqs[1].Prompt, "无穷模式防空转（#2587）之前定今天上午拍板") || !strings.Contains(reqs[1].Prompt, "来自：无穷模式防空转拍板") {
		t.Fatalf("turn 2 missed out-of-band proactive message:\n%s", reqs[1].Prompt)
	}
	if strings.Contains(reqs[2].Prompt, "无穷模式防空转（#2587）之前定今天上午拍板") {
		t.Fatalf("turn 3 duplicated already-seen proactive message:\n%s", reqs[2].Prompt)
	}
}

func TestExternalPeerTopicL0OmitsPrivateManuals(t *testing.T) {
	t.Parallel()
	self := store.Agent{ID: "antigravity", Name: "斑斑", DisplayName: "斑斑", Adapter: "antigravity", Available: true}
	forbidden := []string{"session search", "session read", "memory search", "companion memory set", "topic spawn", "topic archive", "clowder db"}
	for _, extKey := range []string{
		store.GroupTopicExternalKey("rg_demo"),
		store.FriendTopicExternalKey("dev_peer"),
		store.FriendThreadTopicExternalKey("dev_peer", "thr_1"),
	} {
		tp := store.Topic{ID: "tp-ext", Title: "群聊", ExternalKey: extKey}
		for _, loc := range []i18n.Locale{i18n.LocaleZhCN, i18n.LocaleEn} {
			got := buildSystemPromptForOSLocale(self, tp, []store.Agent{self}, true, TopicLineageContext{}, "darwin", loc)
			for _, f := range forbidden {
				if strings.Contains(got, f) {
					t.Errorf("external topic (%s, %s) L0 must omit private CLI manual %q", extKey, loc, f)
				}
			}
			if !strings.Contains(got, "peer list") {
				t.Errorf("external topic (%s, %s) L0 should retain peer coordination reference", extKey, loc)
			}
		}
	}
	for _, isDirect := range []bool{false, true} {
		for _, loc := range []i18n.Locale{i18n.LocaleZhCN, i18n.LocaleEn} {
			gp := BuildGroupSystemPrompt("测试群", nil, isDirect, loc)
			if !strings.Contains(gp, "group files") || !strings.Contains(gp, "group pull") {
				t.Errorf("BuildGroupSystemPrompt(direct=%v, %s) missing group files/pull hint:\n%s", isDirect, loc, gp)
			}
			for _, f := range forbidden {
				if strings.Contains(gp, f) {
					t.Errorf("BuildGroupSystemPrompt(direct=%v, %s) leaked %q", isDirect, loc, f)
				}
			}
		}
	}
}

func TestPromptAttachmentFileIDAndSessionHints(t *testing.T) {
	t.Parallel()
	atts := []store.Attachment{
		{ID: "rf_lazy01", Name: "spec.pdf", MimeType: "application/pdf", Size: 2048},
		{ID: "rf_local2", Name: "shot.png", MimeType: "image/png", Size: 1024, Path: "/tmp/shot.png"},
	}
	zhBrief := formatAttachmentBriefForLocale(atts, i18n.LocaleZhCN)
	if !strings.Contains(zhBrief, "spec.pdf (application/pdf, 2.0KB, 未下载, fileId: rf_lazy01)") || !strings.Contains(zhBrief, "path: /tmp/shot.png") {
		t.Fatalf("unexpected zh attachment brief: %s", zhBrief)
	}
	enBrief := formatAttachmentBriefForLocale(atts, i18n.LocaleEn)
	if !strings.Contains(enBrief, "spec.pdf (application/pdf, 2.0KB, not downloaded, fileId: rf_lazy01)") {
		t.Fatalf("unexpected en attachment brief: %s", enBrief)
	}
	self := store.Agent{ID: "antigravity", Name: "斑斑", DisplayName: "斑斑", Adapter: "antigravity", Available: true}
	tp := store.Topic{ID: "tp-work", Title: "工作"}
	for _, loc := range []i18n.Locale{i18n.LocaleZhCN, i18n.LocaleEn} {
		got := buildSystemPromptForOSLocale(self, tp, []store.Agent{self}, true, TopicLineageContext{}, "darwin", loc)
		for _, want := range []string{"--kind all|topic|friend|group|device", "friend:", "group:", "device:", "group files", "group pull"} {
			if !strings.Contains(got, want) {
				t.Errorf("normal L0 (%s) missing %q", loc, want)
			}
		}
	}
}

func TestParallelPromptDefersCompletedPeerUntilNextTurn(t *testing.T) {
	t.Parallel()
	e, st := setupTestEngine(t, nil)
	tp := mustTopicTitle(t, st, "parallel")
	add := func(m store.Message) store.Message {
		m.TopicID = tp.ID
		got, err := st.CreateMessage(t.Context(), m)
		if err != nil {
			t.Fatal(err)
		}
		return got
	}
	trigger := add(store.Message{SenderType: store.SenderUser, Content: "review"})
	peer := add(store.Message{SenderType: store.SenderAgent, AgentID: "codex", TriggerMessageID: trigger.ID, Content: "peer-verdict"})
	add(store.Message{SenderType: store.SenderAgent, AgentID: "gemini", TriggerMessageID: trigger.ID, Status: store.StatusStreaming})
	group := &parallelGroup{triggerID: trigger.ID, targets: []string{"claude", "codex", "gemini"}}
	tr := turnRunner{e: e, ctx: t.Context(), tp: tp, agent: store.Agent{ID: "claude"}, channel: store.ChannelPublic,
		task: queuedTask{topicID: tp.ID, trigger: trigger, parallel: group}}
	for _, session := range []string{"resume", ""} {
		got, seq := tr.preparePrompt(session)
		if strings.Contains(got.Prompt, peer.Content) || containsID(got.DeliveredMessageIDs, peer.ID) || seq != trigger.Seq || len(got.ActivePeers) != 1 {
			t.Fatalf("session %q: seq=%d prompt=%+v", session, seq, got)
		}
	}
	tr.task = queuedTask{topicID: tp.ID, trigger: add(store.Message{SenderType: store.SenderUser, Content: "compare"})}
	if got, _ := tr.preparePrompt("resume"); !strings.Contains(got.Prompt, peer.Content) || !containsID(got.DeliveredMessageIDs, peer.ID) {
		t.Fatalf("missing deferred reply: %+v", got)
	}
}
