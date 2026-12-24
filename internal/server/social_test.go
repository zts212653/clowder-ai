package server

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/companion"
	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/friends"
	"github.com/meow-club/clowder-ai-air/internal/relay"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func setupSocialTestEnv(t *testing.T) (*Server, *httptest.Server, *relay.Hub, string, func()) {
	t.Helper()
	hub := relay.NewHub("", nil, "test")
	if err := hub.EnableRooms(t.TempDir()); err != nil {
		t.Fatalf("enable rooms: %v", err)
	}
	if err := hub.EnableCommunity(t.TempDir()); err != nil {
		t.Fatalf("enable community: %v", err)
	}
	hubTS := httptest.NewServer(hub.Handler())

	dir := t.TempDir()
	dbPath := filepath.Join(dir, "clowder.db")
	st, err := store.Open(dbPath)
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	agent, err := st.CreateAgent(context.Background(), store.Agent{
		ID:          "mock-cat",
		Name:        "mock-cat",
		DisplayName: "斑斑",
		Adapter:     "mock",
		Model:       "mock-v1",
		Available:   true,
	})
	if err != nil {
		t.Fatalf("create test agent: %v", err)
	}
	reg := runtime.NewDefaultRegistry()
	eng := engine.New(st, reg)
	srv := New(st, eng, reg)
	compMgr := companion.NewManager(companion.DefaultDirForDB(dbPath), st, srv.engine, srv.runners)
	srv.SetCompanionManager(compMgr)
	if _, err := compMgr.EnsureReady(context.Background()); err != nil {
		t.Fatalf("ensure companion: %v", err)
	}
	relayMgr, err := relay.NewManager(filepath.Join(dir, "relay.json"), srv.Handler(), "test")
	if err != nil {
		t.Fatalf("relay mgr: %v", err)
	}
	hubURL := hubTS.URL
	if _, err := relayMgr.UpdateConfig(nil, &hubURL, nil, nil); err != nil {
		t.Fatalf("relay config: %v", err)
	}
	srv.SetRelayManager(relayMgr)
	socialMgr, err := friends.NewSocialManager(friends.DefaultSocialConfigPathForDB(dbPath), relayMgr)
	if err != nil {
		t.Fatalf("social mgr: %v", err)
	}
	srv.SetSocialManager(socialMgr)
	apiTS := httptest.NewServer(srv.Handler())

	cleanup := func() {
		apiTS.Close()
		srv.Close()
		_ = st.Close()
		hubTS.Close()
		hub.Close()
	}
	return srv, apiTS, hub, agent.ID, cleanup
}

func TestSocialProfileProposalApprovalAndPostFlow(t *testing.T) {
	srv, apiTS, _, agentID, cleanup := setupSocialTestEnv(t)
	defer cleanup()

	// 1. Main cat proposes desensitized profile -> creates pending approval card in companion topic.
	proposeBody, _ := json.Marshal(map[string]any{
		"fromAgentId": agentID,
		"profile": relay.CommunityProfileInput{
			DisplayName: "无限",
			Bio:         "AI 探索者",
			NowText:     "研究 RSI 与持续学习",
			LookingFor:  "找做无睡眠流式学习的同行",
			Tags:        []string{" RSI ", "rsi", "Go"},
			Circles:     []string{"rsi", "ui-design"},
			GateMode:    "cat_screen",
		},
	})
	resp, err := http.Post(apiTS.URL+"/api/v1/social/profile/propose", "application/json", bytes.NewReader(proposeBody))
	if err != nil {
		t.Fatalf("propose profile: %v", err)
	}
	rawResp, _ := io.ReadAll(resp.Body)
	_ = resp.Body.Close()
	var propOut struct {
		Status   string         `json:"status"`
		Approval store.Approval `json:"approval"`
	}
	_ = json.Unmarshal(rawResp, &propOut)
	if resp.StatusCode != http.StatusCreated || propOut.Status != "proposed" || propOut.Approval.ID == "" {
		t.Fatalf("unexpected propose response: status=%d body=%s", resp.StatusCode, string(rawResp))
	}

	var tags string
	for _, row := range propOut.Approval.Preview {
		if row.Label == "标签" {
			tags = row.Value
		}
	}
	if tags != "RSI、Go" {
		t.Fatalf("expected normalized public tags in approval preview, got %q", tags)
	}

	// Duplicate propose must deduplicate while pending.
	dupResp, err := http.Post(apiTS.URL+"/api/v1/social/profile/propose", "application/json", bytes.NewReader(proposeBody))
	if err != nil {
		t.Fatalf("dup propose: %v", err)
	}
	var dupOut struct {
		Status string `json:"status"`
	}
	_ = json.NewDecoder(dupResp.Body).Decode(&dupOut)
	_ = dupResp.Body.Close()
	if dupOut.Status != "already_pending" {
		t.Fatalf("expected already_pending, got %+v", dupOut)
	}

	// 2. Human approves the profile approval card -> publishes live to relay!
	resolveBody, _ := json.Marshal(map[string]any{"decision": "approve", "decidedBy": "human"})
	resResp, err := http.Post(apiTS.URL+"/api/v1/approvals/"+propOut.Approval.ID+"/resolve", "application/json", bytes.NewReader(resolveBody))
	if err != nil {
		t.Fatalf("resolve approval: %v", err)
	}
	_ = resResp.Body.Close()
	if resResp.StatusCode != http.StatusOK {
		t.Fatalf("resolve status=%d", resResp.StatusCode)
	}
	if !srv.remoteState.social.Config().Published {
		t.Fatalf("expected social config published=true after approval")
	}

	live := srv.remoteState.social.State(context.Background(), true).RemoteProfile
	if live == nil || strings.Join(live.Tags, "、") != tags {
		t.Fatalf("published tags differ from preview %q: %+v", tags, live)
	}

	// 3. Agent-originated post requires approval card; human post publishes immediately.
	agentPostBody, _ := json.Marshal(map[string]any{
		"circleId":    "rsi",
		"kind":        "finding",
		"title":       "异构模型背靠背审校有效",
		"body":        "压低错误附和率",
		"fromAgentId": agentID,
	})
	apResp, err := http.Post(apiTS.URL+"/api/v1/social/posts", "application/json", bytes.NewReader(agentPostBody))
	if err != nil {
		t.Fatalf("agent post: %v", err)
	}
	_ = apResp.Body.Close()
	if apResp.StatusCode != http.StatusAccepted {
		t.Fatalf("agent post status=%d, want 202", apResp.StatusCode)
	}

	humanPostBody, _ := json.Marshal(map[string]any{
		"circleId": "rsi",
		"kind":     "finding",
		"title":    "人类直发动态",
		"body":     "测试直接发布",
	})
	hpResp, err := http.Post(apiTS.URL+"/api/v1/social/posts", "application/json", bytes.NewReader(humanPostBody))
	if err != nil {
		t.Fatalf("human post: %v", err)
	}
	_ = hpResp.Body.Close()
	if hpResp.StatusCode != http.StatusCreated {
		t.Fatalf("human post status=%d, want 201", hpResp.StatusCode)
	}

	// 4. Knock with policy=off rejects agent; policy=ask returns 202 approval card.
	if _, err := srv.remoteState.social.UpdateConfig(friends.SocialConfigPatch{
		Policy: &friends.SocialSemiAutoPolicy{
			Scout:          friends.SocialPolicyAuto,
			ProfileRefresh: friends.SocialPolicyAsk,
			CardLike:       friends.SocialPolicyAuto,
			CatKnock:       friends.SocialPolicyOff,
		},
	}); err != nil {
		t.Fatalf("update policy: %v", err)
	}
	knockBody, _ := json.Marshal(map[string]any{
		"deviceId":    "abcd1234abcd1234",
		"intro":       "想交流 RSI",
		"fromAgentId": agentID,
	})
	kResp, err := http.Post(apiTS.URL+"/api/v1/social/knock", "application/json", bytes.NewReader(knockBody))
	if err != nil {
		t.Fatalf("knock off: %v", err)
	}
	_ = kResp.Body.Close()
	if kResp.StatusCode != http.StatusForbidden {
		t.Fatalf("knock policy=off status=%d, want 403", kResp.StatusCode)
	}
}

func TestSocialProfileRejectAppliesCooldown(t *testing.T) {
	srv, apiTS, _, _, cleanup := setupSocialTestEnv(t)
	defer cleanup()

	proposeBody, _ := json.Marshal(map[string]any{
		"profile": relay.CommunityProfileInput{
			DisplayName: "测试",
			Bio:         "简介",
			NowText:     "近况",
			Circles:     []string{"rsi"},
		},
	})
	resp, err := http.Post(apiTS.URL+"/api/v1/social/profile/propose", "application/json", bytes.NewReader(proposeBody))
	if err != nil {
		t.Fatalf("propose: %v", err)
	}
	var propOut struct {
		Approval store.Approval `json:"approval"`
	}
	_ = json.NewDecoder(resp.Body).Decode(&propOut)
	_ = resp.Body.Close()

	rejectBody, _ := json.Marshal(map[string]any{"decision": "reject", "decidedBy": "human"})
	rResp, err := http.Post(apiTS.URL+"/api/v1/approvals/"+propOut.Approval.ID+"/resolve", "application/json", bytes.NewReader(rejectBody))
	if err != nil {
		t.Fatalf("reject: %v", err)
	}
	_ = rResp.Body.Close()
	mgr := srv.remoteState.social
	now := time.Now().UTC()
	if rResp.StatusCode != http.StatusOK || mgr.ShouldPromptProfile(now.Add(13*24*time.Hour)) || !mgr.ShouldPromptProfile(now.Add(15*24*time.Hour)) {
		t.Fatal("expected 14-day cooldown after rejection")
	}
	if members, err := mgr.ListMembers(context.Background(), "", "", 10); err != nil || len(members) != 0 {
		t.Fatalf("unexpected public members after rejection: %+v, err=%v", members, err)
	}
}
