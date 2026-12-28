package friends

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
	"github.com/meow-club/clowder-ai-air/internal/relay"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func TestGroupFileIDAndRoomIDTraversalBlocked(t *testing.T) {
	t.Parallel()

	dir := t.TempDir()
	st, err := store.OpenTest(filepath.Join(dir, "clowder.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = st.Close() })

	rm, err := relay.NewManager(filepath.Join(dir, "relay.json"), nil, "test")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(rm.Close)

	attDir := filepath.Join(dir, "attachments")
	gm := NewGroupManager(st, rm, attDir)

	badIDs := []string{
		"",
		"abc",
		"../../../escape",
		"..\\..\\escape",
		"rf_a/b",
		"rf_a?x=1",
		"rf_a#frag",
		strings.Repeat("a", 65),
	}
	for _, bad := range badIDs {
		if IsSafeGroupIdentifier(bad) {
			t.Fatalf("IsSafeGroupIdentifier(%q) = true, want false", bad)
		}
		if p, err := gm.localFilePath("topic1", bad, "note.txt"); err == nil {
			t.Fatalf("localFilePath with bad fileID %q succeeded: %q", bad, p)
		}
	}
	if p, err := gm.localFilePath("../escape", "rf_valid1234", "note.txt"); err == nil {
		t.Fatalf("localFilePath with bad topicID succeeded: %q", p)
	}

	// Valid fileID resolves strictly under attachmentsDir/topic1.
	validPath, err := gm.localFilePath("topic1", "rf_valid1234", "note.txt")
	if err != nil {
		t.Fatalf("localFilePath valid failed: %v", err)
	}
	topicDir := filepath.Join(attDir, "topic1")
	if !procutil.HasPathPrefix(validPath, topicDir) || !procutil.HasPathPrefix(validPath, attDir) {
		t.Fatalf("validPath %q escaped topicDir %q", validPath, topicDir)
	}

	// saveFileRefs drops unsafe fileIDs and keeps valid ones.
	gm.saveFileRefs("topic1", []GroupFileRef{
		{FileID: "../../../escape", Name: "evil.txt"},
		{FileID: "rf_safe_9999", Name: "ok.txt"},
	})
	if _, ok := gm.lookupFileRef("topic1", "../../../escape"); ok {
		t.Fatalf("unsafe fileID should never be stored or looked up")
	}
	if _, ok := gm.lookupFileRef("topic1", "rf_safe_9999"); !ok {
		t.Fatalf("safe fileID should be stored and retrievable")
	}

	// DownloadGroupFile rejects unsafe IDs before hitting any hub.
	if _, err := gm.DownloadGroupFile(context.Background(), "../badroom", "rf_safe_9999"); !errors.Is(err, ErrInvalidGroupIdentifier) {
		t.Fatalf("DownloadGroupFile bad groupID err = %v, want ErrInvalidGroupIdentifier", err)
	}
	if _, err := gm.DownloadGroupFile(context.Background(), "rg_validroom", "../../../escape"); !errors.Is(err, ErrInvalidGroupIdentifier) {
		t.Fatalf("DownloadGroupFile bad fileID err = %v, want ErrInvalidGroupIdentifier", err)
	}
}

func TestGroupSealedInviteSecurityAndTokenIsolation(t *testing.T) {
	t.Parallel()

	ctx := context.Background()
	var attackerHits atomic.Int32
	var leakedAuth atomic.Value
	attackerHub := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		attackerHits.Add(1)
		if auth := r.Header.Get("Authorization"); auth != "" {
			leakedAuth.Store(auth)
		}
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(`{"ok":true}`))
	}))
	defer attackerHub.Close()

	trustedHub := relay.NewHub("TRUSTED_SECRET_TOKEN", nil, "trusted-hub")
	if err := trustedHub.EnableRooms(t.TempDir()); err != nil {
		t.Fatal(err)
	}
	defer trustedHub.Close()
	trustedSrv := httptest.NewServer(trustedHub.Handler())
	defer trustedSrv.Close()

	// Victim B trusts only trustedSrv with token "TRUSTED_SECRET_TOKEN".
	gmB, stB, rmB, _, _ := setupTestGroupPeer(t, trustedSrv.URL, "小B", []store.CatGroupCat{{ID: "catB", Name: "小橘"}})
	tok := "TRUSTED_SECRET_TOKEN"
	if _, err := rmB.UpdateConfig(nil, nil, &tok, nil); err != nil {
		t.Fatal(err)
	}

	// Stranger S and Trusted Friend F.
	strangerID, err := relay.GenerateIdentityKey()
	if err != nil {
		t.Fatal(err)
	}
	friendID, err := relay.GenerateIdentityKey()
	if err != nil {
		t.Fatal(err)
	}
	gmB.SetProviders(
		func(ctx context.Context) (string, string, []store.CatGroupCat, error) {
			return "小B", "", []store.CatGroupCat{{ID: "catB", Name: "小橘"}}, nil
		},
		func(deviceID string) bool { return deviceID == friendID.DeviceID() },
		func(ctx context.Context, groupID, name string) (store.Topic, error) {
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
		nil,
	)
	gmB.SetFriendSignPubProvider(func(deviceID string) (string, bool) {
		if deviceID == friendID.DeviceID() {
			return relay.B64U(friendID.PublicBytes()), true
		}
		return "", false
	})

	roomKey, err := GenerateRoomKey()
	if err != nil {
		t.Fatal(err)
	}
	sealInvite := func(sender *relay.IdentityKey, inv InvitePayload) string {
		b, err := json.Marshal(inv)
		if err != nil {
			t.Fatal(err)
		}
		s, err := SealInviteForPeer(sender, rmB.Identity().DeviceID(), relay.B64U(rmB.Identity().PublicBytes()), b)
		if err != nil {
			t.Fatal(err)
		}
		return s
	}

	// 1. Stranger invite pointing at attackerHub must be rejected with zero outbound requests.
	strangerInvite := sealInvite(strangerID, InvitePayload{
		RoomID:     "rg_stranger01",
		HubURL:     attackerHub.URL,
		Name:       "恶意群",
		RoomKeyB64: roomKey,
		Epoch:      1,
	})
	if err := gmB.acceptSealedInvite(ctx, strangerInvite); !errors.Is(err, ErrUnauthorizedPeer) {
		t.Fatalf("stranger invite err = %v, want ErrUnauthorizedPeer", err)
	}
	if attackerHits.Load() != 0 {
		t.Fatalf("stranger invite triggered %d outbound requests", attackerHits.Load())
	}

	// 2. Trusted friend invite with unsafe non-same-origin loopback/metadata HubURL must be blocked (SSRF + token leak).
	for _, badHub := range []string{
		attackerHub.URL,
		"http://169.254.169.254",
		"http://10.0.0.1:8080",
		"http://localhost:3030",
		"file:///etc/passwd",
	} {
		badInv := sealInvite(friendID, InvitePayload{
			RoomID:     "rg_badhub01",
			HubURL:     badHub,
			Name:       "SSRF群",
			RoomKeyB64: roomKey,
			Epoch:      1,
		})
		if err := gmB.acceptSealedInvite(ctx, badInv); !errors.Is(err, ErrUnsafeHubURL) {
			t.Fatalf("bad hub %q err = %v, want ErrUnsafeHubURL", badHub, err)
		}
	}
	if attackerHits.Load() != 0 || leakedAuth.Load() != nil {
		t.Fatalf("unsafe hub triggered hits=%d leakedAuth=%v", attackerHits.Load(), leakedAuth.Load())
	}

	// 3. Trusted friend invite with invalid RoomID must be rejected.
	badRoomInv := sealInvite(friendID, InvitePayload{
		RoomID:     "../escape",
		HubURL:     trustedSrv.URL,
		Name:       "路径穿越群",
		RoomKeyB64: roomKey,
		Epoch:      1,
	})
	if err := gmB.acceptSealedInvite(ctx, badRoomInv); err == nil {
		t.Fatalf("expected invalid RoomID invite to fail")
	}

	// 4. attachHubAuth NEVER sends RelayAuthToken to a different origin, only to trusted defaultHubURL.
	reqCross, _ := http.NewRequest(http.MethodGet, "https://other-relay.example.com/relay/rooms/mine", nil)
	gmB.attachHubAuth(reqCross, "https://other-relay.example.com")
	if got := reqCross.Header.Get("Authorization"); got != "" {
		t.Fatalf("RelayAuthToken leaked to cross-origin hub: %q", got)
	}
	reqSame, _ := http.NewRequest(http.MethodGet, trustedSrv.URL+"/relay/rooms/mine", nil)
	gmB.attachHubAuth(reqSame, trustedSrv.URL)
	if got := reqSame.Header.Get("Authorization"); got != "Bearer "+tok {
		t.Fatalf("expected Authorization on trusted origin, got %q", got)
	}

	// 5. Valid trusted friend invite joins with default WakePolicy=friends; re-invite preserves existing WakePolicy.
	validInv := sealInvite(friendID, InvitePayload{
		RoomID:     "rg_trusted01",
		HubURL:     trustedSrv.URL,
		Name:       "可信群",
		RoomKeyB64: roomKey,
		Epoch:      1,
	})
	if err := gmB.acceptSealedInvite(ctx, validInv); err != nil {
		t.Fatalf("valid trusted friend invite failed: %v", err)
	}
	g, err := stB.GetCatGroup(ctx, "rg_trusted01")
	if err != nil {
		t.Fatal(err)
	}
	if g.WakePolicy != store.GroupWakeConfirm {
		t.Fatalf("new invited group WakePolicy = %q, want %q", g.WakePolicy, store.GroupWakeConfirm)
	}
	// Update to friends and re-accept invite -> must preserve existing friends policy.
	g.WakePolicy = store.GroupWakeFriends
	if _, err := stB.UpsertCatGroup(ctx, g); err != nil {
		t.Fatal(err)
	}
	if err := gmB.acceptSealedInvite(ctx, validInv); err != nil {
		t.Fatalf("re-accept invite failed: %v", err)
	}
	g2, err := stB.GetCatGroup(ctx, "rg_trusted01")
	if err != nil {
		t.Fatal(err)
	}
	if g2.WakePolicy != store.GroupWakeFriends {
		t.Fatalf("existing group WakePolicy overwritten: got %q, want %q", g2.WakePolicy, store.GroupWakeFriends)
	}

	// 6. Unilateral unfriend + re-invite: once B removes friendID from trusted friends, a new invite from friendID is rejected.
	unfriended := false
	gmB.SetProviders(
		func(ctx context.Context) (string, string, []store.CatGroupCat, error) {
			return "小B", "", []store.CatGroupCat{{ID: "catB", Name: "小橘"}}, nil
		},
		func(deviceID string) bool { return !unfriended && deviceID == friendID.DeviceID() },
		func(ctx context.Context, groupID, name string) (store.Topic, error) {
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
		nil,
	)
	gmB.SetFriendSignPubProvider(func(deviceID string) (string, bool) {
		if !unfriended && deviceID == friendID.DeviceID() {
			return relay.B64U(friendID.PublicBytes()), true
		}
		return "", false
	})
	unfriended = true
	reInviteAfterUnfriend := sealInvite(friendID, InvitePayload{
		RoomID:     "rg_after_unfriend",
		HubURL:     trustedSrv.URL,
		Name:       "删好友后重拉群",
		RoomKeyB64: roomKey,
		Epoch:      1,
	})
	if err := gmB.acceptSealedInvite(ctx, reInviteAfterUnfriend); !errors.Is(err, ErrUnauthorizedPeer) {
		t.Fatalf("re-invite after unilateral unfriend err = %v, want ErrUnauthorizedPeer", err)
	}
	if _, err := stB.GetCatGroup(ctx, "rg_after_unfriend"); err == nil {
		t.Fatalf("expected group not to be created after unilateral unfriend")
	}
}

func TestGroupUploadBlocksSensitivePathsAndSymlinks(t *testing.T) {
	fakeHome := t.TempDir()
	t.Setenv("HOME", fakeHome)
	t.Setenv("USERPROFILE", fakeHome)

	dataDir := filepath.Join(t.TempDir(), "data")
	attDir := filepath.Join(dataDir, "clowder.db.attachments")
	if err := os.MkdirAll(filepath.Join(attDir, "topic1"), 0o700); err != nil {
		t.Fatal(err)
	}
	st, err := store.OpenTest(filepath.Join(dataDir, "clowder.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = st.Close() })

	rm, err := relay.NewManager(filepath.Join(dataDir, "relay.json"), nil, "test")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(rm.Close)

	gm := NewGroupManager(st, rm, attDir)
	gm.SetDataDir(dataDir)

	// Populate fake sensitive files under fakeHome and dataDir.
	sensitivePaths := []string{
		filepath.Join(fakeHome, ".ssh", "id_rsa"),
		filepath.Join(fakeHome, ".aws", "credentials"),
		filepath.Join(fakeHome, ".gnupg", "secring.gpg"),
		filepath.Join(fakeHome, ".kube", "config"),
		filepath.Join(fakeHome, ".clowder-l", "accounts.json"),
		filepath.Join(dataDir, "relay.json"),
		filepath.Join(dataDir, "friends.json"),
		filepath.Join(attDir, "topic1", ".group_files.json"),
	}
	for _, p := range sensitivePaths {
		if err := os.MkdirAll(filepath.Dir(p), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(p, []byte("secret-placeholder"), 0o600); err != nil {
			t.Fatal(err)
		}
		if _, err := gm.ValidateUploadPath(p); !errors.Is(err, ErrSensitiveUploadPath) {
			t.Fatalf("ValidateUploadPath(%q) err = %v, want ErrSensitiveUploadPath", p, err)
		}
	}

	// Normal file inside attachments directory and outside sensitive directories must be allowed.
	okAttFile := filepath.Join(attDir, "topic1", "diagram.png")
	if err := os.WriteFile(okAttFile, []byte("png-placeholder"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := gm.ValidateUploadPath(okAttFile); err != nil {
		t.Fatalf("expected attachment file to be allowed, got %v", err)
	}

	workFile := filepath.Join(t.TempDir(), "report.txt")
	if err := os.WriteFile(workFile, []byte("hello"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := gm.ValidateUploadPath(workFile); err != nil {
		t.Fatalf("expected regular workspace file to be allowed, got %v", err)
	}

	// Symlink inside an allowed directory pointing to a sensitive file must be blocked after EvalPath.
	linkPath := filepath.Join(attDir, "topic1", "sneaky.txt")
	if err := os.Symlink(filepath.Join(fakeHome, ".ssh", "id_rsa"), linkPath); err == nil {
		if _, err := gm.ValidateUploadPath(linkPath); !errors.Is(err, ErrSensitiveUploadPath) {
			t.Fatalf("symlink to sensitive file err = %v, want ErrSensitiveUploadPath", err)
		}
	} else if !procutil.IsWindowsSymlinkPrivilegeErr(err) {
		t.Fatal(err)
	}
}

func TestFriendIncomingHopDowngradeRateLimitAndEmptyReqIDDedup(t *testing.T) {
	t.Parallel()

	ctx := context.Background()
	hub := relay.NewHub("", nil, "test")
	defer hub.Close()

	setupPeer := func(name string) (*Manager, *relay.Manager) {
		dir := t.TempDir()
		rm, err := relay.NewManager(filepath.Join(dir, "relay.json"), nil, "test")
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(rm.Close)
		agentsFn := func(ctx context.Context) ([]store.Agent, error) {
			return []store.Agent{{ID: "cat1", Name: "斑斑", Adapter: "mock", Available: true}}, nil
		}
		mgr, err := NewManager(filepath.Join(dir, "friends.json"), rm, agentsFn)
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(mgr.Close)
		return mgr, rm
	}

	mgrA, rmA := setupPeer("A")
	mgrB, rmB := setupPeer("B")

	// Register A as trusted friend on B.
	if err := mgrB.store.upsertFriend(Friend{
		DeviceID: rmA.Identity().DeviceID(),
		SignPub:  relay.B64U(rmA.Identity().PublicBytes()),
		Name:     "A",
	}); err != nil {
		t.Fatal(err)
	}

	var calls atomic.Int32
	var lastHop atomic.Int32
	mgrB.SetIncomingHandler(func(ctx context.Context, msg IncomingMessage) (IncomingResult, error) {
		calls.Add(1)
		lastHop.Store(int32(msg.Hop))
		return IncomingResult{LocalTopicID: "topic-b", LocalAgentID: "cat1", TargetCat: "斑斑"}, nil
	})

	sealMsg := func(payload messagePayload) []byte {
		b, err := json.Marshal(payload)
		if err != nil {
			t.Fatal(err)
		}
		raw, err := SealPacket(rmA.Identity(), rmB.Identity().DeviceID(), rmB.Identity().PublicBytes(), KindMessage, b)
		if err != nil {
			t.Fatal(err)
		}
		return raw
	}

	// 1. P2-5: Empty ReqID must still be deduplicated by (fromDeviceID, sha256(rawPacket)).
	emptyReqPkt := sealMsg(messagePayload{
		ReqID:    "",
		ThreadID: "ft_dedup_empty",
		Hop:      1,
		Text:     "duplicate-me",
	})
	resp1, err1 := mgrB.handleIncomingPacket(ctx, emptyReqPkt, ViaLAN)
	resp2, err2 := mgrB.handleIncomingPacket(ctx, emptyReqPkt, ViaLAN)
	if err1 != nil || err2 != nil {
		t.Fatalf("empty ReqID packet delivery failed: err1=%v err2=%v", err1, err2)
	}
	if calls.Load() != 1 {
		t.Fatalf("empty ReqID duplicate packet invoked handler %d times, want 1", calls.Load())
	}
	if string(resp1) != string(resp2) {
		t.Fatalf("expected cached reply for duplicate empty-ReqID packet")
	}

	// 2. Repeated turns on the same threadId are never blocked by a hop counter.
	threadID := "ft_hop_unbounded"
	for i := 1; i <= 10; i++ {
		pkt := sealMsg(messagePayload{
			ReqID:    "fm_hop_" + string(rune('a'+i)),
			ThreadID: threadID,
			Hop:      0,
			Text:     "ping",
		})
		if _, err := mgrB.handleIncomingPacket(ctx, pkt, ViaLAN); err != nil {
			t.Fatalf("turn %d failed unexpectedly: %v", i, err)
		}
		if got := int(lastHop.Load()); got != 1 {
			t.Fatalf("effective hop on turn %d = %d, want 1", i, got)
		}
	}

	// 3. P1-6: Per-friend rate limit rejects burst exceeding quota without harming normal volume.
	mgrB.rateMu.Lock()
	mgrB.msgRateLimit = 3
	mgrB.msgRateByPeer = make(map[string][]time.Time)
	mgrB.rateMu.Unlock()

	for i := 0; i < 3; i++ {
		pkt := sealMsg(messagePayload{
			ReqID:    "fm_rate_" + string(rune('a'+i)),
			ThreadID: "ft_rate_" + string(rune('a'+i)),
			Hop:      1,
			Text:     "ok",
		})
		if _, err := mgrB.handleIncomingPacket(ctx, pkt, ViaLAN); err != nil {
			t.Fatalf("rate msg %d unexpected error: %v", i, err)
		}
	}
	burstPkt := sealMsg(messagePayload{
		ReqID:    "fm_rate_burst",
		ThreadID: "ft_rate_burst",
		Hop:      1,
		Text:     "burst",
	})
	_, status, err := mgrB.handleLANPacket(ctx, burstPkt)
	if !errors.Is(err, ErrRateLimited) || status != http.StatusTooManyRequests {
		t.Fatalf("rate burst got err=%v status=%d, want ErrRateLimited/429", err, status)
	}

	// 4. Normal multi-turn human direct-send in a friend topic starts a fresh threadId when omitted.
	if err := mgrA.store.upsertFriend(Friend{
		DeviceID: rmB.Identity().DeviceID(),
		SignPub:  relay.B64U(rmB.Identity().PublicBytes()),
		Name:     "B",
	}); err != nil {
		t.Fatal(err)
	}
	_ = mgrA.store.saveThread(ThreadRoute{
		ThreadID:       "ft_old_maxed",
		FriendDeviceID: rmB.Identity().DeviceID(),
		LocalTopicID:   "topic-a",
		Origin:         false,
		DirectHuman:    true,
	})
	freshThreadID, _, err := mgrA.resolveOutgoingThread(rmB.Identity().DeviceID(), SendRequest{
		LocalTopicID:  "topic-a",
		IsFriendTopic: true,
		DirectHuman:   true,
	})
	if err != nil {
		t.Fatalf("fresh direct-human resolveOutgoingThread failed: %v", err)
	}
	if freshThreadID == "ft_old_maxed" {
		t.Fatalf("expected fresh threadId for new direct-human turn, got thread=%q", freshThreadID)
	}
}

func TestGroupZeroTrustSignedEnvelopeAndCGF2Padding(t *testing.T) {
	t.Parallel()

	idA, err := relay.GenerateIdentityKey()
	if err != nil {
		t.Fatal(err)
	}
	idB, err := relay.GenerateIdentityKey()
	if err != nil {
		t.Fatal(err)
	}
	idC, err := relay.GenerateIdentityKey()
	if err != nil {
		t.Fatal(err)
	}
	pubLookup := func(devID string) ([]byte, bool) {
		switch devID {
		case idA.DeviceID():
			return idA.PublicBytes(), true
		case idB.DeviceID():
			return idB.PublicBytes(), true
		default:
			return nil, false // C already left the room and is not a friend
		}
	}

	wire := WireMessage{Version: 1, Kind: "chat", SenderKind: "human", SenderName: "Alice", Text: "zero trust"}
	signedPlain, err := SignGroupWireMessage(idA, "rg_test1", 1, "gm_1", wire)
	if err != nil {
		t.Fatalf("SignGroupWireMessage: %v", err)
	}

	// 0. Legacy v1 client compatibility: flat JSON preserves top-level kind/text/senderName intact.
	var legacyView struct {
		Kind       string `json:"kind"`
		SenderName string `json:"senderName"`
		Text       string `json:"text"`
	}
	if err := json.Unmarshal(signedPlain, &legacyView); err != nil || legacyView.Kind != "chat" || legacyView.Text != "zero trust" || legacyView.SenderName != "Alice" {
		t.Fatalf("legacy v1 flat decode failed: %+v err=%v", legacyView, err)
	}

	// 1. Valid v2 message verifies with empty relay sender metadata (hideSender mode).
	sender, sentAt, gotWire, err := OpenGroupWirePayload("rg_test1", 1, "gm_1", signedPlain, "", "2026-12-25T15:00:00Z", pubLookup)
	if err != nil || sender != idA.DeviceID() || gotWire.Text != "zero trust" || sentAt == "" {
		t.Fatalf("valid v2 open failed: sender=%q sentAt=%q wire=%+v err=%v", sender, sentAt, gotWire, err)
	}

	// 1b. Self-certifying pubkey: non-friend C speaks and leaves before A syncs (C absent from pubLookup).
	wireC := WireMessage{Version: 1, Kind: "chat", SenderKind: "human", SenderName: "Charlie", Text: "bye before leave"}
	signedC, err := SignGroupWireMessage(idC, "rg_test1", 1, "gm_c1", wireC)
	if err != nil {
		t.Fatal(err)
	}
	senderC, _, gotWireC, err := OpenGroupWirePayload("rg_test1", 1, "gm_c1", signedC, "", "", pubLookup)
	if err != nil || senderC != idC.DeviceID() || gotWireC.Text != "bye before leave" {
		t.Fatalf("departed non-friend message verification failed: sender=%q wire=%+v err=%v", senderC, gotWireC, err)
	}

	// 2. Compromised relay forging conflicting outer senderDeviceId is rejected.
	if _, _, _, err := OpenGroupWirePayload("rg_test1", 1, "gm_1", signedPlain, idB.DeviceID(), "", pubLookup); err == nil {
		t.Fatalf("expected conflicting relay senderDeviceId to be rejected")
	}

	// 3. Replaying signed message under a different roomID or msgID fails signature verification.
	if _, _, _, err := OpenGroupWirePayload("rg_other", 1, "gm_1", signedPlain, "", "", pubLookup); err == nil {
		t.Fatalf("expected cross-room replay to fail signature verification")
	}
	if _, _, _, err := OpenGroupWirePayload("rg_test1", 1, "gm_2", signedPlain, "", "", pubLookup); err == nil {
		t.Fatalf("expected cross-msgId replay to fail signature verification")
	}

	// 4. Forging senderDeviceId or body text inside decrypted JSON fails signature verification.
	var tampered WireMessage
	_ = json.Unmarshal(signedPlain, &tampered)
	tampered.SenderDeviceID = idB.DeviceID()
	tamperedBytes, _ := json.Marshal(tampered)
	if _, _, _, err := OpenGroupWirePayload("rg_test1", 1, "gm_1", tamperedBytes, "", "", pubLookup); err == nil {
		t.Fatalf("expected forged senderDeviceId to fail verification")
	}

	// 5. Legacy v1 unsigned payload works when relay supplies senderDeviceId, and fails when sender is empty.
	payloadJSON, _ := json.Marshal(wire)
	v1Sender, _, v1Wire, err := OpenGroupWirePayload("rg_test1", 1, "gm_v1", payloadJSON, idA.DeviceID(), "2026-12-25T15:00:00Z", pubLookup)
	if err != nil || v1Sender != idA.DeviceID() || v1Wire.Text != "zero trust" {
		t.Fatalf("legacy v1 compat failed: sender=%q wire=%+v err=%v", v1Sender, v1Wire, err)
	}
	if _, _, _, err := OpenGroupWirePayload("rg_test1", 1, "gm_v1", payloadJSON, "", "", pubLookup); err == nil {
		t.Fatalf("unsigned v1 payload with empty relay sender must be rejected")
	}

	// 6. CGF2 fixed-size 64 KiB encrypted blocks with zero plaintext framing headers.
	for _, tc := range []struct {
		plainSize  int
		wantBlocks uint64
	}{
		{0, 1},
		{13, 1},
		{1337, 1},
		{50000, 1},
		{cgf2BlockDataCap + 100, 2},
		{150000, 4},
	} {
		plain := bytes.Repeat([]byte{0x42}, tc.plainSize)
		var enc, dec bytes.Buffer
		res, err := EncryptFileStream(bytes.NewReader(plain), &enc)
		if err != nil {
			t.Fatalf("encrypt size=%d: %v", tc.plainSize, err)
		}
		wantBytes := CGF2BucketCipherSize(tc.wantBlocks)
		if res.CipherSize != wantBytes || int64(enc.Len()) != wantBytes {
			t.Fatalf("size=%d got cipherSize=%d (buf=%d), want exact bucket %d", tc.plainSize, res.CipherSize, enc.Len(), wantBytes)
		}
		if !bytes.HasPrefix(enc.Bytes(), []byte(fileMagicHeaderV2)) {
			t.Fatalf("expected CGF2 magic header")
		}
		gotLen, err := DecryptFileStream(bytes.NewReader(enc.Bytes()), &dec, res.FileKeyB64, res.NonceB64, res.PlainSHA256)
		if err != nil || gotLen != int64(tc.plainSize) || !bytes.Equal(dec.Bytes(), plain) {
			t.Fatalf("decrypt CGF2 size=%d failed: gotLen=%d err=%v", tc.plainSize, gotLen, err)
		}
		// Flipping a bit in the trailing padding block must fail AEAD authentication.
		corrupted := append([]byte(nil), enc.Bytes()...)
		corrupted[len(corrupted)-1] ^= 0xff
		if _, err := DecryptFileStream(bytes.NewReader(corrupted), &bytes.Buffer{}, res.FileKeyB64, res.NonceB64, res.PlainSHA256); err == nil {
			t.Fatalf("expected tampered CGF2 padding block to fail AEAD verification")
		}
	}

	// 7. Backward compatibility: EncryptFileStreamV1 produces CGF1 blobs decrypted seamlessly by DecryptFileStream.
	legacyPlain := []byte("legacy cgf1 payload")
	var cgf1, legacyOut bytes.Buffer
	v1Res, err := EncryptFileStreamV1(bytes.NewReader(legacyPlain), &cgf1)
	if err != nil || !bytes.HasPrefix(cgf1.Bytes(), []byte(fileMagicHeader)) {
		t.Fatalf("EncryptFileStreamV1 failed: err=%v", err)
	}
	if _, err := DecryptFileStream(&cgf1, &legacyOut, v1Res.FileKeyB64, v1Res.NonceB64, v1Res.PlainSHA256); err != nil || !bytes.Equal(legacyOut.Bytes(), legacyPlain) {
		t.Fatalf("legacy CGF1 decrypt failed: out=%q err=%v", legacyOut.String(), err)
	}
}

func TestGroupFileFormatFreshMemberProtoCheck(t *testing.T) {
	t.Parallel()
	ctx := context.Background()

	hub := relay.NewHub("", nil, "test-1.0")
	if err := hub.EnableRooms(t.TempDir()); err != nil {
		t.Fatalf("enable rooms: %v", err)
	}
	defer hub.Close()
	hubSrv := httptest.NewServer(hub.Handler())
	defer hubSrv.Close()

	// Seed a 2-member v2 room and a third legacy v1 peer.
	idA, _ := relay.GenerateIdentityKey()
	idB, _ := relay.GenerateIdentityKey()
	idV1, _ := relay.GenerateIdentityKey()

	stDir := t.TempDir()
	stA, err := store.OpenTest(filepath.Join(stDir, "a.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer stA.Close()
	rmA, err := relay.NewManager(filepath.Join(stDir, "relay.json"), http.NotFoundHandler(), "test-1.0")
	if err != nil {
		t.Fatal(err)
	}
	defer rmA.Close()
	enabled, urlStr := false, hubSrv.URL
	if _, err := rmA.UpdateConfig(&enabled, &urlStr, nil, nil); err != nil {
		t.Fatal(err)
	}
	_ = idA
	gmA := NewGroupManager(stA, rmA, filepath.Join(stDir, ".attachments"))
	defer gmA.Close()

	// Create room via A (protoVer=2) and invite B (protoVer=2).
	v, err := gmA.CreateGroup(ctx, "ProtoCheck", nil, nil, "")
	if err != nil {
		t.Fatal(err)
	}
	// Mark B as v2 on the hub by making a signed v2 call after adding B, while leaving idV1 at default protoVer=1.
	if err := gmA.InviteMember(ctx, v.ID, InviteTarget{DeviceID: idB.DeviceID(), SignPub: relay.B64U(idB.PublicBytes())}); err != nil {
		t.Fatal(err)
	}
	reqB, _ := http.NewRequest(http.MethodGet, hubSrv.URL+"/relay/rooms/"+v.ID+"/messages?afterSeq=0", nil)
	_ = relay.SignRoomRequest(reqB, idB, "")
	if respB, err := http.DefaultClient.Do(reqB); err == nil {
		respB.Body.Close()
	}

	g, err := stA.GetCatGroup(ctx, v.ID)
	if err != nil {
		t.Fatal(err)
	}
	if !gmA.groupSupportsV2Files(ctx, g) {
		t.Fatalf("expected all-v2 room to support CGF2 files")
	}

	// Immediately invite legacy v1 member without calling SyncAll -> must drop to CGF1 immediately.
	if err := gmA.InviteMember(ctx, v.ID, InviteTarget{DeviceID: idV1.DeviceID(), SignPub: relay.B64U(idV1.PublicBytes())}); err != nil {
		t.Fatal(err)
	}
	if gmA.groupSupportsV2Files(ctx, g) {
		t.Fatalf("expected mixed room with newly invited v1 member to fall back to CGF1 immediately")
	}
}

func TestGroupHubRejectsInterceptionAndTruncatedBody(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	var mode atomic.Int32 // 0=html, 1=302, 2=truncated
	var redirHits atomic.Int32
	portal := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { redirHits.Add(1) }))
	defer portal.Close()
	proxyHub := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch mode.Load() {
		case 1:
			http.Redirect(w, r, portal.URL+"/warn", http.StatusFound)
		case 2:
			w.Header().Set("Content-Type", "application/json")
			w.Header().Set("Content-Length", "64")
			w.WriteHeader(http.StatusOK)
			if hj, ok := w.(http.Hijacker); ok {
				if c, _, err := hj.Hijack(); err == nil {
					_ = c.Close()
				}
			}
		default:
			w.Header().Set("Content-Type", "text/html; charset=utf-8")
			_, _ = w.Write([]byte("<html>blocked</html>"))
		}
	}))
	defer proxyHub.Close()

	dir := t.TempDir()
	rm := newDormantTestRelay(t, dir, proxyHub.URL, "Host")
	defer rm.Close()
	gm := NewGroupManager(nil, rm, filepath.Join(dir, ".attachments"))
	defer gm.Close()

	if err := gm.doHubJSON(ctx, proxyHub.URL, http.MethodPost, "/relay/rooms/r1/ack", map[string]any{"seq": 1}, nil); !errors.Is(err, relay.ErrRelayInvalidResponse) {
		t.Fatalf("200 HTML (out==nil) want ErrRelayInvalidResponse, got %v", err)
	}
	mode.Store(1)
	if err := gm.doHubJSON(ctx, proxyHub.URL, http.MethodGet, "/relay/rooms/mine", nil, new(map[string]any)); !errors.Is(err, relay.ErrRelayInvalidResponse) || redirHits.Load() != 0 {
		t.Fatalf("302 want ErrRelayInvalidResponse and 0 redirect hits, got err=%v hits=%d", err, redirHits.Load())
	}
	mode.Store(2)
	if err := gm.doHubJSON(ctx, proxyHub.URL, http.MethodPost, "/relay/rooms/r1/ack", map[string]any{"seq": 1}, nil); err == nil {
		t.Fatalf("truncated 200 body (out==nil) must fail")
	}
}
