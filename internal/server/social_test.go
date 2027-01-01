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
	st, err := store.OpenTest(dbPath)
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
	t.Parallel()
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

	// A second device with the same display name must remain discoverable.
	dir := t.TempDir()
	peer, err := relay.NewManager(filepath.Join(dir, "relay.json"), srv.Handler(), "test")
	if err != nil {
		t.Fatal(err)
	}
	defer peer.Close()
	url := srv.remoteState.social.State(t.Context(), false).RelayURL
	if _, err := peer.UpdateConfig(nil, &url, nil, nil); err != nil {
		t.Fatal(err)
	}
	other, err := friends.NewSocialManager(filepath.Join(dir, "social.json"), peer)
	if err != nil {
		t.Fatal(err)
	}
	profile, _, err := other.PublishProfile(t.Context(), relay.CommunityProfileInput{
		DisplayName: live.DisplayName, Bio: "Go", NowText: "RSI", Circles: []string{"rsi"}, GateMode: "open",
	})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := other.CreatePost(t.Context(), relay.CommunityPostInput{
		CircleID: "rsi", Kind: "finding", Title: "RSI", Body: "Go",
	}); err != nil {
		t.Fatal(err)
	}
	for endpoint, key := range map[string]string{"members": "members", "feed": "posts"} {
		for suffix, want := range map[string]int{
			"": 2, "&excludeSelf=false": 2, "&excludeSelf=true": 1,
			"&excludeSelf=+1+": 1, "&excludeSelf=+TrUe+": 1,
		} {
			resp, err := http.Get(apiTS.URL + "/api/v1/social/" + endpoint + "?circle=rsi" + suffix)
			if err != nil {
				t.Fatal(err)
			}
			var data map[string][]struct {
				DeviceID string `json:"deviceId"`
			}
			err = json.NewDecoder(resp.Body).Decode(&data)
			resp.Body.Close()
			if err != nil || resp.StatusCode != http.StatusOK || len(data[key]) != want {
				t.Fatalf("%s%s: status=%d count=%d want=%d err=%v", endpoint, suffix, resp.StatusCode, len(data[key]), want, err)
			}
			if want == 1 && data[key][0].DeviceID != profile.DeviceID {
				t.Fatalf("%s dropped same-name peer", endpoint)
			}
		}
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
	t.Parallel()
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

func TestSocialAgentLikeAndCommentPolicies(t *testing.T) {
	t.Parallel()
	srv, apiTS, _, agentID, cleanup := setupSocialTestEnv(t)
	defer cleanup()

	// Create a human post first.
	postBody, _ := json.Marshal(map[string]any{
		"circleId": "rsi",
		"kind":     "finding",
		"title":    "策略契约测试动态",
		"body":     "测试同感与评论审批边界",
	})
	pResp, err := http.Post(apiTS.URL+"/api/v1/social/posts", "application/json", bytes.NewReader(postBody))
	if err != nil {
		t.Fatalf("create post: %v", err)
	}
	var pOut struct {
		Post relay.CommunityPost `json:"post"`
	}
	_ = json.NewDecoder(pResp.Body).Decode(&pOut)
	_ = pResp.Body.Close()
	if pResp.StatusCode != http.StatusCreated || pOut.Post.ID == "" {
		t.Fatalf("unexpected post response: status=%d out=%+v", pResp.StatusCode, pOut)
	}

	// 1. Agent comment ALWAYS returns 202 approval card, then approving creates the public comment.
	agentCmtBody, _ := json.Marshal(map[string]any{
		"body":        "这条反例很有价值",
		"fromAgentId": agentID,
	})
	cResp, err := http.Post(apiTS.URL+"/api/v1/social/posts/"+pOut.Post.ID+"/comments", "application/json", bytes.NewReader(agentCmtBody))
	if err != nil {
		t.Fatalf("agent comment: %v", err)
	}
	var cOut struct {
		Status   string         `json:"status"`
		Approval store.Approval `json:"approval"`
	}
	_ = json.NewDecoder(cResp.Body).Decode(&cOut)
	_ = cResp.Body.Close()
	if cResp.StatusCode != http.StatusAccepted || cOut.Approval.ActionType != socialCreateCommentAction {
		t.Fatalf("expected 202 social.create_comment, got status=%d out=%+v", cResp.StatusCode, cOut)
	}
	approveBody, _ := json.Marshal(map[string]any{"decision": "approve", "decidedBy": "human"})
	rResp, err := http.Post(apiTS.URL+"/api/v1/approvals/"+cOut.Approval.ID+"/resolve", "application/json", bytes.NewReader(approveBody))
	if err != nil {
		t.Fatalf("approve comment: %v", err)
	}
	_ = rResp.Body.Close()
	if rResp.StatusCode != http.StatusOK {
		t.Fatalf("approve comment status=%d", rResp.StatusCode)
	}
	comments, err := srv.remoteState.social.ListComments(context.Background(), pOut.Post.ID)
	if err != nil || len(comments) != 1 || comments[0].Body != "这条反例很有价值" {
		t.Fatalf("expected 1 approved comment, got %+v err=%v", comments, err)
	}

	// 2. Agent like under policy=ask returns 202 approval card, approving toggles like; policy=off returns 403.
	if _, err := srv.remoteState.social.UpdateConfig(friends.SocialConfigPatch{
		Policy: &friends.SocialSemiAutoPolicy{
			Scout:          friends.SocialPolicyAuto,
			ProfileRefresh: friends.SocialPolicyAuto, // must clamp to ask!
			CardLike:       friends.SocialPolicyAsk,
			CatKnock:       friends.SocialPolicyAsk,
		},
	}); err != nil {
		t.Fatalf("update policy: %v", err)
	}
	if got := srv.remoteState.social.Config().Policy.ProfileRefresh; got != friends.SocialPolicyAsk {
		t.Fatalf("profileRefresh must clamp auto->ask, got %q", got)
	}
	likePayload, _ := json.Marshal(map[string]any{"fromAgentId": agentID})
	lResp, err := http.Post(apiTS.URL+"/api/v1/social/posts/"+pOut.Post.ID+"/like", "application/json", bytes.NewReader(likePayload))
	if err != nil {
		t.Fatalf("agent like ask: %v", err)
	}
	var lOut struct {
		Status   string         `json:"status"`
		Approval store.Approval `json:"approval"`
	}
	_ = json.NewDecoder(lResp.Body).Decode(&lOut)
	_ = lResp.Body.Close()
	if lResp.StatusCode != http.StatusAccepted || lOut.Approval.ActionType != socialToggleLikeAction {
		t.Fatalf("expected 202 social.toggle_like, got status=%d out=%+v", lResp.StatusCode, lOut)
	}
	lrResp, err := http.Post(apiTS.URL+"/api/v1/approvals/"+lOut.Approval.ID+"/resolve", "application/json", bytes.NewReader(approveBody))
	if err != nil {
		t.Fatalf("approve like: %v", err)
	}
	_ = lrResp.Body.Close()
	if lrResp.StatusCode != http.StatusOK {
		t.Fatalf("approve like status=%d", lrResp.StatusCode)
	}
	feed, err := srv.remoteState.social.ListFeed(context.Background(), "rsi", "", 10)
	if err != nil || len(feed) != 1 || feed[0].LikesCount != 1 {
		t.Fatalf("expected likesCount=1 after like approval, got %+v err=%v", feed, err)
	}

	if _, err := srv.remoteState.social.UpdateConfig(friends.SocialConfigPatch{
		Policy: &friends.SocialSemiAutoPolicy{
			Scout:          friends.SocialPolicyAuto,
			ProfileRefresh: friends.SocialPolicyAsk,
			CardLike:       friends.SocialPolicyOff,
			CatKnock:       friends.SocialPolicyAsk,
		},
	}); err != nil {
		t.Fatalf("update policy off: %v", err)
	}
	lOffResp, err := http.Post(apiTS.URL+"/api/v1/social/posts/"+pOut.Post.ID+"/like", "application/json", bytes.NewReader(likePayload))
	if err != nil {
		t.Fatalf("agent like off: %v", err)
	}
	_ = lOffResp.Body.Close()
	if lOffResp.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 when cardLike=off, got %d", lOffResp.StatusCode)
	}
}

func TestSocialProfileCarriesAndSyncsLocalUserAvatar(t *testing.T) {
	t.Parallel()
	srv, apiTS, _, _, cleanup := setupSocialTestEnv(t)
	defer cleanup()

	// 1. Set local user avatar before publishing: unpublished profile must stay unpublished.
	putAvatar := func(av string) {
		t.Helper()
		b, _ := json.Marshal(map[string]string{"name": "无限", "avatar": av})
		req, _ := http.NewRequest(http.MethodPut, apiTS.URL+"/api/v1/user-profile", bytes.NewReader(b))
		req.Header.Set("Content-Type", "application/json")
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatalf("put user-profile: %v", err)
		}
		_ = resp.Body.Close()
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("put user-profile status=%d", resp.StatusCode)
		}
	}

	putAvatar("emoji:🐾")
	if srv.remoteState.social.Config().Published {
		t.Fatalf("updating local avatar must never auto-publish an unpublished plaza card")
	}

	// 2. Publishing without explicit avatar auto-fills local user avatar on relay.
	pubBody, _ := json.Marshal(relay.CommunityProfileInput{
		DisplayName: "无限",
		Bio:         "AI 探索者",
		Circles:     []string{"rsi"},
		GateMode:    "open",
	})
	pubReq, _ := http.NewRequest(http.MethodPut, apiTS.URL+"/api/v1/social/profile", bytes.NewReader(pubBody))
	pubReq.Header.Set("Content-Type", "application/json")
	pubResp, err := http.DefaultClient.Do(pubReq)
	if err != nil {
		t.Fatalf("publish profile: %v", err)
	}
	var pubOut struct {
		Profile relay.CommunityProfile `json:"profile"`
	}
	_ = json.NewDecoder(pubResp.Body).Decode(&pubOut)
	_ = pubResp.Body.Close()
	if pubResp.StatusCode != http.StatusOK || pubOut.Profile.Avatar != "emoji:🐾" {
		t.Fatalf("expected published profile to auto-fill local avatar, status=%d prof=%+v", pubResp.StatusCode, pubOut.Profile)
	}

	// 3. Updating local avatar after publish asynchronously syncs to relay.
	putAvatar("mono:sage")
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		live := srv.remoteState.social.State(context.Background(), true).RemoteProfile
		if live != nil && live.Avatar == "mono:sage" {
			return
		}
		time.Sleep(30 * time.Millisecond)
	}
	live := srv.remoteState.social.State(context.Background(), true).RemoteProfile
	t.Fatalf("expected published plaza profile avatar to sync to mono:sage, got %+v", live)
}

func TestSocialFeedHTMLInterceptionReturnsReadable502(t *testing.T) {
	t.Parallel()
	srv, apiTS, _, _, cleanup := setupSocialTestEnv(t)
	defer cleanup()

	htmlRelay := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		_, _ = w.Write([]byte("<!DOCTYPE html><html><body>proxy risk page</body></html>"))
	}))
	defer htmlRelay.Close()
	htmlURL := htmlRelay.URL
	if _, err := srv.remoteState.relay.UpdateConfig(nil, &htmlURL, nil, nil); err != nil {
		t.Fatalf("switch relay to html mock: %v", err)
	}
	resp, err := http.Get(apiTS.URL + "/api/v1/social/feed")
	if err != nil {
		t.Fatalf("get social feed: %v", err)
	}
	defer resp.Body.Close()
	var errBody struct {
		Error string `json:"error"`
	}
	_ = json.NewDecoder(resp.Body).Decode(&errBody)
	if resp.StatusCode != http.StatusBadGateway || !strings.Contains(errBody.Error, "HTML 页面") || strings.Contains(errBody.Error, "invalid character") {
		t.Fatalf("expected 502 with readable HTML interception error, got status=%d body=%+v", resp.StatusCode, errBody)
	}
}

func TestSocialKnockValidationMessages(t *testing.T) {
	t.Parallel()
	srv, _, _, agentID, cleanup := setupSocialTestEnv(t)
	defer cleanup()

	cases := []struct {
		name       string
		fromAgent  string
		intro      string
		wantStatus int
		wantErr    string
	}{
		{"empty approval", agentID, "   ", http.StatusBadRequest, "敲门来意不能为空"},
		{"too long approval", agentID, strings.Repeat("猫", 121), http.StatusBadRequest, "敲门来意不超过 120 字"},
		{"exact limit approval", agentID, strings.Repeat("猫", 120), http.StatusAccepted, ""},
		{"empty direct", "", "", http.StatusBadRequest, "敲门来意不能为空"},
		{"too long direct", "", strings.Repeat("猫", 121), http.StatusBadRequest, "敲门来意不超过 120 字"},
	}
	for _, tc := range cases {
		var out struct {
			Error string `json:"error"`
		}
		postJSON(t, srv.Handler(), "/api/v1/social/knock", map[string]any{
			"deviceId": "abcd1234abcd1234", "intro": tc.intro, "fromAgentId": tc.fromAgent,
		}, tc.wantStatus, &out)
		if out.Error != tc.wantErr {
			t.Fatalf("%s: error=%q, want %q", tc.name, out.Error, tc.wantErr)
		}
	}
}
