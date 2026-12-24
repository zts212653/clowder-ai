package friends

import (
	"context"
	"net/http/httptest"
	"path/filepath"
	"testing"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/relay"
)

func TestManagerEndToEndAndBlocking(t *testing.T) {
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
	profA, err := mgrA.PublishProfile(ctx, relay.CommunityProfileInput{
		DisplayName: "无限",
		Bio:         "极简原生机制构建者",
		NowText:     "在做猫猫社交一期",
		LookingFor:  "找做 RSI 的同行",
		Tags:        []string{"RSI", "Go"},
		Circles:     []string{"rsi", "ui-design"},
		GateMode:    "cat_screen",
	})
	if err != nil {
		t.Fatalf("publish profile: %v", err)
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
