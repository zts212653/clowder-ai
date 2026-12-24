package friends

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/relay"
)

func newDormantTestRelay(t *testing.T, dir, hubURL, name string) *relay.Manager {
	t.Helper()
	rm, err := relay.NewManager(filepath.Join(dir, "relay.json"), http.NotFoundHandler(), "test-1.0")
	if err != nil {
		t.Fatalf("new relay manager: %v", err)
	}
	disabled := false
	if _, err := rm.UpdateConfig(&disabled, &hubURL, nil, &name); err != nil {
		t.Fatalf("configure relay: %v", err)
	}
	return rm
}

func TestLazyStartFreshEmptyInstanceRemainsDormant(t *testing.T) {
	t.Parallel()
	ctx := context.Background()

	hub := relay.NewHub("", nil, "test-1.0")
	hubSrv := httptest.NewServer(hub.Handler())
	t.Cleanup(hubSrv.Close)

	dir := t.TempDir()
	rm := newDormantTestRelay(t, dir, hubSrv.URL, "空实例")
	defer rm.Close()

	friendsPath := filepath.Join(dir, "friends.json")
	fm, err := NewManager(friendsPath, rm, nil)
	if err != nil {
		t.Fatalf("new friends manager: %v", err)
	}
	defer fm.Close()

	rm.Start()
	fm.Start()

	snap := fm.Snapshot(ctx)
	if snap.Activated || snap.LANListening || snap.EffectivePort != 0 {
		t.Fatalf("fresh empty instance must stay dormant, got %+v", snap)
	}
	if !snap.Profile.LANEnabled || !snap.Profile.AcceptsRequests() {
		t.Fatalf("fresh empty instance should preserve default preferences while dormant, got %+v", snap.Profile)
	}

	// Startup/general-settings user profile sync must NOT activate cross-machine networking.
	newName := "政东"
	if synced, err := fm.UpdateUserProfile(ctx, &newName, nil); err != nil {
		t.Fatalf("UpdateUserProfile: %v", err)
	} else if synced.Activated || synced.LANListening || synced.EffectivePort != 0 {
		t.Fatalf("UpdateUserProfile must not activate networking, got %+v", synced)
	}

	// Give background goroutines a window to prove no outbound relay connection starts.
	time.Sleep(120 * time.Millisecond)
	if hub.OnlineDeviceCount() != 0 || rm.Status().Connected {
		t.Fatalf("fresh empty instance must not connect to relay, online=%d status=%+v", hub.OnlineDeviceCount(), rm.Status())
	}

	// Restarting from the persisted friends.json must remain dormant.
	fm.Close()
	fm2, err := NewManager(friendsPath, rm, nil)
	if err != nil {
		t.Fatalf("reload friends manager: %v", err)
	}
	defer fm2.Close()
	fm2.Start()

	snap2 := fm2.Snapshot(ctx)
	if snap2.Activated || snap2.LANListening || snap2.EffectivePort != 0 {
		t.Fatalf("reloaded empty instance must stay dormant, got %+v", snap2)
	}
	time.Sleep(100 * time.Millisecond)
	if hub.OnlineDeviceCount() != 0 || rm.Status().Connected {
		t.Fatalf("reloaded empty instance must not connect to relay, online=%d status=%+v", hub.OnlineDeviceCount(), rm.Status())
	}
}

func TestLazyStartActivationPathsAndIdempotence(t *testing.T) {
	t.Parallel()
	ctx := context.Background()

	hub := relay.NewHub("", nil, "test-1.0")
	hubSrv := httptest.NewServer(hub.Handler())
	t.Cleanup(hubSrv.Close)

	// 1) Opening Friend Card lazily activates LAN listener and relay, persists activated=true,
	//    and keeps explicit user opt-outs untouched on subsequent GetCard / Activate calls.
	dirA := t.TempDir()
	rmA := newDormantTestRelay(t, dirA, hubSrv.URL, "政东")
	defer rmA.Close()

	friendsPathA := filepath.Join(dirA, "friends.json")
	rawDormantA, err := json.Marshal(FileState{
		Activated: boolPtr(false),
		Profile: ProfileConfig{
			DisplayName:    "政东",
			AcceptRequests: boolPtr(true),
			LANEnabled:     true,
			LANPort:        0, // ephemeral port avoids contending with fixed 18991 in parallel tests
		},
		Friends: []Friend{},
	})
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(friendsPathA, rawDormantA, 0o600); err != nil {
		t.Fatal(err)
	}

	fmA, err := NewManager(friendsPathA, rmA, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer fmA.Close()
	rmA.Start()
	fmA.Start()

	if snap := fmA.Snapshot(ctx); snap.Activated || snap.LANListening {
		t.Fatalf("expected dormant before GetCard, got %+v", snap)
	}

	cardA, err := fmA.GetCard(ctx)
	if err != nil {
		t.Fatalf("GetCard: %v", err)
	}
	if cardA.FriendID == "" || cardA.CardCode == "" || !cardA.AcceptRequests {
		t.Fatalf("unexpected cardA: %+v", cardA)
	}
	snapAfterCard := fmA.Snapshot(ctx)
	if !snapAfterCard.Activated || !snapAfterCard.LANListening || snapAfterCard.EffectivePort <= 0 {
		t.Fatalf("GetCard must lazily activate LAN listener, got %+v", snapAfterCard)
	}
	waitConnected(t, rmA)

	// Explicitly turning off LAN and acceptRequests must stay off even if GetCard/Activate runs again.
	off := false
	if _, err := fmA.UpdateProfile(ctx, nil, nil, nil, &off, &off, nil, nil); err != nil {
		t.Fatalf("disable LAN and acceptRequests: %v", err)
	}
	if snapOff := fmA.Snapshot(ctx); snapOff.LANListening || snapOff.Profile.LANEnabled || snapOff.Profile.AcceptsRequests() {
		t.Fatalf("expected both channels disabled, got %+v", snapOff)
	}
	if _, err := fmA.GetCard(ctx); err != nil {
		t.Fatalf("second GetCard: %v", err)
	}
	if err := fmA.Activate(); err != nil {
		t.Fatalf("idempotent Activate: %v", err)
	}
	if snapStillOff := fmA.Snapshot(ctx); snapStillOff.LANListening || snapStillOff.Profile.LANEnabled || snapStillOff.Profile.AcceptsRequests() {
		t.Fatalf("subsequent GetCard/Activate must not override explicit opt-outs: %+v", snapStillOff)
	}

	// Re-enable acceptRequests on A so B can send a real friend request to A.
	on := true
	if _, err := fmA.UpdateProfile(ctx, nil, nil, nil, &on, nil, nil, nil); err != nil {
		t.Fatalf("re-enable acceptRequests on A: %v", err)
	}
	waitConnected(t, rmA)

	// 2) AddByInput: malformed or self inputs must NOT activate a dormant instance;
	//    a valid peer Friend ID lazily activates and delivers the friend request.
	dirB := t.TempDir()
	rmB := newDormantTestRelay(t, dirB, hubSrv.URL, "泽丰")
	defer rmB.Close()

	friendsPathB := filepath.Join(dirB, "friends.json")
	rawDormantB, _ := json.Marshal(FileState{
		Activated: boolPtr(false),
		Profile: ProfileConfig{
			DisplayName:    "泽丰",
			AcceptRequests: boolPtr(true),
			LANEnabled:     true,
			LANPort:        0,
		},
		Friends: []Friend{},
	})
	if err := os.WriteFile(friendsPathB, rawDormantB, 0o600); err != nil {
		t.Fatal(err)
	}
	fmB, err := NewManager(friendsPathB, rmB, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer fmB.Close()
	rmB.Start()
	fmB.Start()

	if _, err := fmB.AddByInput(ctx, "not-a-valid-friend-code", "", ""); err == nil {
		t.Fatalf("expected invalid input to fail")
	}
	if _, err := fmB.AddByInput(ctx, FormatFriendID(rmB.Identity().DeviceID()), "", ""); err == nil {
		t.Fatalf("expected self add to fail")
	}
	if snap := fmB.Snapshot(ctx); snap.Activated || snap.LANListening {
		t.Fatalf("invalid/self AddByInput must not activate dormant instance, got %+v", snap)
	}

	res, err := fmB.AddByInput(ctx, cardA.FriendID, "", "按需懒启动测试")
	if err != nil || res.Status != "pending" {
		t.Fatalf("valid AddByInput failed: res=%+v err=%v", res, err)
	}
	if snap := fmB.Snapshot(ctx); !snap.Activated || !snap.LANListening || snap.EffectivePort <= 0 {
		t.Fatalf("valid AddByInput must lazily activate networking, got %+v", snap)
	}
	waitConnected(t, rmB)
}

func TestLazyStartLegacyUpgradeCompatibility(t *testing.T) {
	t.Parallel()
	ctx := context.Background()

	hub := relay.NewHub("", nil, "test-1.0")
	hubSrv := httptest.NewServer(hub.Handler())
	t.Cleanup(hubSrv.Close)

	peerID, err := relay.GenerateIdentityKey()
	if err != nil {
		t.Fatal(err)
	}

	cases := []struct {
		name       string
		state      FileState
		wantActive bool
		wantLAN    bool
		wantRelay  bool
	}{
		{
			name: "legacy stock empty config stays dormant",
			state: FileState{
				Profile: ProfileConfig{
					DisplayName:    "StockLegacy",
					AcceptRequests: boolPtr(true),
					LANEnabled:     true,
					LANPort:        DefaultLANPort,
				},
				Friends: []Friend{},
			},
			wantActive: false,
			wantLAN:    false,
			wantRelay:  false,
		},
		{
			name: "legacy manual opt-out workaround stays quiet",
			state: FileState{
				Profile: ProfileConfig{
					DisplayName:    "OptOutLegacy",
					AcceptRequests: boolPtr(false),
					LANEnabled:     false,
					LANPort:        DefaultLANPort,
				},
				Friends: []Friend{},
			},
			wantActive: true,
			wantLAN:    false,
			wantRelay:  false,
		},
		{
			name: "legacy with existing friend auto-starts LAN and relay",
			state: FileState{
				Profile: ProfileConfig{
					DisplayName:    "WithFriend",
					AcceptRequests: boolPtr(true),
					LANEnabled:     true,
					LANPort:        0,
				},
				Friends: []Friend{{
					DeviceID: peerID.DeviceID(),
					SignPub:  relay.B64U(peerID.PublicBytes()),
					Name:     "老友",
					AddedAt:  time.Now().UTC().Format(time.RFC3339),
				}},
			},
			wantActive: true,
			wantLAN:    true,
			wantRelay:  true,
		},
		{
			name: "legacy with pending incoming request auto-starts",
			state: FileState{
				Profile: ProfileConfig{
					DisplayName:    "WithIncoming",
					AcceptRequests: boolPtr(true),
					LANEnabled:     true,
					LANPort:        0,
				},
				Friends: []Friend{},
				IncomingRequests: []FriendRequest{{
					DeviceID:    peerID.DeviceID(),
					SignPub:     relay.B64U(peerID.PublicBytes()),
					Name:        "待审好友",
					RequestedAt: time.Now().UTC().Format(time.RFC3339),
				}},
			},
			wantActive: true,
			wantLAN:    true,
			wantRelay:  true,
		},
		{
			name: "legacy with customized exposed cats auto-starts",
			state: FileState{
				Profile: ProfileConfig{
					DisplayName:    "CustomizedLegacy",
					AcceptRequests: boolPtr(true),
					LANEnabled:     true,
					LANPort:        0,
					ExposedCatIDs:  []string{"banban"},
				},
				Friends: []Friend{},
			},
			wantActive: true,
			wantLAN:    true,
			wantRelay:  true,
		},
	}

	for _, tc := range cases {
		tc := tc
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			dir := t.TempDir()
			rm := newDormantTestRelay(t, dir, hubSrv.URL, tc.state.Profile.DisplayName)
			defer rm.Close()

			cfgPath := filepath.Join(dir, "friends.json")
			raw, err := json.Marshal(tc.state)
			if err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(cfgPath, raw, 0o600); err != nil {
				t.Fatal(err)
			}

			fm, err := NewManager(cfgPath, rm, nil)
			if err != nil {
				t.Fatal(err)
			}
			defer fm.Close()
			rm.Start()
			fm.Start()

			snap := fm.Snapshot(ctx)
			if snap.Activated != tc.wantActive {
				t.Fatalf("Activated = %v, want %v (snap=%+v)", snap.Activated, tc.wantActive, snap)
			}
			if snap.LANListening != tc.wantLAN {
				t.Fatalf("LANListening = %v, want %v (snap=%+v)", snap.LANListening, tc.wantLAN, snap)
			}
			if tc.wantRelay {
				waitConnected(t, rm)
			} else {
				time.Sleep(100 * time.Millisecond)
				if rm.Status().Connected {
					t.Fatalf("expected relay disconnected, got connected")
				}
			}
		})
	}
}
