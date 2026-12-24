package server

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"testing"

	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func TestAgentDeleteApprovalLifecycle(t *testing.T) {
	t.Parallel()
	st, _, ts, tp := setupApprovalServerTest(t)
	ctx := context.Background()

	target, err := st.CreateAgent(ctx, store.Agent{
		ID:          "victim-cat",
		Name:        "victim-cat",
		DisplayName: "临时猫",
		Adapter:     "mock",
		Model:       "mock-v2",
		Available:   true,
	})
	if err != nil {
		t.Fatal(err)
	}

	// 1. Missing agent ID is rejected at proposal validation time.
	badBody, _ := json.Marshal(map[string]any{
		"topicId":     tp.ID,
		"fromAgentId": "mock-cat",
		"kind":        "action",
		"actionType":  "agent.delete",
		"payload":     map[string]any{"agentIds": []string{"does-not-exist"}},
	})
	badResp, err := http.Post(ts.URL+"/api/v1/approvals", "application/json", bytes.NewReader(badBody))
	if err != nil {
		t.Fatal(err)
	}
	badResp.Body.Close()
	if badResp.StatusCode != http.StatusBadRequest {
		t.Fatalf("expected 400 for missing agentId, got %d", badResp.StatusCode)
	}

	// 2. Valid proposal creates pending approval without deleting the agent.
	reqBody, _ := json.Marshal(map[string]any{
		"topicId":     tp.ID,
		"fromAgentId": "mock-cat",
		"kind":        "action",
		"actionType":  "agent.delete",
		"title":       "forged title",
		"payload": map[string]any{
			"agentIds": []string{target.ID, target.ID},
			"reason":   "测试完成，移除临时成员",
		},
	})
	resp, err := http.Post(ts.URL+"/api/v1/approvals", "application/json", bytes.NewReader(reqBody))
	if err != nil {
		t.Fatal(err)
	}
	var created store.Approval
	if err := json.NewDecoder(resp.Body).Decode(&created); err != nil {
		resp.Body.Close()
		t.Fatal(err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("expected 201, got %d", resp.StatusCode)
	}
	if created.Title != "删除成员「临时猫」" {
		t.Fatalf("expected backend-overridden title, got %q", created.Title)
	}
	if _, err := st.GetAgent(ctx, target.ID); err != nil {
		t.Fatalf("agent must remain intact while pending approval: %v", err)
	}

	// 3. Approving executes cascade deletion.
	resBody, _ := json.Marshal(map[string]any{"decision": "approve"})
	resResp, err := http.Post(ts.URL+"/api/v1/approvals/"+created.ID+"/resolve", "application/json", bytes.NewReader(resBody))
	if err != nil {
		t.Fatal(err)
	}
	var settled store.Approval
	if err := json.NewDecoder(resResp.Body).Decode(&settled); err != nil {
		resResp.Body.Close()
		t.Fatal(err)
	}
	resResp.Body.Close()
	if resResp.StatusCode != http.StatusOK || settled.Status != store.ApprovalApproved || settled.ExecStatus != "succeeded" {
		t.Fatalf("expected approved succeeded, got status=%d approval=%+v", resResp.StatusCode, settled)
	}
	if _, err := st.GetAgent(ctx, target.ID); err == nil {
		t.Fatalf("expected target agent %q to be deleted after approval", target.ID)
	}

	// 4. Rejecting a delete proposal keeps the member intact.
	keeper, err := st.CreateAgent(ctx, store.Agent{
		ID:          "keeper-cat",
		Name:        "keeper-cat",
		DisplayName: "留任猫",
		Adapter:     "mock",
		Available:   true,
	})
	if err != nil {
		t.Fatal(err)
	}
	rejReqBody, _ := json.Marshal(map[string]any{
		"topicId":     tp.ID,
		"fromAgentId": "mock-cat",
		"kind":        "action",
		"actionType":  "agent.delete",
		"payload":     map[string]any{"agentIds": []string{keeper.ID}},
	})
	rejCreateResp, err := http.Post(ts.URL+"/api/v1/approvals", "application/json", bytes.NewReader(rejReqBody))
	if err != nil {
		t.Fatal(err)
	}
	var rejCreated store.Approval
	_ = json.NewDecoder(rejCreateResp.Body).Decode(&rejCreated)
	rejCreateResp.Body.Close()

	rejBody, _ := json.Marshal(map[string]any{"decision": "reject", "reason": "还要留着用"})
	rejResp, err := http.Post(ts.URL+"/api/v1/approvals/"+rejCreated.ID+"/resolve", "application/json", bytes.NewReader(rejBody))
	if err != nil {
		t.Fatal(err)
	}
	rejResp.Body.Close()
	if rejResp.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 on reject, got %d", rejResp.StatusCode)
	}
	if _, err := st.GetAgent(ctx, keeper.ID); err != nil {
		t.Fatalf("rejected delete must keep agent intact: %v", err)
	}
}

func TestCreateAgentDefaultsAdapterColorAndDisplayNameOnly(t *testing.T) {
	t.Parallel()
	_, _, ts, _ := setupApprovalServerTest(t)

	claudeSpec, ok := runtime.FindSpec("claude")
	if !ok || claudeSpec.Color == "" {
		t.Fatalf("expected builtin claude spec with color")
	}

	// Create with displayName only (no name) and empty color -> derives name + adapter color.
	body, _ := json.Marshal(map[string]any{
		"displayName": "审审",
		"adapter":     "claude",
		"available":   true,
		"customName":  true,
		"profile": map[string]any{
			"summary":     "专审 PR",
			"personality": "直爽严谨",
			"autoUpdate":  true,
		},
	})
	resp, err := http.Post(ts.URL+"/api/v1/agents", "application/json", bytes.NewReader(body))
	if err != nil {
		t.Fatal(err)
	}
	var created store.Agent
	if err := json.NewDecoder(resp.Body).Decode(&created); err != nil {
		resp.Body.Close()
		t.Fatal(err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("expected 201, got %d", resp.StatusCode)
	}
	if created.DisplayName != "审审" || created.Name == "" {
		t.Fatalf("unexpected name/displayName: %+v", created)
	}
	if created.Color != claudeSpec.Color {
		t.Fatalf("expected adapter default color %q, got %q", claudeSpec.Color, created.Color)
	}
	if created.Profile.Summary != "专审 PR" || created.Profile.Personality != "直爽严谨" || !created.Profile.AutoUpdate {
		t.Fatalf("unexpected profile persisted: %+v", created.Profile)
	}
}
