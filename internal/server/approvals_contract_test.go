package server

import (
	"context"
	"encoding/json"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/meow-club/clowder-ai-air/internal/elevate"
	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/friends"
	"github.com/meow-club/clowder-ai-air/internal/relay"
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
	ctx := context.Background()
	srv, st, eng, _ := newTestServer(t, store.Agent{
		ID: "mock-cat", Name: "mock-cat", DisplayName: "斑斑", Adapter: "mock", Model: "mock-v1", Available: true,
	})
	tp, err := st.CreateTopic(ctx, store.Topic{Title: "审批契约测试话题"}, nil)
	if err != nil {
		t.Fatal(err)
	}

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
	srv.SetRelayManager(relayMgr)
	srv.SetFriendsManager(fm)
	srv.SetElevateManager(elevate.NewManagerWithLauncher(&testElevateLauncher{}))
	h := srv.Handler()

	registered := eng.RegisteredApprovalActionTypes()
	if len(registered) == 0 {
		t.Fatal("expected built-in approval action handlers to be registered")
	}

	// 1. Unregistered actionType must return 400 and never persist, even with forged kind/options/preview.
	for _, body := range []map[string]any{
		{"topicId": tp.ID, "fromAgentId": "mock-cat", "kind": "action", "actionType": "unregistered.action", "title": "unregistered explicit"},
		{"topicId": tp.ID, "fromAgentId": "mock-cat", "actionType": "unregistered.inferred", "title": "unregistered inferred"},
		{"topicId": tp.ID, "fromAgentId": "mock-cat", "kind": "decision", "actionType": "no.such.action", "title": "forged", "preview": []map[string]any{{"label": "伪造", "value": "forged"}}},
		{"topicId": tp.ID, "fromAgentId": "mock-cat", "actionType": "no.such.action", "title": "inferred", "options": []map[string]any{{"id": "opt-1", "label": "继续"}}, "preview": []map[string]any{{"label": "伪造", "value": "forged"}}},
	} {
		postJSON(t, h, "/api/v1/approvals", body, http.StatusBadRequest, nil)
	}
	if list, err := st.ListApprovals(ctx, store.ApprovalFilter{TopicID: tp.ID, Limit: 50}); err != nil || len(list) != 0 {
		t.Fatalf("unregistered actionType must not persist approvals: %+v (err=%v)", list, err)
	}

	legacyRoot := seedLegacyMigrationDir(t)
	workDir := t.TempDir()
	existingSched, err := st.CreateSchedule(ctx, store.Schedule{
		Name: "契约基准任务", CronExpr: "0 9 * * *", Timezone: "Asia/Shanghai", Prompt: "check",
		TopicMode: store.ScheduleTopicReuse, TopicID: tp.ID, Enabled: true,
	})
	if err != nil {
		t.Fatal(err)
	}
	contractGroupTopic, err := eng.EnsureGroupTopic(ctx, "rg_contract_1", "契约猫群")
	if err != nil {
		t.Fatal(err)
	}
	contractGroup, err := st.UpsertCatGroup(ctx, store.CatGroup{
		ID: "rg_contract_1", TopicID: contractGroupTopic.ID, HubURL: "http://127.0.0.1:9999", Name: "契约猫群",
		RoomKeyB64: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA", MyCatIDs: []string{"mock-cat"},
		WakePolicy: store.GroupWakeConfirm,
	})
	if err != nil {
		t.Fatal(err)
	}
	_ = st.UpsertCatGroupMember(ctx, store.CatGroupMember{
		GroupID: contractGroup.ID, DeviceID: relayMgr.Identity().DeviceID(), DisplayName: "政东",
		Cats: []store.CatGroupCat{{ID: "mock-cat", Name: "斑斑"}}, Online: true,
	})
	_ = st.UpsertCatGroupMember(ctx, store.CatGroupMember{
		GroupID: contractGroup.ID, DeviceID: "peer-contract-1", DisplayName: "Alice", Online: true,
	})
	contractGroupMsg, err := st.CreateMessage(ctx, store.Message{
		TopicID: contractGroupTopic.ID, SenderType: store.SenderEvent, SenderName: "Alice",
		Content: "@政东/斑斑 请看下这个契约", Status: store.StatusComplete,
		EventMeta: &store.EventMeta{
			SourceID: "group:" + contractGroup.ID, EventType: "group_message", TopicKey: "group_seq:1",
			Title: "kind=human|owner=Alice|cat=|color=|adapter=|replyTo=|dev=peer-contract-1",
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	contractFriendTopic, err := eng.EnsureFriendTopic(ctx, "peer-contract-1", "Alice", "")
	if err != nil {
		t.Fatal(err)
	}
	contractFriendMsg, err := st.CreateMessage(ctx, store.Message{
		TopicID: contractFriendTopic.ID, SenderType: store.SenderEvent, SenderName: "Alice",
		Content: "@政东/斑斑 好友直聊契约测试", Status: store.StatusComplete,
		EventMeta: &store.EventMeta{
			SourceID: "friend:peer-contract-1", EventType: engine.FriendDirectEventType, TopicKey: "via=relay",
			Title: "kind=human|owner=Alice|cat=|color=|adapter=|replyTo=|dev=peer-contract-1",
		},
	})
	if err != nil {
		t.Fatal(err)
	}

	type actionContractFixture struct {
		payload              map[string]any
		expectLockedMetadata bool
		wantPreviewContains  string
	}
	existingIngress, err := st.CreateIngressSource(ctx, store.IngressSourceSecret{
		IngressSource: store.IngressSource{
			ID: "contract-existing-hook", Name: "已有事件源", DefaultMode: store.EventModeRecord, Enabled: true,
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	targets, _ := seedStorageBatch(t, srv)
	fixtures := map[string]actionContractFixture{
		"storage.clean": {payload: map[string]any{"targets": targets, "snapshotScannedAt": srv.storage.Snapshot().ScannedAt}, expectLockedMetadata: true, wantPreviewContains: "project-a"},
		"agent.delete": {
			payload:              map[string]any{"agentIds": []string{"mock-cat"}, "reason": "契约测试删除成员"},
			expectLockedMetadata: true,
			wantPreviewContains:  "待删成员",
		},
		"friend.send": {
			payload:              map[string]any{"friendDeviceId": "peer-contract-1", "targetCat": "banban", "text": "契约测试消息"},
			expectLockedMetadata: true,
			wantPreviewContains:  "收件人",
		},
		"friend.wake": {
			payload:              map[string]any{"friendDeviceId": "peer-contract-1", "messageId": contractFriendMsg.ID, "wakeAgentIds": []string{"mock-cat"}, "senderName": "Alice"},
			expectLockedMetadata: true,
			wantPreviewContains:  "待唤醒本机猫",
		},
		"group.wake": {
			payload:              map[string]any{"groupId": contractGroup.ID, "messageId": contractGroupMsg.ID, "wakeAgentIds": []string{"mock-cat"}, "senderName": "Alice"},
			expectLockedMetadata: true,
			wantPreviewContains:  "目标群聊",
		},
		"group.send": {
			payload:              map[string]any{"groupId": contractGroup.ID, "text": "契约群发消息"},
			expectLockedMetadata: true,
			wantPreviewContains:  "目标群聊",
		},
		"evolution.apply": {
			payload:              map[string]any{"targetType": "profile", "targetId": "mock-cat", "field": "cautions", "baseVersion": 0, "afterText": "契约测试注意条款"},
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
				"name": "契约新建任务", "cronExpr": "15 8 * * *", "timezone": "Asia/Shanghai",
				"prompt": "每日巡检", "topicMode": "reuse", "topicId": tp.ID, "projectPaths": []string{workDir},
			},
			wantPreviewContains: "触发周期",
		},
		"schedule.update": {
			payload:             map[string]any{"scheduleId": existingSched.ID, "cronExpr": "30 10 * * *"},
			wantPreviewContains: "目标任务",
		},
		"schedule.delete": {
			payload:             map[string]any{"scheduleId": existingSched.ID},
			wantPreviewContains: "目标任务",
		},
		"ingress.create": {
			payload: map[string]any{
				"id": "contract-new-hook", "name": "契约事件源", "defaultMode": "wake",
				"relayEnabled": true, "wakePattern": "ERROR", "wakeFallbackMode": "notify",
			},
			expectLockedMetadata: true,
			wantPreviewContains:  "收件口 ID",
		},
		"ingress.update": {
			payload: map[string]any{
				"sourceId": existingIngress.ID, "relayEnabled": true, "wakePattern": "FAIL",
			},
			expectLockedMetadata: true,
			wantPreviewContains:  "目标事件源",
		},
		"ingress.delete": {
			payload:              map[string]any{"sourceId": existingIngress.ID},
			expectLockedMetadata: true,
			wantPreviewContains:  "目标事件源",
		},
		"social.publish_profile": {
			payload:              map[string]any{"displayName": "契约名片", "bio": "独立工具构建者", "nowText": "测试公开名片审批契约", "circles": []string{"rsi"}, "gateMode": "open"},
			expectLockedMetadata: true,
			wantPreviewContains:  "展示名",
		},
		"social.create_post": {
			payload:              map[string]any{"circleId": "rsi", "kind": "finding", "title": "契约动态标题", "body": "契约动态正文"},
			expectLockedMetadata: true,
			wantPreviewContains:  "目标圈子",
		},
		"social.create_comment": {
			payload:              map[string]any{"postId": "cp_contract_1", "body": "契约评论正文"},
			expectLockedMetadata: true,
			wantPreviewContains:  "评论正文",
		},
		"social.toggle_like": {
			payload:              map[string]any{"postId": "cp_contract_1"},
			expectLockedMetadata: true,
			wantPreviewContains:  "目标动态",
		},
		"social.knock": {
			payload:              map[string]any{"deviceId": "abcd1234abcd1234", "displayName": "契约同好", "intro": "想交流 RSI 反例"},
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
		"windows.elevate": {
			payload: map[string]any{
				"command":    "netsh",
				"args":       []string{"advfirewall", "show", "allprofiles"},
				"cwd":        workDir,
				"timeoutSec": 60,
				"reason":     "契约测试查看防火墙状态",
			},
			expectLockedMetadata: true,
			wantPreviewContains:  "执行命令",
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

	// 2. For every registered actionType, forged Preview/options/decision kind must be discarded.
	evolutionEvidence, err := st.CreateMessage(ctx, store.Message{
		TopicID: tp.ID, Channel: store.ChannelPublic, SenderType: store.SenderUser, SenderName: "用户",
		Content: "契约测试用的本地公开协作依据", Status: store.StatusComplete,
	})
	if err != nil {
		t.Fatal(err)
	}
	for _, actionType := range registered {
		fx, ok := fixtures[actionType]
		if !ok {
			continue
		}
		for _, mode := range []struct{ name, kind string }{
			{"forged_preview", "action"},
			{"forged_decision_bypass", "decision"},
		} {
			t.Run(actionType+"/"+mode.name, func(t *testing.T) {
				var created store.Approval
				if actionType == groupWakeAction || actionType == friendWakeAction {
					// External HTTP submission of group.wake/friend.wake must be blocked (403);
					// verify metadata lock directly via internal engine.CreateApproval.
					wakeTopicID := contractGroupTopic.ID
					wakeMsgID := contractGroupMsg.ID
					if actionType == friendWakeAction {
						wakeTopicID = contractFriendTopic.ID
						wakeMsgID = contractFriendMsg.ID
					}
					postJSON(t, h, "/api/v1/approvals", map[string]any{
						"topicId":     wakeTopicID,
						"fromAgentId": "mock-cat",
						"kind":        mode.kind,
						"actionType":  actionType,
						"payload":     fx.payload,
					}, http.StatusForbidden, nil)
					rawPayload, _ := json.Marshal(fx.payload)
					var cerr error
					created, cerr = eng.CreateApproval(ctx, engine.CreateApprovalInput{
						TopicID:         wakeTopicID,
						SourceMessageID: wakeMsgID,
						Kind:            store.ApprovalKind(mode.kind),
						ActionType:      actionType,
						ActionLabel:     "伪造标签-FORGED-LABEL",
						Title:           "伪造标题-FORGED-TITLE",
						Summary:         "伪造摘要-FORGED-SUMMARY",
						Options:         []store.ApprovalOption{{ID: "opt-fake", Label: "伪造选项-FORGED-OPTION"}},
						Preview:         []store.ApprovalPreviewRow{{Label: "伪造预览", Value: "FORGED-PREVIEW-VALUE"}},
						Payload:         rawPayload,
					})
					if cerr != nil {
						t.Fatalf("internal CreateApproval(%s) failed: %v", actionType, cerr)
					}
				} else {
					payload := fx.payload
					if actionType == engine.ActionEvolutionApply {
						cur, gErr := st.GetAgent(ctx, "mock-cat")
						if gErr != nil {
							t.Fatal(gErr)
						}
						payload = map[string]any{
							"targetType": "profile", "targetId": "mock-cat", "field": "cautions",
							"baseVersion": cur.Profile.Version, "afterText": "契约测试注意条款-" + mode.name,
							"evidence": []map[string]any{{"topicId": tp.ID, "messageId": evolutionEvidence.ID}},
						}
					}
					postJSON(t, h, "/api/v1/approvals", map[string]any{
						"topicId":     tp.ID,
						"fromAgentId": "mock-cat",
						"kind":        mode.kind,
						"actionType":  actionType,
						"actionLabel": "伪造标签-FORGED-LABEL",
						"title":       "伪造标题-FORGED-TITLE",
						"summary":     "伪造摘要-FORGED-SUMMARY",
						"options":     []map[string]any{{"id": "opt-fake", "label": "伪造选项-FORGED-OPTION"}},
						"preview":     []map[string]any{{"label": "伪造预览", "value": "FORGED-PREVIEW-VALUE"}},
						"payload":     payload,
					}, http.StatusCreated, &created)
				}
				if actionType == store.ActionFeedbackDraft {
					t.Cleanup(func() { _, _, _ = st.CancelApprovalCAS(ctx, created.ID, "contract test cleanup") })
				}
				persisted, err := st.GetApproval(ctx, created.ID)
				if err != nil {
					t.Fatal(err)
				}
				if persisted.Kind != store.ApprovalKindAction || len(persisted.Options) != 0 || len(persisted.Preview) == 0 {
					t.Fatalf("unexpected persisted approval for %s: %+v", actionType, persisted)
				}
				previewJSON, _ := json.Marshal(persisted.Preview)
				if strings.Contains(string(previewJSON), "FORGED-PREVIEW-VALUE") || strings.Contains(string(previewJSON), "伪造预览") {
					t.Fatalf("forged preview leaked for %s: %s", actionType, string(previewJSON))
				}
				if !strings.Contains(string(previewJSON), fx.wantPreviewContains) {
					t.Fatalf("expected preview containing %q for %s, got %s", fx.wantPreviewContains, actionType, string(previewJSON))
				}
				if fx.expectLockedMetadata && (strings.Contains(persisted.Title, "FORGED-TITLE") ||
					strings.Contains(persisted.Summary, "FORGED-SUMMARY") ||
					strings.Contains(persisted.ActionLabel, "FORGED-LABEL")) {
					t.Fatalf("OverrideMetadata failed for %s: title=%q summary=%q label=%q",
						actionType, persisted.Title, persisted.Summary, persisted.ActionLabel)
				}
			})
		}
	}
}

func TestApprovalStaleTargetsFailCleanlyOnResolve(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	srv, st, _, _ := newTestServer(t, store.Agent{
		ID: "mock-cat", Name: "mock-cat", DisplayName: "斑斑", Adapter: "mock", Model: "mock-v1", Available: true,
	})
	accMgr := newTestAccountsManager(filepath.Join(t.TempDir(), "accounts.json"))
	srv.SetAccountsManager(accMgr)
	tp, err := st.CreateTopic(ctx, store.Topic{Title: "审批失效目标测试话题"}, nil)
	if err != nil {
		t.Fatal(err)
	}
	h := srv.Handler()

	propose := func(t *testing.T, actionType string, payload map[string]any) store.Approval {
		t.Helper()
		var ap store.Approval
		postJSON(t, h, "/api/v1/approvals", map[string]any{
			"topicId": tp.ID, "fromAgentId": "mock-cat", "kind": "action", "actionType": actionType, "payload": payload,
		}, http.StatusCreated, &ap)
		return ap
	}
	approve := func(t *testing.T, approvalID string) store.Approval {
		t.Helper()
		var settled store.Approval
		postJSON(t, h, "/api/v1/approvals/"+approvalID+"/resolve", `{"decision":"approve"}`, http.StatusOK, &settled)
		return settled
	}
	assertScheduleCreateFailed := func(t *testing.T, apID, wantErr string, beforeCount int) {
		t.Helper()
		settled := approve(t, apID)
		if settled.ExecStatus != store.ApprovalExecFailed || !strings.Contains(settled.ExecError, wantErr) {
			t.Fatalf("expected execStatus=failed containing %q, got %+v", wantErr, settled)
		}
		if after, _ := st.ListSchedules(ctx); len(after) != beforeCount {
			t.Fatalf("failed approval created dirty schedule: before=%d after=%d", beforeCount, len(after))
		}
	}

	t.Run("schedule.create/deleted_agentId", func(t *testing.T) {
		ag, err := st.CreateAgent(ctx, store.Agent{
			ID: "ephemeral-agent", Name: "ephemeral-agent", DisplayName: "临时猫", Adapter: "mock", Model: "mock-v1", Available: true,
		})
		if err != nil {
			t.Fatal(err)
		}
		ap := propose(t, "schedule.create", map[string]any{
			"name": "目标成员被删", "cronExpr": "0 9 * * *", "timezone": "Asia/Shanghai", "prompt": "hi", "topicMode": "new", "agentIds": []string{ag.ID},
		})
		if err := st.DeleteAgent(ctx, ag.ID); err != nil {
			t.Fatal(err)
		}
		before, _ := st.ListSchedules(ctx)
		assertScheduleCreateFailed(t, ap.ID, "成员", len(before))
	})

	t.Run("schedule.create/deleted_topicId", func(t *testing.T) {
		targetTopic, err := st.CreateTopic(ctx, store.Topic{Title: "临时复用话题"}, nil)
		if err != nil {
			t.Fatal(err)
		}
		ap := propose(t, "schedule.create", map[string]any{
			"name": "目标话题被删", "cronExpr": "0 9 * * *", "timezone": "Asia/Shanghai", "prompt": "hi", "topicMode": "reuse", "topicId": targetTopic.ID,
		})
		if err := st.DeleteTopic(ctx, targetTopic.ID); err != nil {
			t.Fatal(err)
		}
		before, _ := st.ListSchedules(ctx)
		assertScheduleCreateFailed(t, ap.ID, "不存在", len(before))
	})

	t.Run("schedule.create/deleted_projectPaths", func(t *testing.T) {
		dir := filepath.Join(t.TempDir(), "vanish-create")
		if err := os.MkdirAll(dir, 0o755); err != nil {
			t.Fatal(err)
		}
		ap := propose(t, "schedule.create", map[string]any{
			"name": "目标目录被删", "cronExpr": "0 9 * * *", "timezone": "Asia/Shanghai", "prompt": "hi", "topicMode": "new", "projectPaths": []string{dir},
		})
		if err := os.RemoveAll(dir); err != nil {
			t.Fatal(err)
		}
		before, _ := st.ListSchedules(ctx)
		assertScheduleCreateFailed(t, ap.ID, "不存在", len(before))
	})

	t.Run("schedule.update/deleted_topicId_and_projectPaths", func(t *testing.T) {
		sched, err := st.CreateSchedule(ctx, store.Schedule{
			Name: "原任务", CronExpr: "0 9 * * *", Timezone: "Asia/Shanghai", Prompt: "orig", TopicMode: store.ScheduleTopicNew, Enabled: true,
		})
		if err != nil {
			t.Fatal(err)
		}

		targetTopic, err := st.CreateTopic(ctx, store.Topic{Title: "更新目标话题"}, nil)
		if err != nil {
			t.Fatal(err)
		}
		apTopic := propose(t, "schedule.update", map[string]any{"scheduleId": sched.ID, "topicMode": "reuse", "topicId": targetTopic.ID})
		if err := st.DeleteTopic(ctx, targetTopic.ID); err != nil {
			t.Fatal(err)
		}
		if settled := approve(t, apTopic.ID); settled.ExecStatus != store.ApprovalExecFailed || !strings.Contains(settled.ExecError, "不存在") {
			t.Fatalf("expected execStatus=failed when update target topic deleted, got %+v", settled)
		}
		if got, err := st.GetSchedule(ctx, sched.ID); err != nil || got.TopicMode != store.ScheduleTopicNew || got.TopicID != "" {
			t.Fatalf("failed schedule.update left dirty topic target: %+v (err=%v)", got, err)
		}

		dir := filepath.Join(t.TempDir(), "vanish-update")
		if err := os.MkdirAll(dir, 0o755); err != nil {
			t.Fatal(err)
		}
		apDir := propose(t, "schedule.update", map[string]any{"scheduleId": sched.ID, "projectPaths": []string{dir}})
		if err := os.RemoveAll(dir); err != nil {
			t.Fatal(err)
		}
		if settled := approve(t, apDir.ID); settled.ExecStatus != store.ApprovalExecFailed || !strings.Contains(settled.ExecError, "不存在") {
			t.Fatalf("expected execStatus=failed when update projectPath deleted, got %+v", settled)
		}
		if got, err := st.GetSchedule(ctx, sched.ID); err != nil || len(got.ProjectPaths) != 0 {
			t.Fatalf("failed schedule.update left dirty projectPaths: %+v (err=%v)", got, err)
		}
	})

	t.Run("schedule.delete/already_deleted", func(t *testing.T) {
		sched, err := st.CreateSchedule(ctx, store.Schedule{
			Name: "待删任务", CronExpr: "0 9 * * *", Timezone: "Asia/Shanghai", Prompt: "bye", TopicMode: store.ScheduleTopicNew, Enabled: true,
		})
		if err != nil {
			t.Fatal(err)
		}
		ap := propose(t, "schedule.delete", map[string]any{"scheduleId": sched.ID})
		if err := st.DeleteSchedule(ctx, sched.ID); err != nil {
			t.Fatal(err)
		}
		if settled := approve(t, ap.ID); settled.ExecStatus != store.ApprovalExecFailed {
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
		if settled := approve(t, ap.ID); settled.ExecStatus != store.ApprovalExecFailed || !strings.Contains(settled.ExecError, "旧目录已不存在") {
			t.Fatalf("expected execStatus=failed with missing sourceDir error, got %+v", settled)
		}
		afterProviders := accMgr.List(ctx).Providers
		if len(afterProviders) != beforeCount {
			t.Fatalf("failed migration approval imported dirty providers: before=%d after=%d", beforeCount, len(afterProviders))
		}
	})
}

func TestApprovalFieldLimitCompatibilityAndEnforcement(t *testing.T) {
	t.Parallel()
	st, _, ts, tp := setupApprovalServerTest(t)
	h := ts.Config.Handler
	ctx := context.Background()

	legacyRoot := seedLegacyMigrationDir(t)
	overTitle := strings.Repeat("标", store.MaxTitleRunes+1)
	overSummary := strings.Repeat("摘", store.MaxPromptRunes+1)
	overPreviewVal := strings.Repeat("预", store.MaxSummaryRunes+1)

	// 1. schedule.create discards oversized caller preview/options while retaining valid custom metadata.
	var schedCreated store.Approval
	postJSON(t, h, "/api/v1/approvals", map[string]any{
		"topicId": tp.ID, "fromAgentId": "mock-cat", "kind": "action", "actionType": "schedule.create",
		"title": "自定义定时标题", "summary": "自定义定时摘要",
		"preview": []map[string]any{{"label": overTitle, "value": overPreviewVal}},
		"options": []map[string]any{{"label": overTitle, "description": overPreviewVal}},
		"payload": map[string]any{"name": "超长伪造预览兼容测试", "cronExpr": "0 9 * * *", "timezone": "Asia/Shanghai", "prompt": "check", "topicMode": "new"},
	}, http.StatusCreated, &schedCreated)
	if schedCreated.Title != "自定义定时标题" || schedCreated.Summary != "自定义定时摘要" || len(schedCreated.Options) != 0 {
		t.Fatalf("unexpected schedule.create metadata: %+v", schedCreated)
	}
	if previewJSON, _ := json.Marshal(schedCreated.Preview); strings.Contains(string(previewJSON), "预") {
		t.Fatalf("schedule.create leaked caller preview: %s", string(previewJSON))
	}

	// 2. schedule.create rejects oversized custom title/summary with 400.
	schedPayload := map[string]any{"name": "越界测试", "cronExpr": "0 9 * * *", "timezone": "Asia/Shanghai", "prompt": "check", "topicMode": "new"}
	for _, body := range []map[string]any{
		{"topicId": tp.ID, "fromAgentId": "mock-cat", "kind": "action", "actionType": "schedule.create", "title": overTitle, "payload": schedPayload},
		{"topicId": tp.ID, "fromAgentId": "mock-cat", "kind": "action", "actionType": "schedule.create", "summary": overSummary, "payload": schedPayload},
	} {
		postJSON(t, h, "/api/v1/approvals", body, http.StatusBadRequest, nil)
	}

	// 3. migration.import_providers overrides all caller metadata so oversized caller fields still succeed.
	var migCreated store.Approval
	postJSON(t, h, "/api/v1/approvals", map[string]any{
		"topicId": tp.ID, "fromAgentId": "mock-cat", "kind": "decision", "actionType": "migration.import_providers",
		"title": overTitle, "summary": overSummary, "actionLabel": overTitle,
		"preview": []map[string]any{{"label": overTitle, "value": overPreviewVal}},
		"options": []map[string]any{{"label": overTitle, "description": overPreviewVal}},
		"payload": map[string]any{"sourceDir": legacyRoot},
	}, http.StatusCreated, &migCreated)
	if migCreated.Kind != store.ApprovalKindAction || migCreated.Title != "导入旧版 API 服务商" || migCreated.ActionLabel != "搬家导入服务商" {
		t.Fatalf("migration.import_providers metadata not replaced cleanly: %+v", migCreated)
	}

	// 4. Decision cards accept valid input (including up to MaxSummaryRunes decisionReason)
	// and reject oversized title/option/preview/reason without persisting.
	var decCreated store.Approval
	postJSON(t, h, "/api/v1/approvals", map[string]any{
		"topicId": tp.ID, "fromAgentId": "mock-cat", "kind": "decision", "actionType": "decision.choice",
		"title": "正常拍板标题", "options": []map[string]any{{"label": "方案 A"}, {"label": "方案 B"}},
	}, http.StatusCreated, &decCreated)
	exactReason := strings.Repeat("评", store.MaxSummaryRunes)
	postJSON(t, h, "/api/v1/approvals/"+decCreated.ID+"/resolve", map[string]any{
		"decision": "choose", "option": decCreated.Options[0].ID, "reason": exactReason + "超",
	}, http.StatusBadRequest, nil)
	var settledDec store.Approval
	postJSON(t, h, "/api/v1/approvals/"+decCreated.ID+"/resolve", map[string]any{
		"decision": "choose", "option": decCreated.Options[0].ID, "reason": " " + exactReason + " ",
	}, http.StatusOK, &settledDec)
	if settledDec.Status != store.ApprovalApproved || settledDec.DecisionReason != exactReason {
		t.Fatalf("expected %d-rune decisionReason preserved, got status=%s len=%d", store.MaxSummaryRunes, settledDec.Status, len([]rune(settledDec.DecisionReason)))
	}

	beforeCount, err := st.ListApprovals(ctx, store.ApprovalFilter{TopicID: tp.ID, Limit: 200})
	if err != nil {
		t.Fatal(err)
	}
	for _, body := range []map[string]any{
		{"topicId": tp.ID, "kind": "decision", "title": overTitle},
		{"topicId": tp.ID, "kind": "decision", "title": "ok", "options": []map[string]any{{"label": overTitle}}},
		{"topicId": tp.ID, "kind": "decision", "title": "ok", "preview": []map[string]any{{"label": "k", "value": overPreviewVal}}},
	} {
		postJSON(t, h, "/api/v1/approvals", body, http.StatusBadRequest, nil)
	}
	afterCount, err := st.ListApprovals(ctx, store.ApprovalFilter{TopicID: tp.ID, Limit: 200})
	if err != nil || len(afterCount) != len(beforeCount) {
		t.Fatalf("rejected decision cards must not persist: before=%d after=%d err=%v", len(beforeCount), len(afterCount), err)
	}
}

func TestApprovalAttentionPrivateSettlement(t *testing.T) {
	t.Parallel()
	st, _, ts, tp := setupApprovalServerTest(t)
	h := ts.Config.Handler
	row := map[string]any{"tone": "invalid", "label": "风险", "value": "无法撤回"}
	body := map[string]any{"topicId": tp.ID, "fromAgentId": "mock-cat", "kind": "decision", "title": "继续吗", "preview": []any{row}}
	postJSON(t, h, "/api/v1/approvals", body, http.StatusBadRequest, nil)
	row["tone"] = "risk"
	var a store.Approval
	postJSON(t, h, "/api/v1/approvals", body, http.StatusCreated, &a)
	if a.Options[0].Recommended || a.Preview[0].Tone != "risk" {
		t.Fatal(a)
	}
	var response map[string]any
	path := "/api/v1/approvals/" + a.ID + "/resolve"
	postJSON(t, h, path, map[string]any{"decision": "skip", "attention": map[string]any{"visibleMs": 2999, "activeTopics": 10, "workOpened": false}}, http.StatusOK, &response)
	if _, ok := response["attention"]; ok {
		t.Fatal(response)
	}
	postJSON(t, h, path, map[string]any{"decision": "skip", "attention": map[string]any{"visibleMs": 9000}}, http.StatusOK, nil)
	rows, err := st.SummarizeApprovalAttention(context.Background(), 14, 200)
	if err != nil || len(rows) != 1 || rows[0].Kind != "risk" || rows[0].Load != "0-3" || rows[0].Short != 1 || rows[0].Unopened != 0 {
		t.Fatal(rows, err)
	}
	delete(body, "preview")
	var ordinary store.Approval
	postJSON(t, h, "/api/v1/approvals", body, http.StatusCreated, &ordinary)
	postJSON(t, h, "/api/v1/approvals/"+ordinary.ID+"/resolve", map[string]any{"decision": "choose", "option": "opt-1"}, http.StatusOK, nil)
	rows, err = st.SummarizeApprovalAttention(context.Background(), 14, 1)
	if err != nil || len(rows) != 1 || rows[0].Unknown != 1 || rows[0].Short != 0 || rows[0].Hits != 1 {
		t.Fatal(rows, err)
	}
}
