package server

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/meow-club/clowder-ai-air/internal/friends"
	"github.com/meow-club/clowder-ai-air/internal/plugins"
	"github.com/meow-club/clowder-ai-air/internal/relay"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func setupOfficialRelayServer(t *testing.T, onHit func()) (*Server, *store.Store, *relay.Manager, string, string) {
	t.Helper()
	officialHub := relay.NewHub("", nil, "official-1.0")
	officialSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if onHit != nil {
			onHit()
		}
		officialHub.Handler().ServeHTTP(w, r)
	}))
	t.Cleanup(officialSrv.Close)
	origDefault := relay.DefaultOfficialRelayURL
	relay.DefaultOfficialRelayURL = officialSrv.URL
	t.Cleanup(func() { relay.DefaultOfficialRelayURL = origDefault })

	srv, st := newTestSecurityServer(t)
	cfgPath := filepath.Join(t.TempDir(), "relay.json")
	mgr, err := relay.NewManager(cfgPath, srv.Handler(), "test-1.0")
	if err != nil {
		t.Fatalf("new relay manager: %v", err)
	}
	t.Cleanup(mgr.Close)
	return srv, st, mgr, officialSrv.URL, cfgPath
}

// serial: mutates package-level relay.DefaultOfficialRelayURL
func TestServerRelayAPIAndPairingLifecycle(t *testing.T) {
	srv, _, mgr, officialURL, _ := setupOfficialRelayServer(t, nil)
	srv.SetRelayManager(mgr)
	h := srv.Handler()

	// 1. Initial status returns generated deviceId & fingerprint, disabled by default, with official relay ready.
	var st relay.StatusView
	mustJSON(t, doReq(t, h, http.MethodGet, "/api/v1/relay/status", nil), http.StatusOK, &st)
	if st.Enabled || st.DeviceID == "" || st.Fingerprint == "" || st.UsingCustom || st.RelayURL != officialURL || st.DefaultRelayURL != officialURL {
		t.Fatalf("unexpected initial status: %+v", st)
	}

	// 2. Enabling without relayUrl succeeds immediately using the built-in official relay, and pairing works.
	mustJSON(t, doReq(t, h, http.MethodPut, "/api/v1/relay/config", map[string]any{"enabled": true}), http.StatusOK, &st)
	if !st.Enabled || st.UsingCustom || st.RelayURL != officialURL {
		t.Fatalf("unexpected zero-config enabled status: %+v", st)
	}
	var officialPair relay.ActivePairing
	mustJSON(t, doReq(t, h, http.MethodPost, "/api/v1/relay/pair", nil), http.StatusOK, &officialPair)
	if !strings.HasPrefix(officialPair.URL, officialURL+"/#pair=") || !strings.Contains(officialPair.QRSVG, "<svg") {
		t.Fatalf("unexpected official pairing response: url=%q", officialPair.URL)
	}

	// 3. Configure custom relayUrl + token + deviceName, and create one-time QR pairing ticket.
	hubSrv := httptest.NewServer(relay.NewHub("tok123", nil, "test-1.0").Handler())
	defer hubSrv.Close()
	mustJSON(t, doReq(t, h, http.MethodPut, "/api/v1/relay/config", map[string]any{
		"enabled": true, "relayUrl": hubSrv.URL, "token": "tok123", "deviceName": "办公室 Mac Mini",
	}), http.StatusOK, &st)
	if !st.Enabled || !st.UsingCustom || !st.HasToken || st.DeviceName != "办公室 Mac Mini" || st.RelayURL != hubSrv.URL || st.CustomRelayURL != hubSrv.URL {
		t.Fatalf("unexpected updated status: %+v", st)
	}
	var pair relay.ActivePairing
	mustJSON(t, doReq(t, h, http.MethodPost, "/api/v1/relay/pair", nil), http.StatusOK, &pair)
	if !strings.HasPrefix(pair.URL, hubSrv.URL+"/#pair=") || !strings.Contains(pair.QRSVG, "<svg") {
		t.Fatalf("unexpected pairing response: url=%q", pair.URL)
	}

	// 4. Resetting relayUrl to empty restores the official relay and clears custom token.
	mustJSON(t, doReq(t, h, http.MethodPut, "/api/v1/relay/config", map[string]any{"relayUrl": ""}), http.StatusOK, &st)
	if st.UsingCustom || st.CustomRelayURL != "" || st.HasToken || st.RelayURL != officialURL {
		t.Fatalf("expected reset to official relay, got %+v", st)
	}

	// 5. Renaming or revoking non-existent client returns 404; empty name returns 400.
	for _, tc := range []struct {
		method, path string
		body         any
		want         int
	}{
		{http.MethodPatch, "/api/v1/relay/clients/nonexistent", map[string]string{"name": "我的主力机"}, http.StatusNotFound},
		{http.MethodPatch, "/api/v1/relay/clients/nonexistent", map[string]string{"name": "   "}, http.StatusBadRequest},
		{http.MethodDelete, "/api/v1/relay/clients/nonexistent", nil, http.StatusNotFound},
	} {
		if rec := doReq(t, h, tc.method, tc.path, tc.body); rec.Code != tc.want {
			t.Fatalf("%s %s: got %d want %d", tc.method, tc.path, rec.Code, tc.want)
		}
	}
}

// serial: mutates package-level relay.DefaultOfficialRelayURL
func TestServerRelayConfigValidationHTTP(t *testing.T) {
	srv, _, mgr, officialURL, cfgPath := setupOfficialRelayServer(t, nil)
	srv.SetRelayManager(mgr)
	h := srv.Handler()

	// Invalid relayUrl inputs must return 400 and leave persisted config unchanged.
	for _, bad := range []string{
		"not-a-url", "https://not-a-url", "not a url",
		"ftp://relay.example.com", "http://127.0.0.1:99999", "http://127.0.0.1:0", "http://127.0.0.1:",
	} {
		rec := doReq(t, h, http.MethodPut, "/api/v1/relay/config", map[string]any{"enabled": true, "relayUrl": bad})
		if rec.Code != http.StatusBadRequest || !strings.Contains(strings.ToLower(rec.Body.String()), "relayurl") {
			t.Fatalf("relayUrl=%q expected 400 mentioning relayUrl, got %d %s", bad, rec.Code, rec.Body.String())
		}
	}
	if st := mgr.Status(); st.Enabled || st.UsingCustom || st.CustomRelayURL != "" || st.RelayURL != officialURL {
		t.Fatalf("invalid updates must not alter relay status, got %+v", st)
	}

	// Valid ws relayUrl is normalized to http.
	var st relay.StatusView
	mustJSON(t, doReq(t, h, http.MethodPut, "/api/v1/relay/config", map[string]any{"relayUrl": "ws://localhost:9000/relay/ws"}), http.StatusOK, &st)
	if !st.UsingCustom || st.CustomRelayURL != "http://localhost:9000" {
		t.Fatalf("expected normalized custom relayUrl http://localhost:9000, got %+v", st)
	}
	mustJSON(t, doReq(t, h, http.MethodPut, "/api/v1/relay/config", map[string]any{"relayUrl": ""}), http.StatusOK, &st)

	// Regression (#284): valid relayUrl + token paired with overlong deviceName returns 400
	// and must not pollute in-memory status or leak to relay.json on subsequent valid saves.
	if rec := doReq(t, h, http.MethodPut, "/api/v1/relay/config", map[string]any{
		"relayUrl": "http://127.0.0.1:9", "token": "secret-rejected-token",
		"deviceName": strings.Repeat("x", store.MaxTitleRunes+1),
	}); rec.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 for overlong deviceName, got %d %s", rec.Code, rec.Body.String())
	}
	mustJSON(t, doReq(t, h, http.MethodGet, "/api/v1/relay/status", nil), http.StatusOK, &st)
	if st.UsingCustom || st.HasToken || st.CustomRelayURL != "" || st.RelayURL != officialURL {
		t.Fatalf("rejected PUT polluted in-memory status: %+v", st)
	}
	if rec := doReq(t, h, http.MethodPut, "/api/v1/relay/config", map[string]any{"enabled": false}); rec.Code != http.StatusOK {
		t.Fatalf("follow-up PUT enabled=false: %d %s", rec.Code, rec.Body.String())
	}
	diskRaw, err := os.ReadFile(cfgPath)
	if err != nil {
		t.Fatalf("read relay.json: %v", err)
	}
	if strings.Contains(string(diskRaw), "127.0.0.1:9") || strings.Contains(string(diskRaw), "secret-rejected-token") {
		t.Fatalf("rejected values persisted to relay.json: %s", string(diskRaw))
	}
}

// serial: mutates package-level relay.DefaultOfficialRelayURL
func TestServerHostPluginRelayPolicyEnforcementAndFriendsLANOnly(t *testing.T) {
	var publicHits atomic.Int32
	srv, st, mgr, _, _ := setupOfficialRelayServer(t, func() { publicHits.Add(1) })
	tmpDir := t.TempDir()

	// Seed a bundled host extension declaring intranet relay policy.
	bundledDir := filepath.Join(tmpDir, "bundled-plugins")
	extDir := filepath.Join(bundledDir, "intranet-policy")
	if err := os.MkdirAll(extDir, 0o755); err != nil {
		t.Fatal(err)
	}
	mfBytes, _ := json.Marshal(plugins.Manifest{
		SchemaVersion: plugins.ExtensionSchemaVer, ID: "intranet-policy", Name: "Intranet Policy", Version: "1.0.0", Kind: "extension",
		Host: &plugins.HostSpec{Relay: &plugins.HostRelaySpec{DisableRemoteDevices: true, DisablePublicRelay: true}},
	})
	if err := os.WriteFile(filepath.Join(extDir, plugins.ManifestFileName), mfBytes, 0o644); err != nil {
		t.Fatal(err)
	}

	// Pre-populate relay.json with enabled=true to prove host policy overrides historical local state.
	enabledTrue := true
	if _, err := mgr.UpdateConfig(&enabledTrue, nil, nil, nil); err != nil {
		t.Fatalf("seed relay enabled: %v", err)
	}

	pm := plugins.NewManager(filepath.Join(tmpDir, "plugins"), nil)
	pm.SetBundledDirs(bundledDir)
	pm.Reload()
	srv.SetPluginsManager(pm)
	srv.SetRelayManager(mgr)

	friendsMgr, err := friends.NewManager(filepath.Join(tmpDir, "friends.json"), mgr, st.ListAgents)
	if err != nil {
		t.Fatalf("new friends manager: %v", err)
	}
	defer friendsMgr.Close()
	autoPort := 0
	if _, err := friendsMgr.UpdateProfile(context.Background(), nil, nil, nil, nil, nil, &autoPort, nil); err != nil {
		t.Fatalf("set auto lan port: %v", err)
	}
	srv.SetFriendsManager(friendsMgr)
	srv.SetGroupsManager(friends.NewGroupManager(st, mgr, filepath.Join(tmpDir, "attachments")))
	mgr.Start()
	friendsMgr.Start()
	if port := friendsMgr.Snapshot(context.Background()).EffectivePort; port > 0 {
		extra := []string{"127.0.0.1:" + strconv.Itoa(port)}
		if _, err := friendsMgr.UpdateProfile(context.Background(), nil, nil, nil, nil, nil, nil, &extra); err != nil {
			t.Fatalf("set loopback lan addr: %v", err)
		}
	}

	publicHits.Store(0)
	h := srv.Handler()

	// 1. Health endpoint advertises both policy flags for instant UI hiding.
	var health map[string]any
	mustJSON(t, doReq(t, h, http.MethodGet, "/api/v1/health", nil), http.StatusOK, &health)
	if health["remoteDevicesDisabled"] != true || health["publicRelayDisabled"] != true {
		t.Fatalf("expected health policy flags true, got %+v", health)
	}

	// 2. Relay status reports disabled + empty public relay URL even though relay.json had enabled=true.
	var rStatus relay.StatusView
	mustJSON(t, doReq(t, h, http.MethodGet, "/api/v1/relay/status", nil), http.StatusOK, &rStatus)
	if rStatus.Enabled || rStatus.Connected || !rStatus.RemoteDisabled || !rStatus.PublicRelayDisabled || rStatus.RelayURL != "" || rStatus.DefaultRelayURL != "" {
		t.Fatalf("unexpected relay status under policy: %+v", rStatus)
	}

	// 3. All mutating /api/v1/relay/* endpoints reject with 403 Forbidden.
	for _, tc := range []struct {
		method, path string
		body         any
	}{
		{http.MethodPut, "/api/v1/relay/config", map[string]any{"enabled": true}},
		{http.MethodPost, "/api/v1/relay/pair", nil},
		{http.MethodPatch, "/api/v1/relay/clients/c1", map[string]any{"name": "phone"}},
		{http.MethodDelete, "/api/v1/relay/clients/c1", nil},
	} {
		if rec := doReq(t, h, tc.method, tc.path, tc.body); rec.Code != http.StatusForbidden {
			t.Fatalf("%s %s expected 403, got %d %s", tc.method, tc.path, rec.Code, rec.Body.String())
		}
	}

	// 4. Cat Friends snapshot shows LAN-only mode, creates offline invite with zero public relay calls.
	var fSnap friends.SnapshotView
	mustJSON(t, doReq(t, h, http.MethodGet, "/api/v1/friends", nil), http.StatusOK, &fSnap)
	if !fSnap.PublicRelayDisabled || fSnap.RelayURL != "" || fSnap.RelayConnected {
		t.Fatalf("unexpected friends snapshot under policy: %+v", fSnap)
	}
	var card friends.FriendCard
	mustJSON(t, doReq(t, h, http.MethodGet, "/api/v1/friends/card", nil), http.StatusOK, &card)
	if card.Mode != "card" || card.RelayURL != "" || !strings.HasPrefix(card.CardCode, "clowder-card://") {
		t.Fatalf("expected offline LAN-only card, got mode=%q relayUrl=%q cardCode=%q", card.Mode, card.RelayURL, card.CardCode)
	}

	// 5. Bare Friend ID fails fast with clear message without touching public relay.
	if rec := doReq(t, h, http.MethodPost, "/api/v1/friends/add", map[string]any{"code": "8F3A-C91D-2B04-7E11"}); rec.Code != http.StatusBadRequest || !strings.Contains(rec.Body.String(), "禁用公网中继") {
		t.Fatalf("expected clear public-relay-disabled error for Friend ID, got %d %s", rec.Code, rec.Body.String())
	}
	if hits := publicHits.Load(); hits != 0 {
		t.Fatalf("expected 0 outbound requests to public relay under policy, got %d", hits)
	}

	// 6. Second LAN-only peer pairs via offline card with zero public relay calls.
	peerDir := t.TempDir()
	peerRelay, err := relay.NewManager(filepath.Join(peerDir, "relay.json"), http.NotFoundHandler(), "peer-1.0")
	if err != nil {
		t.Fatal(err)
	}
	defer peerRelay.Close()
	peerRelay.SetPolicy(relay.Policy{DisableRemoteDevices: true, DisablePublicRelay: true})
	peerFriends, err := friends.NewManager(filepath.Join(peerDir, "friends.json"), peerRelay, func(context.Context) ([]store.Agent, error) { return nil, nil })
	if err != nil {
		t.Fatal(err)
	}
	defer peerFriends.Close()
	if _, err := peerFriends.UpdateProfile(context.Background(), nil, nil, nil, nil, nil, &autoPort, nil); err != nil {
		t.Fatalf("set peer auto lan port: %v", err)
	}
	peerFriends.Start()
	if peerPort := peerFriends.Snapshot(context.Background()).EffectivePort; peerPort > 0 {
		extra := []string{"127.0.0.1:" + strconv.Itoa(peerPort)}
		_, _ = peerFriends.UpdateProfile(context.Background(), nil, nil, nil, nil, nil, nil, &extra)
	}
	addRes, err := peerFriends.AddByInput(context.Background(), card.CardCode, "LAN同事", "局域网握手")
	if err != nil || addRes.Status != "pending" || addRes.Via != friends.ViaLAN {
		t.Fatalf("LAN peer AddByInput with offline card failed: res=%+v err=%v", addRes, err)
	}
	if _, synced, err := friendsMgr.AcceptRequest(context.Background(), peerRelay.Identity().DeviceID(), ""); err != nil || !synced {
		t.Fatalf("LAN host accept failed: synced=%v err=%v", synced, err)
	}
	if peerSnap := peerFriends.Snapshot(context.Background()); len(peerSnap.Friends) != 1 || peerSnap.Friends[0].Name != "LAN同事" {
		t.Fatalf("expected LAN friend synced on peer: %+v", peerSnap.Friends)
	}

	// 7. Under intranet policy with no self-hosted relay, Cat Groups are disabled (even with explicit hubUrl),
	//    while opening a friend chat falls back cleanly to the LAN-direct friend topic.
	var gSnap friends.GroupSnapshotView
	mustJSON(t, doReq(t, h, http.MethodGet, "/api/v1/groups", nil), http.StatusOK, &gSnap)
	if gSnap.HubAvailable || !gSnap.PublicRelayDisabled {
		t.Fatalf("expected groups disabled under LAN-only policy, got %+v", gSnap)
	}
	for _, payload := range []map[string]any{
		{"name": "内网禁群"},
		{"name": "绕过尝试", "hubUrl": "https://public-hub.example.com"},
	} {
		if rec := doReq(t, h, http.MethodPost, "/api/v1/groups", payload); rec.Code != http.StatusForbidden {
			t.Fatalf("POST /api/v1/groups (%v) expected 403, got %d %s", payload, rec.Code, rec.Body.String())
		}
	}
	var lanTopic store.Topic
	mustJSON(t, doReq(t, h, http.MethodPost, "/api/v1/friends/"+peerRelay.Identity().DeviceID()+"/topic", map[string]any{}), http.StatusOK, &lanTopic)
	if !store.IsFriendTopicExternalKey(lanTopic.ExternalKey) {
		t.Fatalf("expected LAN-only friend open to fall back to clowder:friend:* topic, got %q", lanTopic.ExternalKey)
	}
	if hits := publicHits.Load(); hits != 0 {
		t.Fatalf("expected 0 public relay requests under LAN-only policy, got %d", hits)
	}
}
