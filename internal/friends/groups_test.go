package friends

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/relay"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func setupTestGroupPeer(t *testing.T, relayURL, displayName string, cats []store.CatGroupCat) (*GroupManager, *store.Store, *relay.Manager, *[]IncomingMessageEvent, *sync.Mutex) {
	t.Helper()
	dir := t.TempDir()
	st, err := store.OpenTest(filepath.Join(dir, "clowder.db"))
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	t.Cleanup(func() { _ = st.Close() })

	rm, err := relay.NewManager(filepath.Join(dir, "relay.json"), nil, "test-1.0")
	if err != nil {
		t.Fatalf("new relay mgr: %v", err)
	}
	if _, err := rm.UpdateConfig(nil, &relayURL, nil, nil); err != nil {
		t.Fatalf("set relay url: %v", err)
	}
	t.Cleanup(func() { rm.Close() })

	attDir := filepath.Join(dir, "attachments")
	gm := NewGroupManager(st, rm, attDir)
	t.Cleanup(gm.Close)
	var mu sync.Mutex
	var received []IncomingMessageEvent
	gm.SetProviders(
		func(ctx context.Context) (string, string, []store.CatGroupCat, error) {
			return displayName, "", cats, nil
		},
		func(deviceID string) bool { return true },
		func(ctx context.Context, groupID, name string) (store.Topic, error) {
			key := store.GroupTopicExternalKey(groupID)
			if existing, err := st.GetTopicByExternalKey(ctx, key); err == nil && existing.ID != "" {
				return existing, nil
			}
			return st.CreateTopic(ctx, store.Topic{
				Title:       name,
				ExternalKey: key,
				Status:      store.TopicIdle,
			}, nil)
		},
		func(ctx context.Context, topicID, name string) error {
			tp, err := st.GetTopic(ctx, topicID)
			if err != nil {
				return err
			}
			tp.Title = name
			_, err = st.UpdateTopic(ctx, tp)
			return err
		},
		func(ctx context.Context, topicID string) error {
			return st.DeleteTopic(ctx, topicID)
		},
		func(ctx context.Context, ev IncomingMessageEvent) error {
			mu.Lock()
			received = append(received, ev)
			mu.Unlock()
			return nil
		},
	)
	return gm, st, rm, &received, &mu
}

func TestGroupsEndToEndOwnerlessSyncAndEncryptedFile(t *testing.T) {
	t.Parallel()

	hub := relay.NewHub("", nil, "test-groups")
	if err := hub.EnableRooms(t.TempDir()); err != nil {
		t.Fatalf("enable rooms: %v", err)
	}
	defer hub.Close()
	srv := httptest.NewServer(hub.Handler())
	defer srv.Close()

	ctx := context.Background()
	gmA, _, rmA, _, _ := setupTestGroupPeer(t, srv.URL, "政东", []store.CatGroupCat{{ID: "banban", Name: "斑斑·丰"}})
	gmB, _, rmB, recvB, muB := setupTestGroupPeer(t, srv.URL, "老王", []store.CatGroupCat{{ID: "xiaoju", Name: "小橘"}})
	gmC, _, rmC, recvC, muC := setupTestGroupPeer(t, srv.URL, "林溪", []store.CatGroupCat{{ID: "tuanzi", Name: "团子"}})

	trustedPubs := map[string]string{
		rmA.Identity().DeviceID(): relay.B64U(rmA.Identity().PublicBytes()),
		rmB.Identity().DeviceID(): relay.B64U(rmB.Identity().PublicBytes()),
		rmC.Identity().DeviceID(): relay.B64U(rmC.Identity().PublicBytes()),
	}
	lookupPub := func(deviceID string) (string, bool) {
		p, ok := trustedPubs[deviceID]
		return p, ok
	}
	gmA.SetFriendSignPubProvider(lookupPub)
	gmB.SetFriendSignPubProvider(lookupPub)
	gmC.SetFriendSignPubProvider(lookupPub)

	// 1. A creates group and invites offline B.
	viewA, err := gmA.CreateGroup(ctx, "联调小群", []string{"banban"}, []InviteTarget{{
		DeviceID:    rmB.Identity().DeviceID(),
		SignPub:     relay.B64U(rmB.Identity().PublicBytes()),
		DisplayName: "老王",
		Cats:        []store.CatGroupCat{{ID: "xiaoju", Name: "小橘"}},
	}}, srv.URL)
	if err != nil {
		t.Fatalf("create group: %v", err)
	}

	// 2. A uploads an encrypted file and sends a message mentioning @老王/小橘.
	sampleFile := filepath.Join(t.TempDir(), "reconnect.log")
	sampleBytes := []byte("23:01:02 reconnect ok\n23:01:05 peer_ack 18ms\n")
	if err := os.WriteFile(sampleFile, sampleBytes, 0o600); err != nil {
		t.Fatal(err)
	}
	fref, err := gmA.UploadGroupFile(ctx, viewA.ID, sampleFile, "reconnect.log", "text/plain")
	if err != nil {
		t.Fatalf("upload group file: %v", err)
	}
	if _, wire, err := gmA.SendHumanMessage(ctx, viewA.ID, "@老王/小橘 帮看下这份重连日志", []GroupFileRef{fref}); err != nil {
		t.Fatalf("send human message: %v", err)
	} else if len(wire.Mentions) != 1 || wire.Mentions[0].CatName != "小橘" {
		t.Fatalf("expected mention of 小橘, got %+v", wire.Mentions)
	}

	// 3. Offline B comes online and syncs -> auto-discovers sealed invite, decrypts messages, downloads file.
	if err := gmB.SyncAll(ctx); err != nil {
		t.Fatalf("B sync all: %v", err)
	}
	snapB := gmB.Snapshot(ctx)
	if len(snapB.Groups) != 1 || snapB.Groups[0].Name != "联调小群" {
		t.Fatalf("B expected 1 group named 联调小群, got %+v", snapB.Groups)
	}
	if snapB.Groups[0].WakePolicy != store.GroupWakeConfirm {
		t.Fatalf("newly invited group default WakePolicy = %q, want %q", snapB.Groups[0].WakePolicy, store.GroupWakeConfirm)
	}
	muB.Lock()
	var gotFileID string
	for _, ev := range *recvB {
		if len(ev.Wire.Files) == 1 {
			gotFileID = ev.Wire.Files[0].FileID
		}
	}
	muB.Unlock()
	if gotFileID == "" {
		t.Fatalf("B did not receive encrypted file reference")
	}

	att, err := gmB.DownloadGroupFile(ctx, viewA.ID, gotFileID)
	if err != nil {
		t.Fatalf("B download group file: %v", err)
	}
	decrypted, err := os.ReadFile(att.Path)
	if err != nil || !bytes.Equal(decrypted, sampleBytes) {
		t.Fatalf("decrypted file mismatch: err=%v got=%q", err, string(decrypted))
	}

	// 4. Ownerless: B invites C and C renames the group.
	if err := gmB.InviteMember(ctx, viewA.ID, InviteTarget{
		DeviceID:    rmC.Identity().DeviceID(),
		SignPub:     relay.B64U(rmC.Identity().PublicBytes()),
		DisplayName: "林溪",
		Cats:        []store.CatGroupCat{{ID: "tuanzi", Name: "团子"}},
	}); err != nil {
		t.Fatalf("B invite C: %v", err)
	}
	if err := gmC.SyncAll(ctx); err != nil {
		t.Fatalf("C sync all: %v", err)
	}
	newName := "联调已收工群"
	if _, err := gmC.UpdateGroupSettings(ctx, viewA.ID, &newName, nil, nil); err != nil {
		t.Fatalf("C rename group: %v", err)
	}
	if err := gmA.SyncAll(ctx); err != nil {
		t.Fatalf("A sync after C rename: %v", err)
	}
	if gmA.Snapshot(ctx).Groups[0].Name != newName {
		t.Fatalf("A group name = %q, want %q", gmA.Snapshot(ctx).Groups[0].Name, newName)
	}
	// A late notification from before C joined must not erase C's profile.
	stale, _ := json.Marshal(map[string]any{
		"roomId": viewA.ID, "action": "joined",
		"members": []relay.RoomMemberRecord{{DeviceID: rmA.Identity().DeviceID()}, {DeviceID: rmB.Identity().DeviceID()}},
	})
	var wg sync.WaitGroup
	wg.Go(func() { gmA.handleRelayRoomEvent("room_member", stale) })
	if err := gmA.SyncAll(ctx); err != nil {
		t.Error(err)
	}
	wg.Wait()
	members := gmA.Snapshot(ctx).Groups[0].Members
	if got := ParseGroupMentions("@林溪/团子", members); len(got) != 1 || got[0].DeviceID != rmC.Identity().DeviceID() {
		t.Fatalf("lost C's profile after stale roster: %+v", members)
	}
	muC.Lock()
	cCount := len(*recvC)
	muC.Unlock()
	if cCount == 0 {
		t.Fatalf("expected C to sync prior messages")
	}

	// 5. All members leave -> last leave dissolves room on hub.
	dA, err := gmA.LeaveGroup(ctx, viewA.ID)
	if err != nil || dA {
		t.Fatalf("A leave: dissolved=%v err=%v", dA, err)
	}
	// Replaying A's final system message must not put A back in any snapshot.
	checkLeave := func(s GroupSnapshotView) {
		if len(s.Groups) != 1 || len(s.Groups[0].Members) != 2 {
			t.Fatalf("unexpected groups after A left: %+v", s.Groups)
		}
		for _, member := range s.Groups[0].Members {
			if member.DeviceID == rmA.Identity().DeviceID() {
				t.Fatal("A reappeared in roster after leaving")
			}
		}
	}
	gmB.SetObservers(checkLeave, nil)
	gmB.handleRelayRoomEvent("room_member", stale)
	gmB.SetObservers(nil, nil)
	checkLeave(gmB.Snapshot(ctx))
	if last := (*recvB)[len(*recvB)-1]; last.SenderDeviceID != rmA.Identity().DeviceID() || last.Wire.Kind != "system" {
		t.Fatalf("missing A's leave message, last message: %q", last.Wire.Text)
	}
	dB, err := gmB.LeaveGroup(ctx, viewA.ID)
	if err != nil || dB {
		t.Fatalf("B leave: dissolved=%v err=%v", dB, err)
	}
	dC, err := gmC.LeaveGroup(ctx, viewA.ID)
	if err != nil || !dC {
		t.Fatalf("C leave (last): dissolved=%v err=%v", dC, err)
	}
}

func TestParseGroupMentionsPrefixAndBoundaries(t *testing.T) {
	t.Parallel()

	members := []store.CatGroupMember{
		{
			DeviceID:    "dev-a",
			DisplayName: "刘政东",
			Cats: []store.CatGroupCat{
				{ID: "antigravity", Name: "斑斑"},
				{ID: "fb14f044", Name: "斑斑·丰"},
				{ID: "claude", Name: "宪宪 c"},
			},
		},
		{
			DeviceID:    "dev-b",
			DisplayName: "老王",
			Cats: []store.CatGroupCat{
				{ID: "xiaoju", Name: "小橘"},
				{ID: "b-banban", Name: "斑斑"},
			},
		},
	}

	// Prefix collision: @斑斑·丰 must NOT wake @斑斑.
	got := ParseGroupMentions("@斑斑·丰 帮我看一下日志", members)
	if len(got) != 1 || got[0].CatID != "fb14f044" {
		t.Fatalf("prefix collision failed: got %+v", got)
	}

	// Ambiguous bare @斑斑 across two members must NOT match either; @owner/cat disambiguates.
	if ambig := ParseGroupMentions("@斑斑 在吗", members); len(ambig) != 0 {
		t.Fatalf("expected ambiguous bare @斑斑 to return empty, got %+v", ambig)
	}
	explicit := ParseGroupMentions("@刘政东/斑斑 在吗？顺便叫一下 @老王/小橘", members)
	if len(explicit) != 2 || explicit[0].CatID != "antigravity" || explicit[1].CatID != "xiaoju" {
		t.Fatalf("explicit mentions mismatch: got %+v", explicit)
	}

	// Code spans, URLs, and emails must be ignored; hyphenated space-name works.
	masked := ParseGroupMentions("看代码 `@小橘` 和 test@小橘.com 还有 @宪宪-c 帮忙看看", members)
	if len(masked) != 1 || masked[0].CatID != "claude" {
		t.Fatalf("masked/hyphen mention mismatch: got %+v", masked)
	}

	// Duplicate owner display names (e.g. two default "我的猫咖" hosts both bringing "斑斑")
	// must disambiguate with deterministic 4-char device suffix instead of colliding.
	dupOwnerMembers := []store.CatGroupMember{
		{
			DeviceID:    "121d69be26afd92f",
			DisplayName: "我的猫咖",
			Cats:        []store.CatGroupCat{{ID: "antigravity", Name: "斑斑"}},
		},
		{
			DeviceID:    "9a8b77cc11223344",
			DisplayName: "我的猫咖",
			Cats:        []store.CatGroupCat{{ID: "antigravity", Name: "斑斑"}},
		},
	}
	if ambigOwner := ParseGroupMentions("@我的猫咖/斑斑 在吗", dupOwnerMembers); len(ambigOwner) != 0 {
		t.Fatalf("expected duplicate owner @我的猫咖/斑斑 to require device suffix, got %+v", ambigOwner)
	}
	disambig := ParseGroupMentions("@我的猫咖-9a8b/斑斑 帮我看下", dupOwnerMembers)
	if len(disambig) != 1 || disambig[0].DeviceID != "9a8b77cc11223344" || disambig[0].CatID != "antigravity" {
		t.Fatalf("expected suffixed owner mention to hit peer device, got %+v", disambig)
	}
}

func TestGroupEmptyMyCatIDsClearsPeerCatsAndPreservesPartialUpsert(t *testing.T) {
	t.Parallel()

	hub := relay.NewHub("", nil, "test-groups-empty-cats")
	if err := hub.EnableRooms(t.TempDir()); err != nil {
		t.Fatalf("enable rooms: %v", err)
	}
	defer hub.Close()
	srv := httptest.NewServer(hub.Handler())
	defer srv.Close()

	ctx := context.Background()
	catsA := []store.CatGroupCat{
		{ID: "catA", Name: "CatA"},
		{ID: "catA2", Name: "CatA2"},
	}
	gmA, stA, rmA, _, _ := setupTestGroupPeer(t, srv.URL, "Alice", catsA)
	gmB, stB, rmB, _, _ := setupTestGroupPeer(t, srv.URL, "Bob", []store.CatGroupCat{{ID: "catB", Name: "CatB"}})
	gmB.SetFriendSignPubProvider(func(deviceID string) (string, bool) {
		if deviceID == rmA.Identity().DeviceID() {
			return relay.B64U(rmA.Identity().PublicBytes()), true
		}
		return "", false
	})

	viewA, err := gmA.CreateGroup(ctx, "清空猫列表测试群", []string{"catA", "catA2"}, []InviteTarget{{
		DeviceID:    rmB.Identity().DeviceID(),
		SignPub:     relay.B64U(rmB.Identity().PublicBytes()),
		DisplayName: "Bob",
		Cats:        []store.CatGroupCat{{ID: "catB", Name: "CatB"}},
	}}, srv.URL)
	if err != nil {
		t.Fatalf("create group: %v", err)
	}
	var mine struct{ Rooms []relay.RoomSummary }
	if err := gmB.doHubJSON(ctx, srv.URL, http.MethodGet, "/relay/rooms/mine", nil, &mine); err != nil || len(mine.Rooms) != 1 || mine.Rooms[0].SealedInvite == "" {
		t.Fatalf("missing pending invite: %v", err)
	}
	invite, _ := json.Marshal(map[string]string{"roomId": viewA.ID, "sealedInvite": mine.Rooms[0].SealedInvite})
	gmB.handleRelayRoomEvent("room_invite", invite)

	findMember := func(members []store.CatGroupMember, devID string) (store.CatGroupMember, bool) {
		for _, m := range members {
			if m.DeviceID == devID {
				return m, true
			}
		}
		return store.CatGroupMember{}, false
	}

	// Verify B initially sees A's two cats.
	snapB := gmB.Snapshot(ctx)
	if len(snapB.Groups) != 1 {
		t.Fatal("pending invite did not create a group")
	}
	memAOnB, ok := findMember(snapB.Groups[0].Members, rmA.Identity().DeviceID())
	if !ok || len(memAOnB.Cats) != 2 {
		t.Fatalf("expected B to initially see 2 cats for A, got ok=%v cats=%+v", ok, memAOnB.Cats)
	}

	// Partial upsert without ReplaceCats (e.g. roster/metadata update) must NOT wipe existing cats.
	if err := stB.UpsertCatGroupMember(ctx, store.CatGroupMember{
		GroupID:     viewA.ID,
		DeviceID:    rmA.Identity().DeviceID(),
		DisplayName: "Alice",
		Online:      true,
	}); err != nil {
		t.Fatalf("partial upsert: %v", err)
	}
	if members, err := stB.ListCatGroupMembers(ctx, viewA.ID); err != nil {
		t.Fatal(err)
	} else if m, ok := findMember(members, rmA.Identity().DeviceID()); !ok || len(m.Cats) != 2 {
		t.Fatalf("partial upsert without ReplaceCats must keep existing cats, got %+v", m.Cats)
	}

	// A clears myCatIds to empty slice -> broadcasts profile frame.
	empty := []string{}
	updatedA, err := gmA.UpdateGroupSettings(ctx, viewA.ID, nil, &empty, nil)
	if err != nil {
		t.Fatalf("A clear myCatIds: %v", err)
	}
	if len(updatedA.MyCatIDs) != 0 {
		t.Fatalf("expected A myCatIds empty, got %+v", updatedA.MyCatIDs)
	}
	if membersA, err := stA.ListCatGroupMembers(ctx, viewA.ID); err == nil {
		if m, ok := findMember(membersA, rmA.Identity().DeviceID()); !ok || len(m.Cats) != 0 {
			t.Fatalf("expected A persisted member cats empty, got %+v", m.Cats)
		}
	}

	// B syncs -> B must see A's cats cleared to [] while Bob's own cats stay intact.
	if err := gmB.SyncAll(ctx); err != nil {
		t.Fatalf("B sync after clear: %v", err)
	}
	snapB = gmB.Snapshot(ctx)
	memAOnB, ok = findMember(snapB.Groups[0].Members, rmA.Identity().DeviceID())
	if !ok || len(memAOnB.Cats) != 0 {
		t.Fatalf("expected B to see A's cats cleared to [], got ok=%v cats=%+v", ok, memAOnB.Cats)
	}
	memBOnB, ok := findMember(snapB.Groups[0].Members, rmB.Identity().DeviceID())
	if !ok || len(memBOnB.Cats) != 1 || memBOnB.Cats[0].ID != "catB" {
		t.Fatalf("expected Bob's cats preserved, got ok=%v cats=%+v", ok, memBOnB.Cats)
	}

	// A brings CatA back while simultaneously renaming -> B must see both rename and CatA restored,
	// then clearing again alongside another rename must still clear B's view.
	newName := "改名且加猫"
	oneCat := []string{"catA"}
	if _, err := gmA.UpdateGroupSettings(ctx, viewA.ID, &newName, &oneCat, nil); err != nil {
		t.Fatalf("A rename+add cat: %v", err)
	}
	if err := gmB.SyncAll(ctx); err != nil {
		t.Fatal(err)
	}
	memAOnB, _ = findMember(gmB.Snapshot(ctx).Groups[0].Members, rmA.Identity().DeviceID())
	if len(memAOnB.Cats) != 1 || memAOnB.Cats[0].ID != "catA" {
		t.Fatalf("expected B to see CatA restored, got %+v", memAOnB.Cats)
	}

	newName2 := "改名且清空猫"
	if _, err := gmA.UpdateGroupSettings(ctx, viewA.ID, &newName2, &empty, nil); err != nil {
		t.Fatalf("A rename+clear cats: %v", err)
	}
	if err := gmB.SyncAll(ctx); err != nil {
		t.Fatal(err)
	}
	// Neither a repeated invite after an ACK failure nor inviting an existing
	// member again may restore stale hints over a newer profile.
	if err := gmB.acceptSealedInvite(ctx, mine.Rooms[0].SealedInvite); err != nil {
		t.Fatal(err)
	}
	if err := gmB.InviteMember(ctx, viewA.ID, InviteTarget{
		DeviceID: rmA.Identity().DeviceID(), SignPub: relay.B64U(rmA.Identity().PublicBytes()), Cats: catsA,
	}); err != nil {
		t.Fatal(err)
	}
	snapB = gmB.Snapshot(ctx)
	if snapB.Groups[0].Name != newName2 {
		t.Fatalf("expected B group renamed to %q, got %q", newName2, snapB.Groups[0].Name)
	}
	memAOnB, ok = findMember(snapB.Groups[0].Members, rmA.Identity().DeviceID())
	if !ok || len(memAOnB.Cats) != 0 {
		t.Fatalf("expected B to see A's cats cleared after combined rename+clear, got %+v", memAOnB.Cats)
	}
	if _, err := gmB.LeaveGroup(ctx, viewA.ID); err != nil {
		t.Fatal(err)
	}
	gmB.handleRelayRoomEvent("room_invite", invite)
	if len(gmB.Snapshot(ctx).Groups) != 0 {
		t.Fatal("late invite restored a group B already left")
	}
}

func TestGroupWorkingLifecycleRefreshClearAndExpiry(t *testing.T) {
	t.Parallel()

	hub := relay.NewHub("", nil, "test-group-working")
	if err := hub.EnableRooms(t.TempDir()); err != nil {
		t.Fatalf("enable rooms: %v", err)
	}
	defer hub.Close()
	srv := httptest.NewServer(hub.Handler())
	defer srv.Close()

	ctx := context.Background()
	gm, st, rm, _, _ := setupTestGroupPeer(t, srv.URL, "政东", []store.CatGroupCat{{ID: "banban", Name: "斑斑"}})
	gm.mu.Lock()
	gm.workingTTL = 250 * time.Millisecond
	gm.mu.Unlock()

	view, err := gm.CreateGroup(ctx, "工作状态测试群", []string{"banban"}, nil, srv.URL)
	if err != nil {
		t.Fatalf("create group: %v", err)
	}
	g, err := st.GetCatGroup(ctx, view.ID)
	if err != nil {
		t.Fatalf("get group: %v", err)
	}

	type workingEvt struct {
		groupID string
		working []WorkingPayload
	}
	evCh := make(chan workingEvt, 32)
	gm.SetObservers(nil, func(groupID string, working []WorkingPayload) {
		copied := append([]WorkingPayload(nil), working...)
		evCh <- workingEvt{groupID: groupID, working: copied}
	})

	waitWorkingCount := func(want int, label string) []WorkingPayload {
		t.Helper()
		deadline := time.After(3 * time.Second)
		for {
			select {
			case ev := <-evCh:
				if ev.groupID == g.ID && len(ev.working) == want {
					return ev.working
				}
			case <-deadline:
				t.Fatalf("%s: timed out waiting for working count=%d (current=%+v)", label, want, gm.activeWorking(g.ID))
			}
		}
	}

	peerDev := "peer-felix-1234"
	catWP := WorkingPayload{
		DeviceID:  peerDev,
		OwnerName: "Felix",
		CatID:     "agy-pm",
		CatName:   "Antigravity PM",
		Working:   true,
	}

	// 1. Working starts and heartbeat refreshes before TTL keep it alive past one TTL window.
	gm.updateWorking(g.ID, catWP)
	got := waitWorkingCount(1, "initial working=true")
	if got[0].CatName != "Antigravity PM" {
		t.Fatalf("unexpected working payload: %+v", got[0])
	}
	time.Sleep(130 * time.Millisecond)
	gm.updateWorking(g.ID, catWP)
	waitWorkingCount(1, "heartbeat refresh")
	time.Sleep(150 * time.Millisecond)
	if cur := gm.activeWorking(g.ID); len(cur) != 1 {
		t.Fatalf("expected heartbeat refresh to keep cat working past initial TTL, got %+v", cur)
	}

	// Isolate non-expiry clearing checks (steps 2-5) from short wall-clock TTL under -race load.
	gm.mu.Lock()
	gm.workingTTL = 5 * time.Second
	gm.mu.Unlock()

	// 2. Stale historical cat message (older than workingTTL) must NOT clear currently active working cat.
	staleWire, _ := json.Marshal(WireMessage{
		Version:    1,
		Kind:       "chat",
		SenderKind: "cat",
		SenderName: "Felix",
		CatID:      "agy-pm",
		CatName:    "Antigravity PM",
		Text:       "很早之前的历史回复",
	})
	staleCt, err := SealGroupPayload(g.RoomKeyB64, g.ID, g.Epoch, staleWire)
	if err != nil {
		t.Fatal(err)
	}
	gm.updateWorking(g.ID, catWP)
	if err := gm.processIncomingRecordState(ctx, &g, relay.RoomMessageRecord{
		RoomID:         g.ID,
		Seq:            1,
		MsgID:          "gm_old",
		SenderDeviceID: peerDev,
		Epoch:          g.Epoch,
		Ciphertext:     staleCt,
		CreatedAt:      time.Now().Add(-10 * time.Minute).UTC().Format(time.RFC3339),
	}, nil); err != nil {
		t.Fatalf("process stale record: %v", err)
	}
	if cur := gm.activeWorking(g.ID); len(cur) != 1 {
		t.Fatalf("stale historical reply should not clear active working state, got %+v", cur)
	}

	// 3. Recent cat reply clears working immediately even if working=false was lost.
	recentWire, _ := json.Marshal(WireMessage{
		Version:    1,
		Kind:       "chat",
		SenderKind: "cat",
		SenderName: "Felix",
		CatID:      "agy-pm",
		CatName:    "Antigravity PM",
		Text:       "PR #269 审完了",
	})
	recentCt, err := SealGroupPayload(g.RoomKeyB64, g.ID, g.Epoch, recentWire)
	if err != nil {
		t.Fatal(err)
	}
	if err := gm.processIncomingRecordState(ctx, &g, relay.RoomMessageRecord{
		RoomID:         g.ID,
		Seq:            2,
		MsgID:          "gm_recent",
		SenderDeviceID: peerDev,
		Epoch:          g.Epoch,
		Ciphertext:     recentCt,
		CreatedAt:      time.Now().UTC().Format(time.RFC3339),
	}, nil); err != nil {
		t.Fatalf("process recent record: %v", err)
	}
	waitWorkingCount(0, "recent cat reply clears working")

	// 4. Peer going offline immediately clears its working cats.
	gm.updateWorking(g.ID, catWP)
	waitWorkingCount(1, "re-arm working before offline")
	gm.HandlePeerOnlineChange(peerDev, false)
	waitWorkingCount(0, "peer offline clears working")

	// 5. Removing a member from roster clears its working cats.
	gm.updateWorking(g.ID, catWP)
	waitWorkingCount(1, "re-arm working before roster removal")
	gm.reconcileRoster(ctx, g.ID, []relay.RoomMemberRecord{{
		DeviceID: rm.Identity().DeviceID(),
		JoinedAt: time.Now().UTC().Format(time.RFC3339),
	}})
	waitWorkingCount(0, "roster removal clears working")

	// 6. Silent remote crash/loss actively pushes cleared state after workingTTL expires.
	gm.mu.Lock()
	gm.workingTTL = 150 * time.Millisecond
	gm.mu.Unlock()
	gm.updateWorking(g.ID, catWP)
	waitWorkingCount(1, "re-arm working before TTL expiry")
	waitWorkingCount(0, "TTL expiry actively pushes empty working state")
}

func TestGroupSyncAdvancesCursorOnlyAfterPersistenceAndSkipsMalformedRecords(t *testing.T) {
	t.Parallel()

	hub := relay.NewHub("", nil, "test-group-sync-cursor")
	if err := hub.EnableRooms(t.TempDir()); err != nil {
		t.Fatalf("enable rooms: %v", err)
	}
	defer hub.Close()
	srv := httptest.NewServer(hub.Handler())
	defer srv.Close()

	ctx := context.Background()
	gmA, stA, rmA, _, _ := setupTestGroupPeer(t, srv.URL, "政东", []store.CatGroupCat{{ID: "banban", Name: "斑斑"}})
	gmB, stB, rmB, _, _ := setupTestGroupPeer(t, srv.URL, "老王", []store.CatGroupCat{{ID: "xiaoju", Name: "小橘"}})

	trustedPubs := map[string]string{
		rmA.Identity().DeviceID(): relay.B64U(rmA.Identity().PublicBytes()),
		rmB.Identity().DeviceID(): relay.B64U(rmB.Identity().PublicBytes()),
	}
	lookupPub := func(deviceID string) (string, bool) {
		p, ok := trustedPubs[deviceID]
		return p, ok
	}
	gmA.SetFriendSignPubProvider(lookupPub)
	gmB.SetFriendSignPubProvider(lookupPub)

	var (
		failEnsureTopic atomic.Bool
		failOnIncoming  atomic.Bool
		persistedMu     sync.Mutex
		persistedSeqs   = make(map[int64]string)
		persistedOrder  []string
	)
	gmB.SetProviders(
		func(ctx context.Context) (string, string, []store.CatGroupCat, error) {
			return "老王", "", []store.CatGroupCat{{ID: "xiaoju", Name: "小橘"}}, nil
		},
		func(deviceID string) bool { return true },
		func(ctx context.Context, groupID, name string) (store.Topic, error) {
			if failEnsureTopic.Load() {
				return store.Topic{}, errors.New("simulated ensureTopic transient db error")
			}
			key := store.GroupTopicExternalKey(groupID)
			if existing, err := stB.GetTopicByExternalKey(ctx, key); err == nil && existing.ID != "" {
				return existing, nil
			}
			return stB.CreateTopic(ctx, store.Topic{
				Title:       name,
				ExternalKey: key,
				Status:      store.TopicIdle,
			}, nil)
		},
		func(ctx context.Context, topicID, name string) error { return nil },
		func(ctx context.Context, topicID string) error { return stB.DeleteTopic(ctx, topicID) },
		func(ctx context.Context, ev IncomingMessageEvent) error {
			if failOnIncoming.Load() {
				return errors.New("simulated onIncoming transient persistence failure")
			}
			persistedMu.Lock()
			if _, dup := persistedSeqs[ev.Seq]; !dup {
				persistedSeqs[ev.Seq] = ev.Wire.Text
				persistedOrder = append(persistedOrder, ev.Wire.Text)
			}
			persistedMu.Unlock()
			return nil
		},
	)

	viewA, err := gmA.CreateGroup(ctx, "游标可靠性测试群", []string{"banban"}, []InviteTarget{{
		DeviceID:    rmB.Identity().DeviceID(),
		SignPub:     relay.B64U(rmB.Identity().PublicBytes()),
		DisplayName: "老王",
		Cats:        []store.CatGroupCat{{ID: "xiaoju", Name: "小橘"}},
	}}, srv.URL)
	if err != nil {
		t.Fatalf("create group: %v", err)
	}
	if err := gmB.SyncAll(ctx); err != nil {
		t.Fatalf("B initial sync: %v", err)
	}
	gB0, err := stB.GetCatGroup(ctx, viewA.ID)
	if err != nil {
		t.Fatal(err)
	}
	baseSeq := gB0.LastSyncedSeq

	// 1) Transient onIncoming failure during HTTP SyncAll must NOT advance LastSyncedSeq;
	// after recovery, both msg1 and msg2 replay and persist cleanly without loss.
	rec1, _, err := gmA.SendHumanMessage(ctx, viewA.ID, "消息一", nil)
	if err != nil {
		t.Fatalf("send msg1: %v", err)
	}
	rec2, _, err := gmA.SendHumanMessage(ctx, viewA.ID, "消息二", nil)
	if err != nil {
		t.Fatalf("send msg2: %v", err)
	}

	failOnIncoming.Store(true)
	if err := gmB.SyncAll(ctx); err != nil {
		t.Fatalf("SyncAll during transient failure returned unexpected error: %v", err)
	}
	gBAfterFail, err := stB.GetCatGroup(ctx, viewA.ID)
	if err != nil {
		t.Fatal(err)
	}
	if gBAfterFail.LastSyncedSeq != baseSeq {
		t.Fatalf("LastSyncedSeq advanced despite onIncoming failure: got %d, want %d", gBAfterFail.LastSyncedSeq, baseSeq)
	}

	failOnIncoming.Store(false)
	if err := gmB.SyncAll(ctx); err != nil {
		t.Fatalf("SyncAll after recovery failed: %v", err)
	}
	gBRecovered, err := stB.GetCatGroup(ctx, viewA.ID)
	if err != nil {
		t.Fatal(err)
	}
	if gBRecovered.LastSyncedSeq != rec2.Seq {
		t.Fatalf("LastSyncedSeq after recovery = %d, want %d", gBRecovered.LastSyncedSeq, rec2.Seq)
	}
	persistedMu.Lock()
	got1, ok1 := persistedSeqs[rec1.Seq]
	got2, ok2 := persistedSeqs[rec2.Seq]
	persistedMu.Unlock()
	if !ok1 || got1 != "消息一" || !ok2 || got2 != "消息二" {
		t.Fatalf("expected msg1 & msg2 persisted after replay, got ok1=%v(%q) ok2=%v(%q)", ok1, got1, ok2, got2)
	}

	// 2) Transient ensureTopic failure must NOT advance LastSyncedSeq; recovery replays msg3.
	rec3, _, err := gmA.SendHumanMessage(ctx, viewA.ID, "消息三", nil)
	if err != nil {
		t.Fatalf("send msg3: %v", err)
	}
	failEnsureTopic.Store(true)
	if err := gmB.SyncAll(ctx); err != nil {
		t.Fatalf("SyncAll during ensureTopic failure: %v", err)
	}
	if gNow, _ := stB.GetCatGroup(ctx, viewA.ID); gNow.LastSyncedSeq != rec2.Seq {
		t.Fatalf("LastSyncedSeq advanced despite ensureTopic failure: got %d, want %d", gNow.LastSyncedSeq, rec2.Seq)
	}
	failEnsureTopic.Store(false)
	if err := gmB.SyncAll(ctx); err != nil {
		t.Fatalf("SyncAll after ensureTopic recovery: %v", err)
	}
	if gNow, _ := stB.GetCatGroup(ctx, viewA.ID); gNow.LastSyncedSeq != rec3.Seq {
		t.Fatalf("LastSyncedSeq after ensureTopic recovery = %d, want %d", gNow.LastSyncedSeq, rec3.Seq)
	}
	persistedMu.Lock()
	got3, ok3 := persistedSeqs[rec3.Seq]
	persistedMu.Unlock()
	if !ok3 || got3 != "消息三" {
		t.Fatalf("expected msg3 persisted after ensureTopic recovery, got ok=%v (%q)", ok3, got3)
	}

	// 3) WS push room_msg transient failure keeps cursor behind; next room_msg triggers gap catch-up replay.
	rec4, _, err := gmA.SendHumanMessage(ctx, viewA.ID, "推送消息四", nil)
	if err != nil {
		t.Fatalf("send msg4: %v", err)
	}
	rec5, _, err := gmA.SendHumanMessage(ctx, viewA.ID, "推送消息五", nil)
	if err != nil {
		t.Fatalf("send msg5: %v", err)
	}
	failOnIncoming.Store(true)
	raw4, _ := json.Marshal(rec4)
	gmB.handleRelayRoomEvent("room_msg", raw4)
	if gNow, _ := stB.GetCatGroup(ctx, viewA.ID); gNow.LastSyncedSeq != rec3.Seq {
		t.Fatalf("WS room_msg advanced cursor despite onIncoming failure: got %d, want %d", gNow.LastSyncedSeq, rec3.Seq)
	}
	failOnIncoming.Store(false)
	raw5, _ := json.Marshal(rec5)
	gmB.handleRelayRoomEvent("room_msg", raw5)
	if gNow, _ := stB.GetCatGroup(ctx, viewA.ID); gNow.LastSyncedSeq != rec5.Seq {
		t.Fatalf("WS room_msg catch-up cursor = %d, want %d", gNow.LastSyncedSeq, rec5.Seq)
	}
	persistedMu.Lock()
	got4, ok4 := persistedSeqs[rec4.Seq]
	got5, ok5 := persistedSeqs[rec5.Seq]
	persistedMu.Unlock()
	if !ok4 || got4 != "推送消息四" || !ok5 || got5 != "推送消息五" {
		t.Fatalf("expected msg4 & msg5 persisted via WS catch-up, got ok4=%v(%q) ok5=%v(%q)", ok4, got4, ok5, got5)
	}

	// 4) Permanent poison records (corrupt ciphertext + invalid JSON plaintext) must be skipped
	// so subsequent valid messages are never permanently blocked.
	gA, err := stA.GetCatGroup(ctx, viewA.ID)
	if err != nil {
		t.Fatal(err)
	}
	if err := gmA.doHubJSON(ctx, gA.HubURL, http.MethodPost, "/relay/rooms/"+url.PathEscape(gA.ID)+"/messages", map[string]any{
		"msgId": "gm_poison_bad_ct",
		"epoch": gA.Epoch,
		"ct":    "!!!not-valid-aead-ciphertext!!!",
	}, nil); err != nil {
		t.Fatalf("append corrupt ciphertext record: %v", err)
	}
	badJSONCt, err := SealGroupPayload(gA.RoomKeyB64, gA.ID, gA.Epoch, []byte("{not-valid-json"))
	if err != nil {
		t.Fatal(err)
	}
	if err := gmA.doHubJSON(ctx, gA.HubURL, http.MethodPost, "/relay/rooms/"+url.PathEscape(gA.ID)+"/messages", map[string]any{
		"msgId": "gm_poison_bad_json",
		"epoch": gA.Epoch,
		"ct":    badJSONCt,
	}, nil); err != nil {
		t.Fatalf("append invalid json record: %v", err)
	}
	rec6, _, err := gmA.SendHumanMessage(ctx, viewA.ID, "坏包之后的正常消息", nil)
	if err != nil {
		t.Fatalf("send msg6: %v", err)
	}

	if err := gmB.SyncAll(ctx); err != nil {
		t.Fatalf("SyncAll past poison records failed: %v", err)
	}
	if gNow, _ := stB.GetCatGroup(ctx, viewA.ID); gNow.LastSyncedSeq != rec6.Seq {
		t.Fatalf("LastSyncedSeq did not advance past poison records: got %d, want %d", gNow.LastSyncedSeq, rec6.Seq)
	}
	persistedMu.Lock()
	got6, ok6 := persistedSeqs[rec6.Seq]
	persistedMu.Unlock()
	if !ok6 || got6 != "坏包之后的正常消息" {
		t.Fatalf("expected valid msg6 after poison records to be persisted, got ok=%v (%q)", ok6, got6)
	}
}

func TestGroupChatOmitsSenderCatsAndAdaptiveSyncHandlesOversizedPage(t *testing.T) {
	t.Parallel()
	hub := relay.NewHub("", nil, "test-groups")
	if err := hub.EnableRooms(t.TempDir()); err != nil {
		t.Fatalf("enable rooms: %v", err)
	}
	defer hub.Close()
	hubSrv := httptest.NewServer(hub.Handler())
	defer hubSrv.Close()

	validPNG := makeTestPNGDataURL(t, 0)
	catsA := []store.CatGroupCat{{ID: "c1", Name: "阿橘", Avatar: validPNG, Adapter: "claude"}}
	catsB := []store.CatGroupCat{{ID: "c2", Name: "小蓝", Adapter: "codex"}}

	gmA, _, rmA, _, _ := setupTestGroupPeer(t, hubSrv.URL, "Alice", catsA)
	gmB, stB, rmB, recvB, muB := setupTestGroupPeer(t, hubSrv.URL, "Bob", catsB)
	trustedPubs := map[string]string{
		rmA.Identity().DeviceID(): relay.B64U(rmA.Identity().PublicBytes()),
		rmB.Identity().DeviceID(): relay.B64U(rmB.Identity().PublicBytes()),
	}
	lookupPub := func(deviceID string) (string, bool) {
		p, ok := trustedPubs[deviceID]
		return p, ok
	}
	gmA.SetFriendSignPubProvider(lookupPub)
	gmB.SetFriendSignPubProvider(lookupPub)
	ctx := context.Background()

	viewA, err := gmA.CreateGroup(ctx, "大图离线补齐测试", []string{"c1"}, []InviteTarget{{
		DeviceID:    rmB.Identity().DeviceID(),
		SignPub:     relay.B64U(rmB.Identity().PublicBytes()),
		DisplayName: "Bob",
		Cats:        catsB,
	}}, "")
	if err != nil {
		t.Fatalf("CreateGroup: %v", err)
	}
	if err := gmB.SyncAll(ctx); err != nil {
		t.Fatalf("initial SyncAll: %v", err)
	}

	// 1) Routine chat messages (human & cat) must omit SenderCats while preserving previously synced avatars.
	_, humanWire, err := gmA.SendHumanMessage(ctx, viewA.ID, "普通群消息", nil)
	if err != nil {
		t.Fatalf("SendHumanMessage: %v", err)
	}
	if len(humanWire.SenderCats) != 0 {
		t.Fatalf("expected SendHumanMessage chat frame to omit SenderCats, got %d", len(humanWire.SenderCats))
	}
	_, catWire, err := gmA.SendCatMessage(ctx, viewA.ID, "c1", "阿橘", "", "claude", "", "猫猫群回复", nil)
	if err != nil {
		t.Fatalf("SendCatMessage: %v", err)
	}
	if len(catWire.SenderCats) != 0 {
		t.Fatalf("expected SendCatMessage chat frame to omit SenderCats, got %d", len(catWire.SenderCats))
	}
	if err := gmB.SyncAll(ctx); err != nil {
		t.Fatalf("SyncAll after chat: %v", err)
	}
	members, err := stB.ListCatGroupMembers(ctx, viewA.ID)
	if err != nil {
		t.Fatalf("ListCatGroupMembers: %v", err)
	}
	foundAvatar := ""
	for _, mem := range members {
		if mem.DeviceID == rmA.Identity().DeviceID() && len(mem.Cats) > 0 {
			foundAvatar = mem.Cats[0].Avatar
		}
	}
	if foundAvatar != validPNG {
		t.Fatalf("expected peer cat avatar preserved after chat frames without SenderCats, got %q", foundAvatar)
	}

	// 2) Offline catch-up must halve pageLimit when a 200-message pull exceeds maxHubResponseBytes (4 MiB),
	// so large bursts (e.g. legacy peers sending big payloads) never deadlock sync.
	const burstCount = 40
	bigText := strings.Repeat("A", 90*1024) // ~120 KiB base64 ciphertext per record (<=128 KiB cap) -> ~4.8 MiB total > 4 MiB
	var lastSeq int64
	for i := 0; i < burstCount; i++ {
		rec, _, err := gmA.SendHumanMessage(ctx, viewA.ID, bigText, nil)
		if err != nil {
			t.Fatalf("send burst msg %d: %v", i, err)
		}
		lastSeq = rec.Seq
	}

	if err := gmB.SyncAll(ctx); err != nil {
		t.Fatalf("SyncAll on >4 MiB backlog failed (expected adaptive page halving): %v", err)
	}
	gB, err := stB.GetCatGroup(ctx, viewA.ID)
	if err != nil {
		t.Fatalf("GetCatGroup: %v", err)
	}
	if gB.LastSyncedSeq != lastSeq {
		t.Fatalf("LastSyncedSeq = %d, want %d", gB.LastSyncedSeq, lastSeq)
	}
	muB.Lock()
	gotBig := 0
	for _, ev := range *recvB {
		if ev.Wire.Kind == "chat" && len(ev.Wire.Text) == len(bigText) {
			gotBig++
		}
	}
	muB.Unlock()
	if gotBig != burstCount {
		t.Fatalf("received %d burst messages, want %d", gotBig, burstCount)
	}
}

func TestGroupDirectLANUnlimitedFileTransfer(t *testing.T) {
	t.Parallel()
	ctx := context.Background()

	hub := relay.NewHub("", nil, "test-group-lan-file")
	if err := hub.EnableRooms(t.TempDir()); err != nil {
		t.Fatalf("enable rooms: %v", err)
	}
	defer hub.Close()
	hubSrv := httptest.NewServer(hub.Handler())
	defer hubSrv.Close()

	catsA := []store.Agent{{ID: "c1", Name: "斑斑", DisplayName: "斑斑", Available: true}}
	catsB := []store.Agent{{ID: "c2", Name: "砚砚", DisplayName: "砚砚", Available: true}}
	rmA, fmA := setupTestHost(t, hubSrv.URL, "Alice", true, catsA)
	rmB, fmB := setupTestHost(t, hubSrv.URL, "Bob", true, catsB)
	connectFriendsPair(t, fmA, fmB, rmA, rmB)

	bAddr := fmt.Sprintf("127.0.0.1:%d", fmB.Snapshot(ctx).EffectivePort)
	manualLAN := []string{bAddr}
	if _, err := fmA.UpdateFriendFields(ctx, rmB.Identity().DeviceID(), nil, &manualLAN, nil, nil, nil); err != nil {
		t.Fatal(err)
	}

	makeGroupPeer := func(rm *relay.Manager, fm *Manager, name string) (*GroupManager, *store.Store) {
		st, err := store.Open(filepath.Join(t.TempDir(), "clowder.db"))
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = st.Close() })
		gm := NewGroupManager(st, rm, filepath.Join(t.TempDir(), "att"))
		gm.SetProviders(
			func(context.Context) (string, string, []store.CatGroupCat, error) { return name, "", nil, nil },
			func(devID string) bool { _, ok := fm.GetFriend(devID); return ok },
			func(ctx context.Context, groupID, title string) (store.Topic, error) {
				key := store.GroupTopicExternalKey(groupID)
				if existing, err := st.GetTopicByExternalKey(ctx, key); err == nil && existing.ID != "" {
					return existing, nil
				}
				return st.CreateTopic(ctx, store.Topic{Title: title, ExternalKey: key, Status: store.TopicIdle}, nil)
			},
			nil, nil,
			func(context.Context, IncomingMessageEvent) error { return nil },
		)
		gm.SetFriendSignPubProvider(func(devID string) (string, bool) {
			f, ok := fm.GetFriend(devID)
			return f.SignPub, ok
		})
		gm.AttachLANManager(fm)
		t.Cleanup(gm.Close)
		return gm, st
	}

	gmA, _ := makeGroupPeer(rmA, fmA, "Alice")
	gmB, _ := makeGroupPeer(rmB, fmB, "Bob")

	viewA, err := gmA.CreateGroup(ctx, "1v1 好友对话", nil, []InviteTarget{{
		DeviceID:    rmB.Identity().DeviceID(),
		SignPub:     relay.B64U(rmB.Identity().PublicBytes()),
		DisplayName: "Bob",
	}}, "")
	if err != nil {
		t.Fatalf("CreateGroup: %v", err)
	}
	if err := gmB.SyncAll(ctx); err != nil {
		t.Fatalf("gmB SyncAll: %v", err)
	}

	// 1) 25 MiB (> 20 MiB relay cap) streams directly over LAN into Bob's local group cache.
	const overRelaySize = relay.DefaultMaxRoomFileBytes + 5<<20
	bigPath := filepath.Join(t.TempDir(), "video25m.bin")
	if err := os.WriteFile(bigPath, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Truncate(bigPath, overRelaySize); err != nil {
		t.Fatal(err)
	}
	ref, err := gmA.UploadGroupFile(ctx, viewA.ID, bigPath, "video25m.bin", "application/octet-stream")
	if err != nil {
		t.Fatalf("25 MiB group LAN upload failed: %v", err)
	}
	if ref.Transport != PeerFileTransportLAN || ref.Size != overRelaySize {
		t.Fatalf("unexpected ref: %+v", ref)
	}
	if _, _, err := gmA.SendHumanMessage(ctx, viewA.ID, "大文件直传", []GroupFileRef{ref}); err != nil {
		t.Fatalf("SendHumanMessage: %v", err)
	}
	if err := gmB.SyncAll(ctx); err != nil {
		t.Fatalf("gmB SyncAll after send: %v", err)
	}
	attB, err := gmB.DownloadGroupFile(ctx, viewA.ID, ref.FileID)
	if err != nil {
		t.Fatalf("Bob DownloadGroupFile (expected instant local cache hit): %v", err)
	}
	if attB.Size != overRelaySize {
		t.Fatalf("Bob file size = %d, want %d", attB.Size, overRelaySize)
	}
	attA, err := gmA.DownloadGroupFile(ctx, viewA.ID, ref.FileID)
	if err != nil || attA.Size != overRelaySize {
		t.Fatalf("Alice DownloadGroupFile (expected local sender cache hit): att=%+v err=%v", attA, err)
	}

	// 2) When LAN is unreachable, >20 MiB must fail cleanly with ErrDirectLANRequired (never hit relay).
	noLAN := []string{}
	if _, err := fmA.UpdateFriendFields(ctx, rmB.Identity().DeviceID(), nil, &noLAN, nil, nil, nil); err != nil {
		t.Fatal(err)
	}
	if _, err := gmA.UploadGroupFile(ctx, viewA.ID, bigPath, "video25m.bin", "application/octet-stream"); !errors.Is(err, ErrDirectLANRequired) {
		t.Fatalf("expected ErrDirectLANRequired without LAN, got %v", err)
	}

	// 3) A friend who is NOT a member of this group must be rejected when pushing group files over LAN.
	rmC, fmC := setupTestHost(t, hubSrv.URL, "Charlie", true, catsA)
	connectFriendsPair(t, fmC, fmB, rmC, rmB)
	connectFriendsPair(t, fmA, fmC, rmA, rmC)
	if _, err := fmC.UpdateFriendFields(ctx, rmB.Identity().DeviceID(), nil, &manualLAN, nil, nil, nil); err != nil {
		t.Fatal(err)
	}
	smallPath := filepath.Join(t.TempDir(), "evil.txt")
	_ = os.WriteFile(smallPath, []byte("uninvited"), 0o600)
	if _, err := fmC.PushGroupFileOverLAN(ctx, []string{rmB.Identity().DeviceID()}, viewA.ID, "gl_uninvited", smallPath, "evil.txt", ""); err == nil {
		t.Fatal("expected non-member friend group LAN file push to be rejected")
	}

	// 4) Member roster change after approval must abort UploadGroupFile BEFORE pushing bytes over LAN.
	cAddr := fmt.Sprintf("127.0.0.1:%d", fmC.Snapshot(ctx).EffectivePort)
	manualLANC := []string{cAddr}
	if _, err := fmA.UpdateFriendFields(ctx, rmB.Identity().DeviceID(), nil, &manualLAN, nil, nil, nil); err != nil {
		t.Fatal(err)
	}
	if _, err := fmA.UpdateFriendFields(ctx, rmC.Identity().DeviceID(), nil, &manualLANC, nil, nil, nil); err != nil {
		t.Fatal(err)
	}
	gmC, _ := makeGroupPeer(rmC, fmC, "Charlie")
	if err := gmA.InviteMember(ctx, viewA.ID, InviteTarget{
		DeviceID:    rmC.Identity().DeviceID(),
		SignPub:     relay.B64U(rmC.Identity().PublicBytes()),
		DisplayName: "Charlie",
	}); err != nil {
		t.Fatalf("InviteMember Charlie: %v", err)
	}
	if err := gmC.SyncAll(ctx); err != nil {
		t.Fatalf("gmC SyncAll: %v", err)
	}
	secretPath := filepath.Join(t.TempDir(), "approved-only-bob.bin")
	_ = os.WriteFile(secretPath, bytes.Repeat([]byte("S"), 4096), 0o600)
	if _, err := gmA.UploadGroupFile(ctx, viewA.ID, secretPath, "approved-only-bob.bin", "application/octet-stream", rmA.Identity().DeviceID(), rmB.Identity().DeviceID()); !errors.Is(err, relay.ErrRoomMembersChanged) {
		t.Fatalf("expected ErrRoomMembersChanged when Charlie joined outside allowedMembers, got %v", err)
	}
	// Verify Charlie received ZERO files into its group attachment cache.
	if matches, _ := filepath.Glob(filepath.Join(gmC.attachmentsDir, "*", "gf_*")); len(matches) != 0 {
		t.Fatalf("Charlie unexpectedly received LAN-pushed file despite ErrRoomMembersChanged: %v", matches)
	}
}

func TestGroupHumanMentionsAndQuoteWireCompat(t *testing.T) {
	t.Parallel()
	members := []store.CatGroupMember{
		{
			DeviceID:    "dev_a",
			DisplayName: "刘政东",
			Cats: []store.CatGroupCat{
				{ID: "banban", Name: "斑斑"},
				{ID: "xiaohei", Name: "小黑"},
			},
		},
		{
			DeviceID:    "dev_b",
			DisplayName: "小黑",
			Cats:        []store.CatGroupCat{{ID: "xiaoju", Name: "小橘"}},
		},
		{
			DeviceID:    "dev_c",
			DisplayName: "Bob Jones",
		},
	}

	// 1. Human mention, @所有人, spaced human, and collision: bare @小黑 resolves ONLY to human dev_b,
	// while @刘政东/小黑 resolves ONLY to dev_a's cat without matching human @刘政东.
	mentions := ParseGroupMentionsForRoom("@小黑 @刘政东/小黑 @Bob-Jones @所有人 看下", members, false)
	if !IsHumanMentioned(mentions, "dev_b", false) {
		t.Fatalf("expected human dev_b to be mentioned: %+v", mentions)
	}
	if !IsHumanMentioned(mentions, "dev_c", false) {
		t.Fatalf("expected spaced human dev_c to be mentioned: %+v", mentions)
	}
	if IsHumanMentioned(mentions, "dev_a", false) {
		t.Fatalf("@刘政东/小黑 must NOT falsely mention human dev_a: %+v", mentions)
	}
	if !IsHumanMentioned(mentions, "dev_a", true) {
		t.Fatalf("expected @所有人 to match dev_a when includeAll=true: %+v", mentions)
	}
	var catHits []GroupMention
	for _, mn := range mentions {
		if mn.Kind == "" || mn.Kind == GroupMentionKindCat {
			catHits = append(catHits, mn)
		}
	}
	if len(catHits) != 1 || catHits[0].DeviceID != "dev_a" || catHits[0].CatID != "xiaohei" {
		t.Fatalf("expected only dev_a/xiaohei cat mention, got %+v", catHits)
	}

	// 2. Direct 1:1 chat disables @所有人/@all AND reserves broadcast keywords so a cat named
	//    "所有人" cannot be woken by bare @所有人 (only qualified @Owner/所有人 matches it).
	directMembers := []store.CatGroupMember{
		members[0],
		{DeviceID: "dev_b", DisplayName: "Lee", Cats: []store.CatGroupCat{{ID: "kitty", Name: "所有人"}}},
	}
	directMentions := ParseGroupMentionsForRoom("@所有人 @all ping", directMembers, true)
	if IsHumanMentioned(directMentions, "dev_a", true) || len(directMentions) != 0 {
		t.Fatalf("expected 1:1 direct chat to ignore bare @all/@所有人 even for cat named 所有人, got %+v", directMentions)
	}
	qualifiedDirect := ParseGroupMentionsForRoom("@Lee/所有人 ping", directMembers, true)
	if len(qualifiedDirect) != 1 || qualifiedDirect[0].CatID != "kitty" {
		t.Fatalf("expected qualified @Lee/所有人 to match cat in 1:1 direct chat, got %+v", qualifiedDirect)
	}

	// 3. Wire quote strips local MessageID and preserves v2 E2EE signature verification.
	id, err := relay.GenerateIdentityKey()
	if err != nil {
		t.Fatal(err)
	}
	wire := WireMessage{
		Version:    1,
		Kind:       "chat",
		SenderKind: "human",
		SenderName: "刘政东",
		Text:       "赞同这个方案",
		Mentions:   mentions,
		Quote: store.StripLocalQuoteID(&store.MessageQuote{
			MessageID:      "local-secret-uuid",
			GroupMsgID:     "gm_orig_1",
			Seq:            7,
			SenderKind:     "human",
			SenderDeviceID: "dev_b",
			SenderName:     "小黑",
			Snippet:        "原消息摘要",
		}),
	}
	signed, err := SignGroupWireMessage(id, "rg_q", 1, "gm_reply_2", wire)
	if err != nil {
		t.Fatalf("SignGroupWireMessage: %v", err)
	}
	_, _, opened, err := OpenGroupWirePayload("rg_q", 1, "gm_reply_2", signed, "", "", func(devID string) ([]byte, bool) {
		if devID == id.DeviceID() {
			return id.PublicBytes(), true
		}
		return nil, false
	})
	if err != nil {
		t.Fatalf("OpenGroupWirePayload: %v", err)
	}
	if opened.Quote == nil || opened.Quote.MessageID != "" || opened.Quote.GroupMsgID != "gm_orig_1" || opened.Quote.Seq != 7 {
		t.Fatalf("unexpected roundtripped wire quote: %+v", opened.Quote)
	}
}

func TestGroupViewAlwaysSerializesIsDirectFalse(t *testing.T) {
	t.Parallel()
	raw, err := json.Marshal(GroupView{ID: "g-1", Name: "读书会 的好友对话", IsDirect: false})
	if err != nil {
		t.Fatalf("marshal GroupView: %v", err)
	}
	if !strings.Contains(string(raw), `"isDirect":false`) {
		t.Fatalf("expected explicit isDirect:false in JSON so named groups never fall back to direct-chat heuristics, got %s", raw)
	}
}
