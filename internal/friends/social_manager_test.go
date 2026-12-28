package friends

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"sync/atomic"
	"testing"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/relay"
)

func TestManagerEndToEndAndBlocking(t *testing.T) {
	t.Parallel()
	hub := relay.NewHub("", nil, "test")
	if err := hub.EnableRooms(t.TempDir()); err != nil {
		t.Fatalf("enable rooms: %v", err)
	}
	if err := hub.EnableCommunity(t.TempDir()); err != nil {
		t.Fatalf("enable community: %v", err)
	}
	defer hub.Close()
	ts := httptest.NewServer(hub.Handler())
	defer ts.Close()

	dirA := t.TempDir()
	relayA, err := relay.NewManager(filepath.Join(dirA, "relay.json"), nil, "test")
	if err != nil {
		t.Fatalf("relayA: %v", err)
	}
	hubURL := ts.URL
	if _, err := relayA.UpdateConfig(nil, &hubURL, nil, nil); err != nil {
		t.Fatalf("config relayA: %v", err)
	}
	mgrA, err := NewSocialManager(filepath.Join(dirA, "social.json"), relayA)
	if err != nil {
		t.Fatalf("mgrA: %v", err)
	}

	dirB := t.TempDir()
	relayB, err := relay.NewManager(filepath.Join(dirB, "relay.json"), nil, "test")
	if err != nil {
		t.Fatalf("relayB: %v", err)
	}
	if _, err := relayB.UpdateConfig(nil, &hubURL, nil, nil); err != nil {
		t.Fatalf("config relayB: %v", err)
	}
	mgrB, err := NewSocialManager(filepath.Join(dirB, "social.json"), relayB)
	if err != nil {
		t.Fatalf("mgrB: %v", err)
	}

	ctx := context.Background()
	if !mgrA.ShouldPromptProfile(time.Now()) {
		t.Fatalf("expected unpublished manager to allow initial profile prompt")
	}

	// Publish Alice profile and post.
	profA, localWarn, err := mgrA.PublishProfile(ctx, relay.CommunityProfileInput{
		DisplayName: "无限",
		Bio:         "极简原生机制构建者",
		NowText:     "在做猫猫社交一期",
		LookingFor:  "找做 RSI 的同行",
		Tags:        []string{"RSI", "Go"},
		Circles:     []string{"rsi", "ui-design"},
		GateMode:    "open",
	})
	if err != nil {
		t.Fatalf("publish profile: %v", err)
	}
	if localWarn != "" {
		t.Fatalf("unexpected localWarn: %q", localWarn)
	}
	if profA.DeviceID == "" || !mgrA.Config().Published {
		t.Fatalf("expected local published state updated")
	}
	if mgrA.ShouldPromptProfile(time.Now()) {
		t.Fatalf("published profile should not prompt again")
	}

	post, err := mgrA.CreatePost(ctx, relay.CommunityPostInput{
		CircleID: "rsi",
		Kind:     "finding",
		Title:    "自然遗忘触发重查",
		Body:     "实测对非平稳分布非常有效",
	})
	if err != nil {
		t.Fatalf("create post: %v", err)
	}

	if err := mgrA.MarkProfileProposed(relay.CommunityProfileInput{DisplayName: "new draft"}, time.Now()); err != nil {
		t.Fatal(err)
	}
	if got := mgrA.State(ctx, false).Config.Draft.DisplayName; got != profA.DisplayName {
		t.Fatalf("unapproved draft replaced last published name: %q", got)
	}

	// Bob sees Alice's post and member card.
	feed, err := mgrB.ListFeed(ctx, "rsi", "", 20)
	if err != nil || len(feed) != 1 || feed[0].ID != post.ID {
		t.Fatalf("bob feed=%+v err=%v", feed, err)
	}
	members, err := mgrB.ListMembers(ctx, "rsi", "无限", 20)
	if err != nil || len(members) != 1 || members[0].DeviceID != profA.DeviceID {
		t.Fatalf("bob members=%+v err=%v", members, err)
	}

	// Bob blocks Alice locally -> instantly hidden from feed & member wall.
	if _, err := mgrB.UpdateConfig(SocialConfigPatch{BlockDeviceID: profA.DeviceID}); err != nil {
		t.Fatalf("block alice: %v", err)
	}
	feedAfter, err := mgrB.ListFeed(ctx, "rsi", "", 20)
	if err != nil || len(feedAfter) != 0 {
		t.Fatalf("expected blocked author hidden from feed, got %d err=%v", len(feedAfter), err)
	}
	membersAfter, err := mgrB.ListMembers(ctx, "rsi", "", 20)
	if err != nil || len(membersAfter) != 0 {
		t.Fatalf("expected blocked author hidden from members, got %d err=%v", len(membersAfter), err)
	}

	// Reload from disk preserves config.
	mgrAReload, err := NewSocialManager(filepath.Join(dirA, "social.json"), relayA)
	if err != nil {
		t.Fatalf("reload mgrA: %v", err)
	}
	if !mgrAReload.Config().Published || mgrAReload.Config().Draft.DisplayName != "无限" {
		t.Fatalf("unexpected reloaded config: %+v", mgrAReload.Config())
	}
}

func TestSocialEmptyListsSurviveConfigUpdates(t *testing.T) {
	t.Parallel()
	m, err := NewSocialManager(filepath.Join(t.TempDir(), "social.json"), nil)
	if err != nil {
		t.Fatal(err)
	}
	check := func(cfg SocialLocalConfig) {
		t.Helper()
		if cfg.BlockedDeviceIDs == nil || cfg.JoinedCircles == nil || cfg.Draft.Tags == nil || cfg.Draft.Circles == nil {
			t.Fatalf("social state must encode lists as JSON arrays: %#v", cfg)
		}
	}
	check(m.State(context.Background(), false).Config)
	empty := []string{}
	for _, patch := range []SocialConfigPatch{
		{JoinedCircles: &empty, BlockDeviceID: "a"},
		{UnblockDeviceID: "a"},
	} {
		cfg, err := m.UpdateConfig(patch)
		if err != nil {
			t.Fatal(err)
		}
		check(cfg)
		if len(cfg.JoinedCircles) != 0 {
			t.Fatal("leaving the last circle must persist across unrelated updates")
		}
	}
}

func TestSocialLocalSaveFailureWarnsAndRemoteReconciles(t *testing.T) {
	t.Parallel()
	hub := relay.NewHub("", nil, "test")
	if err := hub.EnableRooms(t.TempDir()); err != nil {
		t.Fatalf("enable rooms: %v", err)
	}
	if err := hub.EnableCommunity(t.TempDir()); err != nil {
		t.Fatalf("enable community: %v", err)
	}
	defer hub.Close()
	ts := httptest.NewServer(hub.Handler())
	defer ts.Close()

	dir := t.TempDir()
	relayMgr, err := relay.NewManager(filepath.Join(dir, "relay.json"), nil, "test")
	if err != nil {
		t.Fatalf("relay mgr: %v", err)
	}
	hubURL := ts.URL
	if _, err := relayMgr.UpdateConfig(nil, &hubURL, nil, nil); err != nil {
		t.Fatalf("config relay: %v", err)
	}
	badCfgPath := filepath.Join(dir, "blocked-parent", "social.json")
	mgr, err := NewSocialManager(badCfgPath, relayMgr)
	if err != nil {
		t.Fatalf("new mgr: %v", err)
	}
	// Create a regular file where parent dir is expected to simulate local write failure cleanly across OSes.
	if err := os.WriteFile(filepath.Join(dir, "blocked-parent"), []byte("not-a-dir"), 0o600); err != nil {
		t.Fatalf("create blocker file: %v", err)
	}
	ctx := context.Background()
	prof, localWarn, err := mgr.PublishProfile(ctx, relay.CommunityProfileInput{
		DisplayName: "真发布",
		Bio:         "测试落盘告警",
		Circles:     []string{"rsi"},
		GateMode:    "open",
	})
	if err != nil {
		t.Fatalf("remote publish should succeed: %v", err)
	}
	if prof.DeviceID == "" || localWarn == "" {
		t.Fatalf("expected non-empty localWarn on save failure, got prof=%+v warn=%q", prof, localWarn)
	}

	// Simulate fresh restart with clean local file: remote fetch (200) must reconcile published=true!
	freshPath := filepath.Join(dir, "fresh-social.json")
	mgrReloaded, err := NewSocialManager(freshPath, relayMgr)
	if err != nil {
		t.Fatalf("reload mgr: %v", err)
	}
	if mgrReloaded.Config().Published {
		t.Fatalf("expected unpublished before remote sync")
	}
	st := mgrReloaded.State(ctx, true)
	if !st.Config.Published || st.RemoteProfile == nil || st.RemoteProfile.DisplayName != "真发布" {
		t.Fatalf("expected remote 200 to reconcile published=true, got %+v", st)
	}

	// Unpublish remotely -> fresh state(remote=true) reconciles 404 to published=false!
	if _, err := mgrReloaded.UnpublishProfile(ctx); err != nil {
		t.Fatalf("unpublish: %v", err)
	}
	stAfter := mgrReloaded.State(ctx, true)
	if stAfter.Config.Published || stAfter.RemoteProfile != nil || stAfter.RemoteSyncError != "" {
		t.Fatalf("expected remote 404 to reconcile published=false cleanly, got %+v", stAfter)
	}

	// Network error must NOT erase local published state and must surface RemoteSyncError.
	if _, _, err := mgrReloaded.PublishProfile(ctx, relay.CommunityProfileInput{
		DisplayName: "离线保持",
		Circles:     []string{"rsi"},
	}); err != nil {
		t.Fatalf("re-publish: %v", err)
	}
	// HTML interception (200/404) and 204 empty responses must fail cleanly without clobbering local published state.
	var proxyStatus atomic.Int32
	proxyStatus.Store(http.StatusOK)
	htmlProxy := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		st := int(proxyStatus.Load())
		if st != http.StatusNoContent {
			w.Header().Set("Content-Type", "text/html; charset=utf-8")
		}
		w.WriteHeader(st)
		if st != http.StatusNoContent {
			_, _ = w.Write([]byte("<html><body>proxy warning</body></html>"))
		}
	}))
	defer htmlProxy.Close()
	proxyURL := htmlProxy.URL
	if _, err := relayMgr.UpdateConfig(nil, &proxyURL, nil, nil); err != nil {
		t.Fatalf("switch to html proxy: %v", err)
	}
	if err := mgrReloaded.DeletePost(ctx, "post_1"); !errors.Is(err, relay.ErrRelayInvalidResponse) {
		t.Fatalf("expected DeletePost (out==nil) to reject 200 HTML interception, got %v", err)
	}
	for _, stCode := range []int{http.StatusNotFound, http.StatusNoContent} {
		proxyStatus.Store(int32(stCode))
		st := mgrReloaded.State(ctx, true)
		if !st.Config.Published || st.Config.Draft.DisplayName != "离线保持" || st.RemoteSyncError == "" {
			t.Fatalf("status=%d must preserve published profile and surface RemoteSyncError, got %+v", stCode, st)
		}
	}

	ts.Close()
	if _, err := relayMgr.UpdateConfig(nil, &hubURL, nil, nil); err != nil {
		t.Fatalf("restore closed hub: %v", err)
	}
	stOffline := mgrReloaded.State(ctx, true)
	if !stOffline.Config.Published || stOffline.RemoteSyncError == "" {
		t.Fatalf("expected network error to preserve published=true and set RemoteSyncError, got %+v", stOffline)
	}
}
