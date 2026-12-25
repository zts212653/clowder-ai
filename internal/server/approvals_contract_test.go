package server

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/meow-club/clowder-ai-air/internal/accounts"
	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/friends"
	"github.com/meow-club/clowder-ai-air/internal/relay"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func seedLegacyMigrationDir(t *testing.T) string {
	t.Helper()
	root := t.TempDir()
	dir := filepath.Join(root, ".cat-cafe")
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	accountsJSON := `{"demo":{"authType":"api_key","clientId":"openai","baseUrl":"https://api.example.org/v1"}}`
	if err := os.WriteFile(filepath.Join(dir, "accounts.json"), []byte(accountsJSON), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "credentials.json"), []byte(`{"demo":{"apiKey":"sk-test-123456"}}`), 0o600); err != nil {
		t.Fatal(err)
	}
	return root
}

func TestApprovalRegistryContractsAllRegisteredActions(t *testing.T) {
	t.Parallel()
	st, err := store.Open(filepath.Join(t.TempDir(), "approvals-contract.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = st.Close() })
	ctx := context.Background()
	if _, err := st.CreateAgent(ctx, store.Agent{
		ID:          "mock-cat",
		Name:        "mock-cat",
		DisplayName: "斑斑",
		Adapter:     "mock",
		Model:       "mock-v1",
		Available:   true,
	}); err != nil {
		t.Fatal(err)
	}
	tp, err := st.CreateTopic(ctx, store.Topic{Title: "审批契约测试话题"}, nil)
	if err != nil {
		t.Fatal(err)
	}
	reg := runtime.NewDefaultRegistry()
	eng := engine.New(st, reg)
	srv := New(st, eng, reg)
	t.Cleanup(func() { srv.Close() })

	// Wire a minimal friends manager seeded with one peer so friend.send can be exercised.
	friendDir := t.TempDir()
	relayMgr, err := relay.NewManager(filepath.Join(friendDir, "relay.json"), srv.Handler(), "test")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { relayMgr.Close() })
	friendsCfg := filepath.Join(friendDir, "friends.json")
	if err := os.WriteFile(friendsCfg, []byte(`{"friends":[{"deviceId":"peer-contract-1","name":"契约好友","signPub":"AAAA"}]}`), 0o600); err != nil {
		t.Fatal(err)
	}
	fm, err := friends.NewManager(friendsCfg, relayMgr, st.ListAgents)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { fm.Close() })
	srv.SetFriendsManager(fm)

	ts := httptest.NewServer(srv.Handler())
	t.Cleanup(ts.Close)

	registered := eng.RegisteredApprovalActionTypes()
	if len(registered) == 0 {
		t.Fatal("expected built-in approval action handlers to be registered")
	}

	// 1. Unregistered actionType must return 400 and never persist, even when the
	//    caller passes kind="decision" or supplies decision options/preview.
	for _, body := range []map[string]any{
		{
			"topicId":     tp.ID,
			"fromAgentId": "mock-cat",
			"kind":        "action",
			"actionType":  "unregistered.action",
			"title":       "unregistered explicit",
		},
		{
			"topicId":     tp.ID,
			"fromAgentId": "mock-cat",
			"actionType":  "unregistered.inferred",
			"title":       "unregistered inferred",
		},
		{
			"topicId":     tp.ID,
			"fromAgentId": "mock-cat",
			"kind":        "decision",
			"actionType":  "no.such.action",
			"title":       "forged decision card",
			"preview":     []map[string]any{{"label": "伪造", "value": "forged"}},
		},
		{
			"topicId":     tp.ID,
			"fromAgentId": "mock-cat",
			"actionType":  "no.such.action",
			"title":       "inferred decision via options",
			"options":     []map[string]any{{"id": "opt-1", "label": "继续"}},
			"preview":     []map[string]any{{"label": "伪造", "value": "forged"}},
		},
	} {
		raw, _ := json.Marshal(body)
		resp, err := http.Post(ts.URL+"/api/v1/approvals", "application/json", bytes.NewReader(raw))
		if err != nil {
			t.Fatal(err)
		}
		respBody, _ := io.ReadAll(resp.Body)
		resp.Body.Close()
		if resp.StatusCode != http.StatusBadRequest {
			t.Fatalf("unregistered actionType %v: status=%d want 400 body=%s", body["actionType"], resp.StatusCode, string(respBody))
		}
	}
	if list, err := st.ListApprovals(ctx, store.ApprovalFilter{TopicID: tp.ID, Limit: 50}); err != nil || len(list) != 0 {
		t.Fatalf("unregistered actionType must not persist approvals: %+v (err=%v)", list, err)
	}

	// Prepare valid fixtures for every registered actionType.
	legacyRoot := seedLegacyMigrationDir(t)
	workDir := t.TempDir()
	existingSched, err := st.CreateSchedule(ctx, store.Schedule{
		Name:      "契约基准任务",
		CronExpr:  "0 9 * * *",
		Timezone:  "Asia/Shanghai",
		Prompt:    "check",
		TopicMode: store.ScheduleTopicReuse,
		TopicID:   tp.ID,
		Enabled:   true,
	})
	if err != nil {
		t.Fatal(err)
	}

	type actionContractFixture struct {
		payload              map[string]any
		expectLockedMetadata bool
		wantPreviewContains  string
	}
	fixtures := map[string]actionContractFixture{
		"agent.delete": {
			payload: map[string]any{
				"agentIds": []string{"mock-cat"},
				"reason":   "契约测试删除成员",
			},
			expectLockedMetadata: true,
			wantPreviewContains:  "待删成员",
		},
		"friend.send": {
			payload: map[string]any{
				"friendDeviceId": "peer-contract-1",
				"targetCat":      "banban",
				"text":           "契约测试消息",
			},
			expectLockedMetadata: true,
			wantPreviewContains:  "收件人",
		},
		"evolution.apply": {
			payload: map[string]any{
				"targetType":  "profile",
				"targetId":    "mock-cat",
				"field":       "cautions",
				"baseVersion": 0,
				"afterText":   "契约测试注意条款",
			},
			expectLockedMetadata: true,
			wantPreviewContains:  "目标",
		},
		"migration.import_providers": {
			payload:              map[string]any{"sourceDir": legacyRoot},
			expectLockedMetadata: true,
			wantPreviewContains:  "旧目录",
		},
		"schedule.create": {
			payload: map[string]any{
				"name":         "契约新建任务",
				"cronExpr":     "15 8 * * *",
				"timezone":     "Asia/Shanghai",
				"prompt":       "每日巡检",
				"topicMode":    "reuse",
				"topicId":      tp.ID,
				"projectPaths": []string{workDir},
			},
			wantPreviewContains: "触发周期",
		},
		"schedule.update": {
			payload: map[string]any{
				"scheduleId": existingSched.ID,
				"cronExpr":   "30 10 * * *",
			},
			wantPreviewContains: "目标任务",
		},
		"schedule.delete": {
			payload: map[string]any{
				"scheduleId": existingSched.ID,
			},
			wantPreviewContains: "目标任务",
		},
		"social.publish_profile": {
			payload: map[string]any{
				"displayName": "契约名片",
				"bio":         "独立工具构建者",
				"nowText":     "测试公开名片审批契约",
				"circles":     []string{"rsi"},
				"gateMode":    "open",
			},
			expectLockedMetadata: true,
			wantPreviewContains:  "展示名",
		},
		"social.create_post": {
			payload: map[string]any{
				"circleId": "rsi",
				"kind":     "finding",
				"title":    "契约动态标题",
				"body":     "契约动态正文",
			},
			expectLockedMetadata: true,
			wantPreviewContains:  "目标圈子",
		},
		"social.create_comment": {
			payload: map[string]any{
				"postId": "cp_contract_1",
				"body":   "契约评论正文",
			},
			expectLockedMetadata: true,
			wantPreviewContains:  "评论正文",
		},
		"social.toggle_like": {
			payload: map[string]any{
				"postId": "cp_contract_1",
			},
			expectLockedMetadata: true,
			wantPreviewContains:  "目标动态",
		},
		"social.knock": {
			payload: map[string]any{
				"deviceId":    "abcd1234abcd1234",
				"displayName": "契约同好",
				"intro":       "想交流 RSI 反例",
			},
			expectLockedMetadata: true,
			wantPreviewContains:  "敲门来意",
		},
		"feedback.draft": {
			payload: map[string]any{
				"type":        "bug",
				"title":       "契约测试反馈标题",
				"description": "契约测试反馈正文",
			},
			expectLockedMetadata: true,
			wantPreviewContains:  "类型",
		},
	}

	// Ensure fixture table covers 100% of registered actionTypes (no missing, no stale).
	seenRegistered := make(map[string]bool, len(registered))
	for _, actionType := range registered {
		seenRegistered[actionType] = true
		if _, ok := fixtures[actionType]; !ok {
			t.Errorf("registered actionType %q is missing from TestApprovalRegistryContractsAllRegisteredActions fixtures", actionType)
		}
	}
	for actionType := range fixtures {
		if !seenRegistered[actionType] {
			t.Errorf("stale actionType %q in contract fixtures is no longer registered", actionType)
		}
	}

	// 2. For every registered actionType, forged Preview (and forged decision kind/options)
	//    must be discarded and replaced by backend Validate output.
	for _, actionType := range registered {
		fx, ok := fixtures[actionType]
		if !ok {
			continue
		}
		for _, mode := range []struct {
			name string
			kind string
		}{
			{name: "forged_preview", kind: "action"},
			{name: "forged_decision_bypass", kind: "decision"},
		} {
			t.Run(actionType+"/"+mode.name, func(t *testing.T) {
				reqBody, _ := json.Marshal(map[string]any{
					"topicId":     tp.ID,
					"fromAgentId": "mock-cat",
					"kind":        mode.kind,
					"actionType":  actionType,
					"actionLabel": "伪造标签-FORGED-LABEL",
					"title":       "伪造标题-FORGED-TITLE",
					"summary":     "伪造摘要-FORGED-SUMMARY",
					"options": []map[string]any{
						{"id": "opt-fake", "label": "伪造选项-FORGED-OPTION"},
					},
					"preview": []map[string]any{
						{"label": "伪造预览", "value": "FORGED-PREVIEW-VALUE"},
					},
					"payload": fx.payload,
				})
				resp, err := http.Post(ts.URL+"/api/v1/approvals", "application/json", bytes.NewReader(reqBody))
				if err != nil {
					t.Fatal(err)
				}
				rawResp, _ := io.ReadAll(resp.Body)
				resp.Body.Close()
				if resp.StatusCode != http.StatusCreated {
					t.Fatalf("expected 201 for %s, got %d body=%s", actionType, resp.StatusCode, string(rawResp))
				}
				var created store.Approval
				if err := json.Unmarshal(rawResp, &created); err != nil {
					t.Fatal(err)
				}
				if actionType == store.ActionFeedbackDraft {
					t.Cleanup(func() { _, _, _ = st.CancelApprovalCAS(ctx, created.ID, "contract test cleanup") })
				}
				persisted, err := st.GetApproval(ctx, created.ID)
				if err != nil {
					t.Fatal(err)
				}
				if persisted.Kind != store.ApprovalKindAction {
					t.Fatalf("expected kind=action, got %q", persisted.Kind)
				}
				if len(persisted.Options) != 0 {
					t.Fatalf("action approval must not retain forged options, got %+v", persisted.Options)
				}
				if len(persisted.Preview) == 0 {
					t.Fatalf("expected backend-generated preview for %s, got empty", actionType)
				}
				previewJSON, _ := json.Marshal(persisted.Preview)
				if strings.Contains(string(previewJSON), "FORGED-PREVIEW-VALUE") || strings.Contains(string(previewJSON), "伪造预览") {
					t.Fatalf("forged preview leaked into persisted approval for %s: %s", actionType, string(previewJSON))
				}
				if !strings.Contains(string(previewJSON), fx.wantPreviewContains) {
					t.Fatalf("expected authoritative preview containing %q for %s, got %s", fx.wantPreviewContains, actionType, string(previewJSON))
				}
				if fx.expectLockedMetadata {
					if strings.Contains(persisted.Title, "FORGED-TITLE") ||
						strings.Contains(persisted.Summary, "FORGED-SUMMARY") ||
						strings.Contains(persisted.ActionLabel, "FORGED-LABEL") {
						t.Fatalf("handler with OverrideMetadata must overwrite client metadata: title=%q summary=%q label=%q",
							persisted.Title, persisted.Summary, persisted.ActionLabel)
					}
				}
			})
		}
	}
}

func TestApprovalStaleTargetsFailCleanlyOnResolve(t *testing.T) {
	t.Parallel()
	st, err := store.Open(filepath.Join(t.TempDir(), "approvals-stale.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = st.Close() })
	ctx := context.Background()
	if _, err := st.CreateAgent(ctx, store.Agent{
		ID:          "mock-cat",
		Name:        "mock-cat",
		DisplayName: "斑斑",
		Adapter:     "mock",
		Model:       "mock-v1",
		Available:   true,
	}); err != nil {
		t.Fatal(err)
	}
	tp, err := st.CreateTopic(ctx, store.Topic{Title: "审批失效目标测试话题"}, nil)
	if err != nil {
		t.Fatal(err)
	}
	reg := runtime.NewDefaultRegistry()
	eng := engine.New(st, reg)
	srv := New(st, eng, reg)
	accMgr := accounts.NewManager(filepath.Join(t.TempDir(), "accounts.json"))
	srv.SetAccountsManager(accMgr)
	t.Cleanup(func() { srv.Close() })
	ts := httptest.NewServer(srv.Handler())
	t.Cleanup(ts.Close)

	propose := func(t *testing.T, actionType string, payload map[string]any) store.Approval {
		t.Helper()
		raw, _ := json.Marshal(map[string]any{
			"topicId":     tp.ID,
			"fromAgentId": "mock-cat",
			"kind":        "action",
			"actionType":  actionType,
			"payload":     payload,
		})
		resp, err := http.Post(ts.URL+"/api/v1/approvals", "application/json", bytes.NewReader(raw))
		if err != nil {
			t.Fatal(err)
		}
		body, _ := io.ReadAll(resp.Body)
		resp.Body.Close()
		if resp.StatusCode != http.StatusCreated {
			t.Fatalf("propose %s failed: status=%d body=%s", actionType, resp.StatusCode, string(body))
		}
		var ap store.Approval
		if err := json.Unmarshal(body, &ap); err != nil {
			t.Fatal(err)
		}
		return ap
	}

	approve := func(t *testing.T, approvalID string) store.Approval {
		t.Helper()
		resp, err := http.Post(ts.URL+"/api/v1/approvals/"+approvalID+"/resolve", "application/json", bytes.NewBufferString(`{"decision":"approve"}`))
		if err != nil {
			t.Fatal(err)
		}
		body, _ := io.ReadAll(resp.Body)
		resp.Body.Close()
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("resolve %s failed: status=%d body=%s", approvalID, resp.StatusCode, string(body))
		}
		var settled store.Approval
		if err := json.Unmarshal(body, &settled); err != nil {
			t.Fatal(err)
		}
		return settled
	}

	t.Run("schedule.create/deleted_agentId", func(t *testing.T) {
		targetAgent, err := st.CreateAgent(ctx, store.Agent{
			ID:          "ephemeral-agent",
			Name:        "ephemeral-agent",
			DisplayName: "临时猫",
			Adapter:     "mock",
			Model:       "mock-v1",
			Available:   true,
		})
		if err != nil {
			t.Fatal(err)
		}
		ap := propose(t, "schedule.create", map[string]any{
			"name":      "目标成员被删",
			"cronExpr":  "0 9 * * *",
			"timezone":  "Asia/Shanghai",
			"prompt":    "hi",
			"topicMode": "new",
			"agentIds":  []string{targetAgent.ID},
		})
		if err := st.DeleteAgent(ctx, targetAgent.ID); err != nil {
			t.Fatal(err)
		}
		before, _ := st.ListSchedules(ctx)
		settled := approve(t, ap.ID)
		if settled.ExecStatus != store.ApprovalExecFailed || !strings.Contains(settled.ExecError, "成员") {
			t.Fatalf("expected execStatus=failed with missing agent error, got %+v", settled)
		}
		after, _ := st.ListSchedules(ctx)
		if len(after) != len(before) {
			t.Fatalf("failed approval must not create dirty schedule: before=%d after=%d", len(before), len(after))
		}
	})

	t.Run("schedule.create/deleted_topicId", func(t *testing.T) {
		targetTopic, err := st.CreateTopic(ctx, store.Topic{Title: "临时复用话题"}, nil)
		if err != nil {
			t.Fatal(err)
		}
		ap := propose(t, "schedule.create", map[string]any{
			"name":      "目标话题被删",
			"cronExpr":  "0 9 * * *",
			"timezone":  "Asia/Shanghai",
			"prompt":    "hi",
			"topicMode": "reuse",
			"topicId":   targetTopic.ID,
		})
		if err := st.DeleteTopic(ctx, targetTopic.ID); err != nil {
			t.Fatal(err)
		}
		before, _ := st.ListSchedules(ctx)
		settled := approve(t, ap.ID)
		if settled.ExecStatus != store.ApprovalExecFailed || !strings.Contains(settled.ExecError, "不存在") {
			t.Fatalf("expected execStatus=failed with missing topic error, got %+v", settled)
		}
		after, _ := st.ListSchedules(ctx)
		if len(after) != len(before) {
			t.Fatalf("failed approval must not create dirty schedule: before=%d after=%d", len(before), len(after))
		}
	})

	t.Run("schedule.create/deleted_projectPaths", func(t *testing.T) {
		dir := filepath.Join(t.TempDir(), "vanish-create")
		if err := os.MkdirAll(dir, 0o755); err != nil {
			t.Fatal(err)
		}
		ap := propose(t, "schedule.create", map[string]any{
			"name":         "目标目录被删",
			"cronExpr":     "0 9 * * *",
			"timezone":     "Asia/Shanghai",
			"prompt":       "hi",
			"topicMode":    "new",
			"projectPaths": []string{dir},
		})
		if err := os.RemoveAll(dir); err != nil {
			t.Fatal(err)
		}
		before, _ := st.ListSchedules(ctx)
		settled := approve(t, ap.ID)
		if settled.ExecStatus != store.ApprovalExecFailed || !strings.Contains(settled.ExecError, "不存在") {
			t.Fatalf("expected execStatus=failed with missing projectPath error, got %+v", settled)
		}
		after, _ := st.ListSchedules(ctx)
		if len(after) != len(before) {
			t.Fatalf("failed approval must not create dirty schedule: before=%d after=%d", len(before), len(after))
		}
	})

	t.Run("schedule.update/deleted_topicId_and_projectPaths", func(t *testing.T) {
		sched, err := st.CreateSchedule(ctx, store.Schedule{
			Name:      "原任务",
			CronExpr:  "0 9 * * *",
			Timezone:  "Asia/Shanghai",
			Prompt:    "orig",
			TopicMode: store.ScheduleTopicNew,
			Enabled:   true,
		})
		if err != nil {
			t.Fatal(err)
		}

		// Deleted reuse topicId
		targetTopic, err := st.CreateTopic(ctx, store.Topic{Title: "更新目标话题"}, nil)
		if err != nil {
			t.Fatal(err)
		}
		apTopic := propose(t, "schedule.update", map[string]any{
			"scheduleId": sched.ID,
			"topicMode":  "reuse",
			"topicId":    targetTopic.ID,
		})
		if err := st.DeleteTopic(ctx, targetTopic.ID); err != nil {
			t.Fatal(err)
		}
		settledTopic := approve(t, apTopic.ID)
		if settledTopic.ExecStatus != store.ApprovalExecFailed || !strings.Contains(settledTopic.ExecError, "不存在") {
			t.Fatalf("expected execStatus=failed when update target topic deleted, got %+v", settledTopic)
		}
		got, err := st.GetSchedule(ctx, sched.ID)
		if err != nil || got.TopicMode != store.ScheduleTopicNew || got.TopicID != "" {
			t.Fatalf("failed schedule.update must not leave dirty topic target: %+v (err=%v)", got, err)
		}

		// Deleted projectPath
		dir := filepath.Join(t.TempDir(), "vanish-update")
		if err := os.MkdirAll(dir, 0o755); err != nil {
			t.Fatal(err)
		}
		apDir := propose(t, "schedule.update", map[string]any{
			"scheduleId":   sched.ID,
			"projectPaths": []string{dir},
		})
		if err := os.RemoveAll(dir); err != nil {
			t.Fatal(err)
		}
		settledDir := approve(t, apDir.ID)
		if settledDir.ExecStatus != store.ApprovalExecFailed || !strings.Contains(settledDir.ExecError, "不存在") {
			t.Fatalf("expected execStatus=failed when update projectPath deleted, got %+v", settledDir)
		}
		got, err = st.GetSchedule(ctx, sched.ID)
		if err != nil || len(got.ProjectPaths) != 0 {
			t.Fatalf("failed schedule.update must not leave dirty projectPaths: %+v (err=%v)", got, err)
		}
	})

	t.Run("schedule.delete/already_deleted", func(t *testing.T) {
		sched, err := st.CreateSchedule(ctx, store.Schedule{
			Name:      "待删任务",
			CronExpr:  "0 9 * * *",
			Timezone:  "Asia/Shanghai",
			Prompt:    "bye",
			TopicMode: store.ScheduleTopicNew,
			Enabled:   true,
		})
		if err != nil {
			t.Fatal(err)
		}
		ap := propose(t, "schedule.delete", map[string]any{"scheduleId": sched.ID})
		if err := st.DeleteSchedule(ctx, sched.ID); err != nil {
			t.Fatal(err)
		}
		settled := approve(t, ap.ID)
		if settled.ExecStatus != store.ApprovalExecFailed {
			t.Fatalf("expected execStatus=failed when schedule already deleted, got %+v", settled)
		}
	})

	t.Run("migration.import_providers/deleted_sourceDir", func(t *testing.T) {
		legacyRoot := seedLegacyMigrationDir(t)
		beforeCount := len(accMgr.List(ctx).Providers)
		ap := propose(t, "migration.import_providers", map[string]any{"sourceDir": legacyRoot})
		if err := os.RemoveAll(legacyRoot); err != nil {
			t.Fatal(err)
		}
		settled := approve(t, ap.ID)
		if settled.ExecStatus != store.ApprovalExecFailed || !strings.Contains(settled.ExecError, "旧目录已不存在") {
			t.Fatalf("expected execStatus=failed with missing sourceDir error, got %+v", settled)
		}
		afterProviders := accMgr.List(ctx).Providers
		if len(afterProviders) != beforeCount {
			t.Fatalf("failed migration approval must not import dirty providers: before=%d after=%d", beforeCount, len(afterProviders))
		}
		for _, p := range afterProviders {
			if strings.EqualFold(p.Name, "demo") {
				t.Fatalf("failed migration approval leaked demo provider: %+v", p)
			}
		}
	})
}

func TestApprovalFieldLimitCompatibilityAndEnforcement(t *testing.T) {
	t.Parallel()
	st, _, ts, tp := setupApprovalServerTest(t)
	ctx := context.Background()

	legacyRoot := seedLegacyMigrationDir(t)
	overTitle := strings.Repeat("标", store.MaxTitleRunes+1)
	overSummary := strings.Repeat("摘", store.MaxPromptRunes+1)
	overPreviewVal := strings.Repeat("预", store.MaxSummaryRunes+1)

	postApproval := func(t *testing.T, body map[string]any) (int, []byte) {
		t.Helper()
		raw, _ := json.Marshal(body)
		resp, err := http.Post(ts.URL+"/api/v1/approvals", "application/json", bytes.NewReader(raw))
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()
		out, _ := io.ReadAll(resp.Body)
		return resp.StatusCode, out
	}

	// 1. Compatible with prior behavior: schedule.create discards caller preview/options
	//    even when oversized, while preserving authoritative preview.
	code, raw := postApproval(t, map[string]any{
		"topicId":     tp.ID,
		"fromAgentId": "mock-cat",
		"kind":        "action",
		"actionType":  "schedule.create",
		"title":       "自定义定时标题",
		"summary":     "自定义定时摘要",
		"preview":     []map[string]any{{"label": overTitle, "value": overPreviewVal}},
		"options":     []map[string]any{{"label": overTitle, "description": overPreviewVal}},
		"payload": map[string]any{
			"name":      "超长伪造预览兼容测试",
			"cronExpr":  "0 9 * * *",
			"timezone":  "Asia/Shanghai",
			"prompt":    "check",
			"topicMode": "new",
		},
	})
	if code != http.StatusCreated {
		t.Fatalf("schedule.create with discarded oversized preview/options: status=%d want 201 body=%s", code, string(raw))
	}
	var schedCreated store.Approval
	if err := json.Unmarshal(raw, &schedCreated); err != nil {
		t.Fatal(err)
	}
	if schedCreated.Title != "自定义定时标题" || schedCreated.Summary != "自定义定时摘要" {
		t.Fatalf("schedule.create should preserve valid custom metadata, got title=%q summary=%q", schedCreated.Title, schedCreated.Summary)
	}
	if len(schedCreated.Options) != 0 {
		t.Fatalf("schedule.create must drop caller options, got %+v", schedCreated.Options)
	}
	if previewJSON, _ := json.Marshal(schedCreated.Preview); strings.Contains(string(previewJSON), "预") {
		t.Fatalf("schedule.create leaked caller preview: %s", string(previewJSON))
	}

	// 2. schedule.create retains caller title/summary/actionLabel, so oversized custom
	//    metadata must still be rejected with 400.
	for _, tc := range []struct {
		name string
		body map[string]any
	}{
		{
			name: "oversized_title",
			body: map[string]any{
				"topicId":     tp.ID,
				"fromAgentId": "mock-cat",
				"kind":        "action",
				"actionType":  "schedule.create",
				"title":       overTitle,
				"payload": map[string]any{
					"name": "越界标题", "cronExpr": "0 9 * * *", "timezone": "Asia/Shanghai", "prompt": "check", "topicMode": "new",
				},
			},
		},
		{
			name: "oversized_summary",
			body: map[string]any{
				"topicId":     tp.ID,
				"fromAgentId": "mock-cat",
				"kind":        "action",
				"actionType":  "schedule.create",
				"summary":     overSummary,
				"payload": map[string]any{
					"name": "越界摘要", "cronExpr": "0 9 * * *", "timezone": "Asia/Shanghai", "prompt": "check", "topicMode": "new",
				},
			},
		},
	} {
		code, raw := postApproval(t, tc.body)
		if code != http.StatusBadRequest {
			t.Fatalf("schedule.create %s: status=%d want 400 body=%s", tc.name, code, string(raw))
		}
	}

	// 3. Compatible with prior behavior: migration.import_providers unconditionally
	//    overrides caller title/summary/actionLabel/preview/options, so oversized
	//    caller metadata does not fail with 400.
	code, raw = postApproval(t, map[string]any{
		"topicId":     tp.ID,
		"fromAgentId": "mock-cat",
		"kind":        "decision",
		"actionType":  "migration.import_providers",
		"title":       overTitle,
		"summary":     overSummary,
		"actionLabel": overTitle,
		"preview":     []map[string]any{{"label": overTitle, "value": overPreviewVal}},
		"options":     []map[string]any{{"label": overTitle, "description": overPreviewVal}},
		"payload":     map[string]any{"sourceDir": legacyRoot},
	})
	if code != http.StatusCreated {
		t.Fatalf("migration.import_providers with discarded oversized fields: status=%d want 201 body=%s", code, string(raw))
	}
	var migCreated store.Approval
	if err := json.Unmarshal(raw, &migCreated); err != nil {
		t.Fatal(err)
	}
	if migCreated.Kind != store.ApprovalKindAction || migCreated.Title != "导入旧版 API 服务商" || migCreated.ActionLabel != "搬家导入服务商" {
		t.Fatalf("migration.import_providers metadata not replaced cleanly: %+v", migCreated)
	}

	// 4. Decision cards (empty or decision.choice actionType) still enforce all field limits.
	code, raw = postApproval(t, map[string]any{
		"topicId":     tp.ID,
		"fromAgentId": "mock-cat",
		"kind":        "decision",
		"actionType":  "decision.choice",
		"title":       "正常拍板标题",
		"options":     []map[string]any{{"label": "方案 A"}, {"label": "方案 B"}},
	})
	if code != http.StatusCreated {
		t.Fatalf("valid decision.choice: status=%d want 201 body=%s", code, string(raw))
	}

	beforeCount, err := st.ListApprovals(ctx, store.ApprovalFilter{TopicID: tp.ID, Limit: 200})
	if err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		name string
		body map[string]any
	}{
		{
			name: "decision_oversized_title",
			body: map[string]any{"topicId": tp.ID, "kind": "decision", "title": overTitle},
		},
		{
			name: "decision_oversized_option",
			body: map[string]any{"topicId": tp.ID, "kind": "decision", "title": "ok", "options": []map[string]any{{"label": overTitle}}},
		},
		{
			name: "decision_oversized_preview",
			body: map[string]any{"topicId": tp.ID, "kind": "decision", "title": "ok", "preview": []map[string]any{{"label": "k", "value": overPreviewVal}}},
		},
	} {
		code, raw := postApproval(t, tc.body)
		if code != http.StatusBadRequest {
			t.Fatalf("%s: status=%d want 400 body=%s", tc.name, code, string(raw))
		}
	}
	afterCount, err := st.ListApprovals(ctx, store.ApprovalFilter{TopicID: tp.ID, Limit: 200})
	if err != nil {
		t.Fatal(err)
	}
	if len(afterCount) != len(beforeCount) {
		t.Fatalf("rejected decision cards must not persist: before=%d after=%d", len(beforeCount), len(afterCount))
	}
}
