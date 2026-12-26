package main

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http/httptest"
	"path/filepath"
	"testing"

	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/server"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func TestEvolutionApplyCLIResolveLegacyPendingRejected(t *testing.T) {
	t.Parallel()
	dbPath := filepath.Join(t.TempDir(), "cli-evolution.db")
	st, err := store.Open(dbPath)
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	defer st.Close()
	ctx := context.Background()
	if _, err := st.CreateAgent(ctx, store.Agent{
		ID: "mock-cli", Name: "mock-cli", DisplayName: "斑斑", Adapter: "mock", Model: "mock-v1", Available: true,
	}); err != nil {
		t.Fatalf("CreateAgent: %v", err)
	}
	old := "旧注意"
	ag, err := st.UpdateAgentProfile(ctx, "mock-cli", store.AgentProfilePatch{Cautions: &old})
	if err != nil {
		t.Fatalf("seed profile: %v", err)
	}
	tp, err := st.CreateTopic(ctx, store.Topic{Title: "CLI 进化提案守卫"}, nil)
	if err != nil {
		t.Fatalf("CreateTopic: %v", err)
	}
	reg := runtime.NewDefaultRegistry()
	eng := engine.New(st, reg)
	srv := server.New(st, eng, reg)
	defer srv.Close()
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	payload, _ := json.Marshal(map[string]any{
		"targetType": "profile", "targetId": "mock-cli", "field": "cautions",
		"baseVersion": ag.Profile.Version, "baseText": old, "afterText": "新注意",
	})
	approval, err := st.CreateApproval(ctx, store.Approval{
		TopicID: tp.ID, Kind: store.ApprovalKindAction, ActionType: engine.ActionEvolutionApply,
		Title: "更新成员画像：斑斑 · 注意", PayloadJSON: string(payload),
		Status: store.ApprovalPending, ExecStatus: store.ApprovalExecNone, WakePolicy: store.ApprovalWakeOnReject,
	})
	if err != nil {
		t.Fatalf("seed legacy pending approval: %v", err)
	}

	var out bytes.Buffer
	err = runApproveCLI([]string{"resolve", approval.ID, "--api", ts.URL, "--approve"}, dbPath, &out)
	if err == nil {
		t.Fatal("CLI must not self-adopt evolution proposals")
	}
	stored, err := st.GetApproval(ctx, approval.ID)
	if err != nil || stored.Status != store.ApprovalPending {
		t.Fatalf("CLI resolve should leave approval pending: %+v err=%v", stored, err)
	}
	after, _ := st.GetAgent(ctx, "mock-cli")
	if after.Profile.Cautions != "旧注意" {
		t.Fatalf("CLI resolve mutated profile: %+v", after.Profile)
	}
}
