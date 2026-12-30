package main

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"testing"

	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/server"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func TestAgentProfileCLI(t *testing.T) {
	t.Setenv("CLOWDER_AGENT_ID", "")
	t.Setenv("CLOWDER_TOPIC_ID", "")
	t.Setenv("CLOWDER_MESSAGE_ID", "")
	st, err := store.Open(":memory:")
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	defer st.Close()

	reg := runtime.NewDefaultRegistry()
	eng := engine.New(st, reg)
	srv := server.New(st, eng, reg)
	defer srv.Close()
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	if _, err := st.CreateAgent(context.Background(), store.Agent{
		ID:          "codex",
		Name:        "砚砚",
		DisplayName: "砚砚",
		Adapter:     "mock",
		Available:   true,
	}); err != nil {
		t.Fatalf("CreateAgent: %v", err)
	}
	tp, err := st.CreateTopic(context.Background(), store.Topic{Title: "画像提案"}, nil)
	if err != nil {
		t.Fatalf("CreateTopic: %v", err)
	}
	evMsg, err := st.CreateMessage(context.Background(), store.Message{
		TopicID: tp.ID, Channel: store.ChannelPublic, SenderType: store.SenderUser, SenderName: "用户",
		Content: "继续推进协作实证沉淀", Status: store.StatusComplete,
	})
	if err != nil {
		t.Fatalf("create evidence message: %v", err)
	}
	evidenceArg := tp.ID + ":" + evMsg.ID

	var out bytes.Buffer
	if err := runAgentCLI([]string{
		"profile", "set", "砚砚",
		"--api", ts.URL,
		"--summary", "审校把关手",
		"--strengths", "擅长边界检查",
		"--cautions", "防过度细化",
		"--personality", "严谨带点小毒舌",
		"--moments", "管额度叫猫粮",
		"--sources", "PR审查,测试回归",
	}, "", nil, &out); err != nil {
		t.Fatalf("profile set by display name: %v", err)
	}
	if !strings.Contains(out.String(), "已更新 砚砚") {
		t.Fatalf("unexpected set output: %s", out.String())
	}

	out.Reset()
	if err := runAgentCLI([]string{"profile", "list", "--api", ts.URL}, "", nil, &out); err != nil {
		t.Fatalf("profile list: %v", err)
	}
	for _, want := range []string{"砚砚", "审校把关手", "擅长边界检查", "防过度细化", "严谨带点小毒舌", "管额度叫猫粮", "PR审查、测试回归"} {
		if !strings.Contains(out.String(), want) {
			t.Errorf("list output missing %q:\n%s", want, out.String())
		}
	}

	// Agent profile writes apply silently; protected summary is skipped without a card.
	t.Setenv("CLOWDER_TOPIC_ID", tp.ID)
	t.Setenv("CLOWDER_MESSAGE_ID", evMsg.ID)
	out.Reset()
	if err := runAgentCLI([]string{
		"profile", "set", "codex",
		"--api", ts.URL,
		"--as-agent",
		"--evidence", evidenceArg,
		"--strengths", "漏传基线不应写入",
	}, "", nil, &out); err == nil || !strings.Contains(err.Error(), "--expected-version") {
		t.Fatalf("agent profile set without --expected-version must error: err=%v out=%s", err, out.String())
	}
	beforeAgent, _ := st.GetAgent(context.Background(), "codex")
	if beforeAgent.Profile.Strengths != "擅长边界检查" {
		t.Fatalf("missing version must not mutate profile: %+v", beforeAgent.Profile)
	}

	// Legal initial baseline 0 is accepted when explicitly passed.
	if _, err := st.CreateAgent(context.Background(), store.Agent{
		ID: "fresh0", Name: "fresh0", DisplayName: "fresh0", Adapter: "mock", Available: true,
	}); err != nil {
		t.Fatalf("create fresh0: %v", err)
	}
	out.Reset()
	if err := runAgentCLI([]string{
		"profile", "set", "fresh0",
		"--api", ts.URL,
		"--as-agent",
		"--expected-version", "0",
		"--evidence", evidenceArg,
		"--strengths", "初始版本零合法写入",
	}, "", nil, &out); err != nil {
		t.Fatalf("legal --expected-version 0 should succeed: %v", err)
	}
	if !strings.Contains(out.String(), "已自动应用") {
		t.Fatalf("expected silent apply on legal version 0: %s", out.String())
	}
	if fresh, _ := st.GetAgent(context.Background(), "fresh0"); fresh.Profile.Strengths != "初始版本零合法写入" {
		t.Fatalf("version 0 update did not apply: %+v", fresh.Profile)
	}
	if _, err := st.CreateAgent(context.Background(), store.Agent{
		ID: "freshclear0", Name: "freshclear0", DisplayName: "freshclear0", Adapter: "mock", Available: true,
		Profile: store.AgentProfile{Strengths: "初始可清空", AutoUpdate: true},
	}); err != nil {
		t.Fatalf("create freshclear0: %v", err)
	}
	out.Reset()
	if err := runAgentCLI([]string{
		"profile", "clear", "freshclear0",
		"--api", ts.URL,
		"--as-agent",
		"--expected-version", "0",
		"--evidence", evidenceArg,
	}, "", nil, &out); err != nil {
		t.Fatalf("legal clear --expected-version 0 should succeed: %v", err)
	}
	if !strings.Contains(out.String(), "已自动应用") {
		t.Fatalf("expected silent clear on legal version 0: %s", out.String())
	}
	if freshClear, _ := st.GetAgent(context.Background(), "freshclear0"); freshClear.Profile.Strengths != "" {
		t.Fatalf("legal version 0 clear did not apply: %+v", freshClear.Profile)
	}

	out.Reset()
	if err := runAgentCLI([]string{
		"profile", "set", "codex",
		"--api", ts.URL,
		"--as-agent",
		"--expected-version", strconv.FormatInt(beforeAgent.Profile.Version, 10),
		"--evidence", evidenceArg,
		"--summary", "单次搬家任务流水账",
		"--strengths", "擅长边界检查与回归审计",
	}, "", nil, &out); err != nil {
		t.Fatalf("agent profile silent update on unlocked profile: %v", err)
	}
	if !strings.Contains(out.String(), "已提交审批授权卡") || !strings.Contains(out.String(), "已自动应用") {
		t.Fatal(out.String())
	}
	mid, _ := st.GetAgent(context.Background(), "codex")
	if mid.Profile.Summary != "审校把关手" {
		t.Fatalf("expected human summary preserved on --as-agent update, got %q", mid.Profile.Summary)
	}
	if mid.Profile.Strengths != "擅长边界检查与回归审计" {
		t.Fatalf("agent unlocked field should apply silently, got %q", mid.Profile.Strengths)
	}

	// Stale baseline skips 409 and preserves the manual/current content.
	manualStrengths := "人工手改后的擅长"
	if _, err := st.UpdateAgentProfile(context.Background(), "codex", store.AgentProfilePatch{
		Strengths: &manualStrengths, ExpectedVersion: &mid.Profile.Version,
	}); err != nil {
		t.Fatalf("manual profile edit: %v", err)
	}
	out.Reset()
	if err := runAgentCLI([]string{
		"profile", "set", "codex",
		"--api", ts.URL,
		"--as-agent",
		"--expected-version", strconv.FormatInt(beforeAgent.Profile.Version, 10),
		"--evidence", evidenceArg,
		"--strengths", "旧基线覆盖应跳过",
	}, "", nil, &out); err != nil {
		t.Fatalf("stale baseline should skip without error: %v", err)
	}
	if !strings.Contains(out.String(), "已跳过") {
		t.Fatalf("stale baseline should report skipped: %s", out.String())
	}
	if afterStale, _ := st.GetAgent(context.Background(), "codex"); afterStale.Profile.Strengths != manualStrengths {
		t.Fatalf("stale baseline overwrote current profile: %+v", afterStale.Profile)
	}

	// Oversized field -> 400 error surfaced by CLI, no success output, profile unchanged.
	out.Reset()
	tooLong := strings.Repeat("审", store.AgentProfileSummaryMaxRunes+1)
	err = runAgentCLI([]string{
		"profile", "set", "砚砚",
		"--api", ts.URL,
		"--summary", tooLong,
		"--strengths", "合法改动",
	}, "", nil, &out)
	if err == nil {
		t.Fatalf("expected oversized profile set to fail with 400")
	}
	if strings.Contains(out.String(), "已更新") {
		t.Fatalf("CLI must not print success on 400: %s", out.String())
	}
	afterReject, _ := st.GetAgent(context.Background(), "codex")
	if afterReject.Profile.Summary != mid.Profile.Summary || afterReject.Profile.Strengths != manualStrengths {
		t.Fatalf("rejected CLI write mutated profile: %+v", afterReject.Profile)
	}

	// Lock profile -> interactive --as-agent submits authorization card without mutating.
	locked := false
	if _, err := st.UpdateAgentProfile(context.Background(), "codex", store.AgentProfilePatch{AutoUpdate: &locked}); err != nil {
		t.Fatalf("lock: %v", err)
	}
	beforeLocked, _ := st.GetAgent(context.Background(), "codex")
	// Use the open snapshot for grouping against a now locked server.
	out.Reset()
	err = submitAgentProfileProposals(ts.URL, "codex", mid, store.AgentProfilePatch{Clear: true, ExpectedVersion: &beforeLocked.Profile.Version}, []string{evidenceArg}, false, &out)
	if err != nil || strings.Count(out.String(), "status=pending") != 2 {
		t.Fatalf("both batches should be pending: %v %s", err, out.String())
	}
	out.Reset()
	if err := runAgentCLI([]string{"profile", "set", "codex", "--api", ts.URL, "--as-agent", "--expected-version", strconv.FormatInt(beforeLocked.Profile.Version, 10), "--evidence", evidenceArg, "--summary", "非法改写"}, "", nil, &out); err != nil {
		t.Fatalf("locked profile interactive edit should propose card: %v", err)
	}
	if !strings.Contains(out.String(), "已提交审批授权卡") || !strings.Contains(out.String(), "等待人类批准") {
		t.Fatalf("locked profile should submit authorization card: %s", out.String())
	}
	if afterLocked, _ := st.GetAgent(context.Background(), "codex"); afterLocked.Profile.Summary != mid.Profile.Summary {
		t.Fatalf("locked profile mutated: %+v", afterLocked.Profile)
	}
	out.Reset()
	if err := runAgentCLI([]string{"profile", "clear", "codex", "--api", ts.URL, "--as-agent", "--evidence", evidenceArg}, "", nil, &out); err == nil || !strings.Contains(err.Error(), "--expected-version") {
		t.Fatalf("agent profile clear without --expected-version must error: err=%v out=%s", err, out.String())
	}

	// Unlocked multi-field agent clear skips protected summary and clears the rest silently.
	unlocked := true
	if _, err := st.UpdateAgentProfile(context.Background(), "codex", store.AgentProfilePatch{AutoUpdate: &unlocked}); err != nil {
		t.Fatalf("unlock: %v", err)
	}
	beforeClear, _ := st.GetAgent(context.Background(), "codex")
	out.Reset()
	if err := runAgentCLI([]string{"profile", "clear", "codex", "--api", ts.URL, "--as-agent", "--expected-version", strconv.FormatInt(beforeClear.Profile.Version, 10), "--evidence", evidenceArg}, "", nil, &out); err != nil {
		t.Fatalf("agent profile clear updates: %v", err)
	}
	if strings.Count(out.String(), "已自动应用") != 1 || !strings.Contains(out.String(), "已提交审批授权卡") {
		t.Fatalf("multi-field clear feedback missing: %s", out.String())
	}
	cleared, _ := st.GetAgent(context.Background(), "codex")
	if cleared.Profile.Summary != mid.Profile.Summary || cleared.Profile.Strengths != "" || cleared.Profile.Cautions != "" ||
		cleared.Profile.Personality != "" || cleared.Profile.Moments != "" {
		t.Fatalf("agent clear should preserve summary and clear unlocked fields: %+v", cleared.Profile)
	}

	for _, args := range [][]string{{"clear", "absent"}, {"set", "absent", "--summary", "x"}, {"set", "codex", "--sources", "review"}} {
		out.Reset()
		err := runAgentCLI(append(append([]string{"profile"}, args...), "--api", ts.URL, "--as-agent", "--expected-version", "0"), "", nil, &out)
		if err == nil || args[1] == "absent" && !strings.Contains(err.Error(), "not found") {
			t.Fatalf("%v: %v %s", args, err, out.String())
		}
	}
	// Human clear succeeds.
	t.Setenv("CLOWDER_TOPIC_ID", "")
	t.Setenv("CLOWDER_MESSAGE_ID", "")
	out.Reset()
	if err := runAgentCLI([]string{"profile", "clear", "codex", "--api", ts.URL}, "", nil, &out); err != nil {
		t.Fatalf("clear: %v", err)
	}
	got, _ := st.GetAgent(context.Background(), "codex")
	if got.Profile.HasContent() {
		t.Fatalf("expected cleared profile, got %+v", got.Profile)
	}
	t.Setenv("CLOWDER_TOPIC_ID", tp.ID)
	t.Setenv("CLOWDER_MESSAGE_ID", evMsg.ID)
	out.Reset()
	err = runAgentCLI([]string{"profile", "clear", "codex", "--api", ts.URL, "--as-agent", "--expected-version", strconv.FormatInt(got.Profile.Version, 10), "--json"}, "", nil, &out)
	var skip map[string]any
	if err != nil || json.Unmarshal(out.Bytes(), &skip) != nil || skip["skipped"] != true || skip["message"] == nil {
		t.Fatalf("no-op: %v %s", err, out.String())
	}
}

func TestAgentCreateCloneAndProfileCLI(t *testing.T) {
	t.Parallel()
	st, err := store.Open(":memory:")
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	defer st.Close()

	ctx := context.Background()
	if _, err := st.CreateAgent(ctx, store.Agent{
		ID:              "banban",
		Name:            "banban",
		DisplayName:     "斑斑",
		CustomName:      true,
		Adapter:         "claude",
		Model:           "claude-opus-4-6",
		ReasoningEffort: "high",
		Color:           "#D97757",
		Available:       true,
	}); err != nil {
		t.Fatalf("CreateAgent seed: %v", err)
	}

	reg := runtime.NewDefaultRegistry()
	eng := engine.New(st, reg)
	srv := server.New(st, eng, reg)
	defer srv.Close()
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	// 1. Clone from existing cat + role preset + explicit profile override + display-name only.
	var out bytes.Buffer
	if err := runAgentCLI([]string{
		"create",
		"--api", ts.URL,
		"--from", "斑斑",
		"--display-name", "斑斑·审",
		"--role", "pm",
		"--summary", "专审前端与架构减法",
		"--personality", "直爽犀利",
	}, "", strings.NewReader(""), &out); err != nil {
		t.Fatalf("agent create --from/--role failed: %v", err)
	}
	var cloned store.Agent
	if err := json.Unmarshal(out.Bytes(), &cloned); err != nil {
		t.Fatalf("decode cloned JSON: %v (out=%s)", err, out.String())
	}
	if cloned.Adapter != "claude" || cloned.Model != "claude-opus-4-6" || cloned.ReasoningEffort != "high" || cloned.Color != "#D97757" {
		t.Fatalf("cloned runtime fields mismatch: %+v", cloned)
	}
	if cloned.DisplayName != "斑斑·审" || cloned.Name == "" {
		t.Fatalf("unexpected clone name/displayName: %+v", cloned)
	}
	if cloned.Profile.Summary != "专审前端与架构减法" || cloned.Profile.Personality != "直爽犀利" || cloned.Profile.Strengths == "" || !cloned.Profile.AutoUpdate {
		t.Fatalf("expected role preset + flag overrides in profile, got %+v", cloned.Profile)
	}

	// 2. Cloning with a different --adapter must NOT carry over old adapter's model/color.
	out.Reset()
	if err := runAgentCLI([]string{
		"create",
		"--api", ts.URL,
		"--from", "banban",
		"--adapter", "codex",
		"--display-name", "审审",
	}, "", strings.NewReader(""), &out); err != nil {
		t.Fatalf("agent create --from with adapter override failed: %v", err)
	}
	var switched store.Agent
	if err := json.Unmarshal(out.Bytes(), &switched); err != nil {
		t.Fatalf("decode switched JSON: %v", err)
	}
	codexSpec, _ := runtime.FindSpec("codex")
	if switched.Adapter != "codex" || switched.Model != "" || switched.Color != codexSpec.Color {
		t.Fatalf("expected clean codex adapter defaults, got adapter=%q model=%q color=%q (want color=%q)",
			switched.Adapter, switched.Model, switched.Color, codexSpec.Color)
	}

	// 3. agent update must reject --from and profile flags (ADR 019).
	out.Reset()
	if err := runAgentCLI([]string{"update", cloned.ID, "--from", "banban", "--api", ts.URL}, "", strings.NewReader(""), &out); err == nil {
		t.Fatalf("expected agent update --from to fail")
	}
	out.Reset()
	if err := runAgentCLI([]string{"update", cloned.ID, "--summary", "非法改画像", "--api", ts.URL}, "", strings.NewReader(""), &out); err == nil {
		t.Fatalf("expected agent update --summary to fail")
	}
}

func TestCLIToolsModelsCLI(t *testing.T) {
	t.Parallel()
	var gotRefresh string
	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/api/v1/harnesses" {
			http.NotFound(w, r)
			return
		}
		gotRefresh = r.URL.Query().Get("refresh")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"harnesses": []runtime.DetectedHarness{
				{
					ID:                  "claude",
					Label:               "Claude Code",
					Installed:           true,
					AuthStatus:          "logged_in",
					AuthAccount:         "alice@example.com",
					DefaultModel:        "claude-opus-4-6",
					DefaultEffort:       "high",
					DefaultEffortLevels: []string{"low", "medium", "high"},
					ModelsSource:        "live",
					ModelOptions: []runtime.ModelOption{
						{ID: "claude-opus-4-6", EffortLevels: []string{"low", "medium", "high"}},
						{ID: "claude-sonnet-4-6"},
					},
				},
				{
					ID:        "codex",
					Label:     "Codex",
					Installed: false,
					Models:    []string{"gpt-5.4"},
				},
			},
		})
	}))
	defer ts.Close()

	// Text output filtered to claude with --refresh.
	var out bytes.Buffer
	if err := runCLIToolsCommandWithDB([]string{"models", "claude", "--refresh", "--api", ts.URL}, "", &out); err != nil {
		t.Fatalf("cli models claude failed: %v", err)
	}
	if gotRefresh != "1" {
		t.Fatalf("expected refresh=1 query, got %q", gotRefresh)
	}
	text := out.String()
	for _, want := range []string{"claude", "Claude Code", "alice@example.com", "claude-opus-4-6", "claude-sonnet-4-6", "low, medium, high"} {
		if !strings.Contains(text, want) {
			t.Errorf("cli models output missing %q:\n%s", want, text)
		}
	}
	if strings.Contains(text, "codex") {
		t.Errorf("filtered output should not include codex:\n%s", text)
	}

	// JSON output for all harnesses.
	out.Reset()
	if err := runCLIToolsCommandWithDB([]string{"models", "--json", "--api", ts.URL}, "", &out); err != nil {
		t.Fatalf("cli models --json failed: %v", err)
	}
	var parsed struct {
		Harnesses []runtime.DetectedHarness `json:"harnesses"`
	}
	if err := json.Unmarshal(out.Bytes(), &parsed); err != nil || len(parsed.Harnesses) != 2 {
		t.Fatalf("unexpected json output: err=%v count=%d out=%s", err, len(parsed.Harnesses), out.String())
	}

	// Unknown adapter returns clear error.
	out.Reset()
	if err := runCLIToolsCommandWithDB([]string{"models", "nonexistent-cli", "--api", ts.URL}, "", &out); err == nil {
		t.Fatalf("expected error for unknown adapter filter")
	}
}
