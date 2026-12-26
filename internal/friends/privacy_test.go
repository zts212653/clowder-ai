package friends

import (
	"context"
	"errors"
	"strings"
	"testing"

	"github.com/meow-club/clowder-ai-air/internal/store"
)

func setupPrivacyTestHost(t *testing.T) (*Manager, []store.Agent) {
	t.Helper()
	cats := []store.Agent{
		{ID: "banban", Name: "斑斑", DisplayName: "斑斑", Adapter: "mock", Available: true},
		{ID: "yanyan", Name: "砚砚", DisplayName: "砚砚", Adapter: "mock", Available: true},
		{ID: "hidden", Name: "隐藏", DisplayName: "隐藏", Adapter: "mock", Available: false},
	}
	_, fm := setupTestHost(t, "", "本机", false, cats)
	expose := []string{"banban", "yanyan"}
	if _, err := fm.UpdateProfile(context.Background(), nil, nil, &expose, nil, nil, nil, nil); err != nil {
		t.Fatalf("expose cats: %v", err)
	}
	return fm, cats
}

func TestFriendPrivacySettings(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	fm, _ := setupPrivacyTestHost(t)
	peer := Friend{DeviceID: "peer", Name: "阿澈", Cats: []FriendCat{{ID: "old", Name: "旧猫"}}}
	if err := fm.store.upsertFriend(peer); err != nil {
		t.Fatal(err)
	}
	update := func(note string, ids ...string) error {
		_, err := fm.UpdateFriendFields(ctx, peer.DeviceID, nil, nil, nil, &note, &ids)
		return err
	}
	if update(strings.Repeat("猫", 201)) == nil || update("", "hidden") == nil {
		t.Fatal("accepted invalid settings")
	}
	if err := update(strings.Repeat("猫", 200)); err != nil {
		t.Fatal(err)
	}
	if err := update("  只聊\r\n公开接口\x07 ", "yanyan", "yanyan"); err != nil {
		t.Fatal(err)
	}
	if err := fm.store.upsertFriend(peer); err != nil {
		t.Fatal(err)
	}
	view := fm.Snapshot(ctx).Friends[0]
	if view.ShareNote != "只聊 公开接口" || len(view.ExposedCatIDs) != 1 || view.ExposedCatIDs[0] != "yanyan" {
		t.Fatalf("lost settings after handshake: %+v", view)
	}
	cats, id := fm.ExposedCatsForFriend(ctx, peer.DeviceID)
	if len(cats) != 1 || id != "yanyan" || !cats[0].IsDefault || resolveSenderCatName("斑斑", "banban", cats) != "砚砚" {
		t.Fatalf("wrong exposure: %+v", cats)
	}
	if _, _, err := fm.resolveTargetCatForFriend(ctx, peer, "banban", nil); !errors.Is(err, ErrTargetCatNotExposed) {
		t.Fatal(err)
	}
	if id, _, err := fm.resolveTargetCatForFriend(ctx, peer, "", &ThreadRoute{LocalAgentID: "banban"}); err != nil || id != "yanyan" {
		t.Fatalf("hidden origin %q %v", id, err)
	}
	global := []string{"banban"}
	if _, err := fm.UpdateProfile(ctx, nil, &global[0], &global, nil, nil, nil, nil); err != nil {
		t.Fatal(err)
	}
	if cats, id := fm.ExposedCatsForFriend(ctx, peer.DeviceID); cats == nil || len(cats) != 0 || id != "" {
		t.Fatalf("empty intersection fell back: %+v", cats)
	}
	if _, err := fm.SendMessage(ctx, SendRequest{FriendQuery: "peer", Text: "hi"}); !errors.Is(err, ErrNoExposedCat) {
		t.Fatal(err)
	}
	if err := update(""); err != nil {
		t.Fatal(err)
	}
	if cats, id := fm.ExposedCatsForFriend(ctx, peer.DeviceID); len(cats) != 1 || id != "banban" {
		t.Fatalf("clear failed: %+v", cats)
	}
	for i, list := range [][]FriendCat{nil, {}, nil} {
		if err := fm.store.syncPeerInfo(peer.DeviceID, "", "", nil, sanitizeFriendCats(list), false); err != nil {
			t.Fatal(err)
		}
		if got, _ := fm.GetFriend(peer.DeviceID); (len(got.Cats) > 0) != (i == 0) {
			t.Fatalf("cached cats after %d: %+v", i, got.Cats)
		}
	}
}

func TestSyncPeerInfoExplicitEmptyCatsClearsCachedResidue(t *testing.T) {
	t.Parallel()
	fm, _ := setupPrivacyTestHost(t)
	peer := Friend{
		DeviceID: "peer-hs",
		Name:     "peer",
		SignPub:  "pub",
		Cats:     []FriendCat{{ID: "old", Name: "旧猫"}},
	}
	if err := fm.store.upsertFriend(peer); err != nil {
		t.Fatal(err)
	}
	if err := fm.store.syncPeerInfo(peer.DeviceID, "", "", nil, sanitizeFriendCats([]FriendCat{}), false); err != nil {
		t.Fatal(err)
	}
	got, ok := fm.GetFriend(peer.DeviceID)
	if !ok || len(got.Cats) != 0 {
		t.Fatalf("explicit [] from peer sync must clear cached cats, got %#v", got.Cats)
	}
	// Restore and verify nil omission preserves existing cats.
	if err := fm.store.syncPeerInfo(peer.DeviceID, "", "", nil, []FriendCat{{ID: "old", Name: "旧猫"}}, false); err != nil {
		t.Fatal(err)
	}
	if err := fm.store.syncPeerInfo(peer.DeviceID, "", "", nil, sanitizeFriendCats(nil), false); err != nil {
		t.Fatal(err)
	}
	got, _ = fm.GetFriend(peer.DeviceID)
	if len(got.Cats) != 1 || got.Cats[0].ID != "old" {
		t.Fatalf("nil omission should preserve existing cats, got %#v", got.Cats)
	}
}

func TestExposedCatsForFriendSingleDefaultWhenGlobalDefaultUncallable(t *testing.T) {
	t.Parallel()
	fm, _ := setupPrivacyTestHost(t)
	ctx := context.Background()
	// Global default cat hidden is exposed but not callable.
	defCat := "hidden"
	if _, err := fm.UpdateProfile(ctx, nil, &defCat, nil, nil, nil, nil, nil); err != nil {
		t.Fatalf("set global default: %v", err)
	}
	if err := fm.store.upsertFriend(Friend{DeviceID: "peer-def", Name: "默认兜底好友"}); err != nil {
		t.Fatalf("seed friend: %v", err)
	}
	override := []string{"hidden", "yanyan"}
	if _, err := fm.UpdateFriendFields(ctx, "peer-def", nil, nil, nil, nil, &override); err != nil {
		t.Fatalf("set override: %v", err)
	}
	exposed, defID := fm.ExposedCatsForFriend(ctx, "peer-def")
	if defID != "yanyan" || len(exposed) != 2 {
		t.Fatalf("expected callable yanyan as default, got exposed=%+v def=%q", exposed, defID)
	}
	if !exposed[0].IsDefault || exposed[0].ID != defID || exposed[1].IsDefault {
		t.Fatalf("ambiguous default: %+v", exposed)
	}
}

func TestFriendReplyPolicy(t *testing.T) {
	t.Parallel()
	for raw, want := range map[string]string{"": "ask_before_send", "auto": "auto", "ask_before_send": "ask_before_send", "future": "ask_before_send", " ": "ask_before_send"} {
		if got := EffectiveReplyPolicy(Friend{ReplyPolicy: raw}); got != want {
			t.Errorf("%q: got %q", raw, got)
		}
	}
	fm, _ := setupPrivacyTestHost(t)
	f := Friend{DeviceID: "device-full", Name: "peer"}
	if err := fm.store.upsertFriend(f); err != nil {
		t.Fatal(err)
	}
	if fm.Snapshot(context.Background()).Friends[0].ReplyPolicy != ReplyPolicyAskBeforeSend {
		t.Fatal("new friend should default to ask_before_send")
	}
	policy := ReplyPolicyAuto
	if _, err := fm.UpdateFriendFields(context.Background(), f.DeviceID, nil, nil, &policy, nil, nil); err != nil {
		t.Fatal(err)
	}
	if err := fm.store.upsertFriend(f); err != nil {
		t.Fatal(err)
	}
	if got, _ := fm.GetFriend(f.DeviceID); got.ReplyPolicy != policy {
		t.Fatal("handshake reset policy")
	}
	if _, err := fm.SendMessage(context.Background(), SendRequest{FriendDeviceID: "device", FriendQuery: "peer", Text: "hi"}); !errors.Is(err, ErrFriendNotFound) {
		t.Fatalf("prefix accepted: %v", err)
	}
}
