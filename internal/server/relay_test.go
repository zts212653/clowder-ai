package server

import (
	"context"
	"crypto/ecdh"
	"crypto/rand"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"
	"time"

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
	// Local desktop handshake signing returns a verifiable ECDSA P-256 signature for relay.json's identity.
	ephKey, err := ecdh.P256().GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	ephB64 := relay.B64U(ephKey.PublicKey().Bytes())
	nonceRaw, _ := relay.RandomBytes(16)
	nonceB64 := relay.B64U(nonceRaw)
	var signed struct {
		ClientID      string `json:"clientId"`
		ClientSignPub string `json:"clientSignPub"`
		Sig           string `json:"sig"`
	}
	mustJSON(t, doReq(t, h, http.MethodPost, "/api/v1/devices/handshake-sign", map[string]any{
		"deviceId": "peer-device-1", "clientEphPub": ephB64, "clientNonce": nonceB64,
	}), http.StatusOK, &signed)
	pubRaw, _ := relay.DecodeB64U(signed.ClientSignPub)
	sigRaw, _ := relay.DecodeB64U(signed.Sig)
	t1 := relay.BuildHandshakeInitTranscript("peer-device-1", signed.ClientID, ephB64, nonceB64)
	if signed.ClientID != st.DeviceID || !relay.VerifyRawSignature(pubRaw, t1, sigRaw) {
		t.Fatalf("desktop handshake-sign returned unverifiable signature: %+v", signed)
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

	srv.PauseFriendsLAN()
	if _, err := mgr.UpdateConfig(nil, nil, nil, &st.DeviceName); err == nil {
		t.Error("predecessor still writes relay.json after giving up server.lock")
	}
	srv.ResumeFriendsLAN()
	if _, err := mgr.UpdateConfig(nil, nil, nil, &st.DeviceName); err != nil {
		t.Fatalf("rollback did not reopen relay config: %v", err)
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
		{http.MethodPost, "/api/v1/devices/handshake-sign", map[string]any{"deviceId": "d1", "clientEphPub": "x", "clientNonce": "y"}},
		{http.MethodPost, "/api/v1/devices/send", map[string]any{"device": "d1", "text": "blocked"}},
		{http.MethodPost, "/api/v1/devices/d1/probe", nil},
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

// serial: mutates package-level relay.DefaultOfficialRelayURL
func TestServerHostPluginDefaultRelayURL(t *testing.T) {
	var publicHits atomic.Int32
	srv, st, mgr, officialURL, _ := setupOfficialRelayServer(t, func() { publicHits.Add(1) })
	tmpDir := t.TempDir()

	// Spin up an intranet relay hub with room storage enabled.
	intranetHub := relay.NewHub("", nil, "intranet-1.0")
	if err := intranetHub.EnableRooms(filepath.Join(tmpDir, "rooms"), relay.RoomStoreOptions{}); err != nil {
		t.Fatalf("enable intranet rooms: %v", err)
	}
	t.Cleanup(intranetHub.Close)
	intranetSrv := httptest.NewServer(intranetHub.Handler())
	t.Cleanup(intranetSrv.Close)

	// Seed a host extension declaring disableRemoteDevices + disablePublicRelay + defaultRelayUrl.
	bundledDir := filepath.Join(tmpDir, "bundled-plugins")
	extDir := filepath.Join(bundledDir, "intranet-relay")
	if err := os.MkdirAll(extDir, 0o755); err != nil {
		t.Fatal(err)
	}
	mfBytes, _ := json.Marshal(plugins.Manifest{
		SchemaVersion: plugins.ExtensionSchemaVer, ID: "intranet-relay", Name: "Intranet Relay", Version: "1.0.0", Kind: "extension",
		Host: &plugins.HostSpec{Relay: &plugins.HostRelaySpec{
			DisableRemoteDevices:    true,
			DisablePublicRelay:      true,
			DefaultRelayURL:         intranetSrv.URL + "/",
			PreferDirectFriendTopic: true,
		}},
	})
	if err := os.WriteFile(filepath.Join(extDir, plugins.ManifestFileName), mfBytes, 0o644); err != nil {
		t.Fatal(err)
	}

	pm := plugins.NewManager(filepath.Join(tmpDir, "plugins"), nil)
	pm.SetBundledDirs(bundledDir)
	pm.Reload()

	// Seed a stale custom relayUrl + token in relay.json before managed policy is applied,
	// simulating an intranet user who previously manually configured an older relay port (e.g. 8787).
	staleURL := "http://127.0.0.1:8787"
	staleTok := "stale-intranet-tok"
	if _, err := mgr.UpdateConfig(nil, &staleURL, &staleTok, nil); err != nil {
		t.Fatalf("seed stale custom relay: %v", err)
	}

	srv.SetPluginsManager(pm)
	srv.SetRelayManager(mgr)

	friendsMgr, err := friends.NewManager(filepath.Join(tmpDir, "friends.json"), mgr, st.ListAgents)
	if err != nil {
		t.Fatalf("new friends manager: %v", err)
	}
	defer friendsMgr.Close()
	srv.SetFriendsManager(friendsMgr)
	srv.SetGroupsManager(friends.NewGroupManager(st, mgr, filepath.Join(tmpDir, "attachments")))

	publicHits.Store(0)
	h := srv.Handler()

	// 1. Managed mode auto-migrates stale custom relayUrl/token back to plugin defaultRelayUrl.
	var rStatus relay.StatusView
	mustJSON(t, doReq(t, h, http.MethodGet, "/api/v1/relay/status", nil), http.StatusOK, &rStatus)
	if !rStatus.RemoteDisabled || !rStatus.PublicRelayDisabled || rStatus.UsingCustom || rStatus.HasToken ||
		rStatus.RelayURL != intranetSrv.URL || rStatus.DefaultRelayURL != intranetSrv.URL || mgr.RelayAuthToken() != "" {
		t.Fatalf("unexpected relay status after managed auto-migration: %+v tok=%q", rStatus, mgr.RelayAuthToken())
	}

	// 1b. Reset-to-default via PUT /api/v1/relay/config remains reachable even when DisableRemoteDevices=true,
	//     while all other mutations (enabling remote access, setting custom URL or token) remain 403 Forbidden.
	var resetStatus relay.StatusView
	mustJSON(t, doReq(t, h, http.MethodPut, "/api/v1/relay/config", map[string]any{"relayUrl": "", "clearToken": true}), http.StatusOK, &resetStatus)
	if resetStatus.UsingCustom || resetStatus.HasToken || resetStatus.RelayURL != intranetSrv.URL {
		t.Fatalf("unexpected status after reset-to-default: %+v", resetStatus)
	}
	for _, blocked := range []map[string]any{
		{"enabled": true},
		{"relayUrl": "http://127.0.0.1:19999"},
		{"relayUrl": "", "token": "injected"},
		{"deviceName": "renamed"},
	} {
		if rec := doReq(t, h, http.MethodPut, "/api/v1/relay/config", blocked); rec.Code != http.StatusForbidden {
			t.Fatalf("PUT /api/v1/relay/config (%v) expected 403 under DisableRemoteDevices, got %d %s", blocked, rec.Code, rec.Body.String())
		}
	}

	// 2. Friends snapshot & card carry the intranet default relay URL, never hitting official relay.
	var fSnap friends.SnapshotView
	mustJSON(t, doReq(t, h, http.MethodGet, "/api/v1/friends", nil), http.StatusOK, &fSnap)
	if !fSnap.PublicRelayDisabled || fSnap.RelayURL != intranetSrv.URL {
		t.Fatalf("unexpected friends snapshot: %+v", fSnap)
	}
	var card friends.FriendCard
	mustJSON(t, doReq(t, h, http.MethodGet, "/api/v1/friends/card", nil), http.StatusOK, &card)
	if card.RelayURL != intranetSrv.URL {
		t.Fatalf("expected card relayUrl=%q, got %q", intranetSrv.URL, card.RelayURL)
	}

	// 3. Cat Groups work out of the box against the plugin's intranet relay, while cross-origin hubUrl stays blocked.
	var gSnap friends.GroupSnapshotView
	mustJSON(t, doReq(t, h, http.MethodGet, "/api/v1/groups", nil), http.StatusOK, &gSnap)
	if !gSnap.HubAvailable || !gSnap.PublicRelayDisabled || !gSnap.PreferDirectFriendTopic {
		t.Fatalf("expected groups enabled with preferDirectFriendTopic via plugin default relay, got %+v", gSnap)
	}
	if rec := doReq(t, h, http.MethodPost, "/api/v1/groups", map[string]any{"name": "内网群"}); rec.Code != http.StatusCreated {
		t.Fatalf("POST /api/v1/groups expected 201 via plugin default relay, got %d %s", rec.Code, rec.Body.String())
	}
	if rec := doReq(t, h, http.MethodPost, "/api/v1/groups", map[string]any{"name": "绕过尝试", "hubUrl": officialURL}); rec.Code != http.StatusForbidden {
		t.Fatalf("POST /api/v1/groups with official public hubUrl expected 403, got %d %s", rec.Code, rec.Body.String())
	}
	if hits := publicHits.Load(); hits != 0 {
		t.Fatalf("expected 0 outbound hits to official public relay, got %d", hits)
	}

	// 4. When remote devices are allowed, user custom override & reset back to plugin default work cleanly without leaking tokens.
	mgr.SetPolicy(relay.Policy{DisablePublicRelay: true, DefaultRelayURL: intranetSrv.URL})
	customURL := "http://127.0.0.1:19999"
	tok := "secret-custom-tok"
	stCustom, err := mgr.UpdateConfig(nil, &customURL, &tok, nil)
	if err != nil || !stCustom.UsingCustom || stCustom.RelayURL != customURL || !stCustom.HasToken || mgr.RelayAuthToken() != tok {
		t.Fatalf("custom override failed: st=%+v tok=%q err=%v", stCustom, mgr.RelayAuthToken(), err)
	}
	sameAsPluginDefault := intranetSrv.URL
	stReset, err := mgr.UpdateConfig(nil, &sameAsPluginDefault, nil, nil)
	if err != nil || stReset.UsingCustom || stReset.RelayURL != intranetSrv.URL || stReset.HasToken || mgr.RelayAuthToken() != "" {
		t.Fatalf("reset to plugin default failed: st=%+v tok=%q err=%v", stReset, mgr.RelayAuthToken(), err)
	}
	if _, err := mgr.UpdateConfig(nil, &officialURL, nil, nil); err == nil {
		t.Fatalf("expected official public relay URL to be rejected when DisablePublicRelay=true")
	}
	// Policy pointing defaultRelayUrl back at the blocked official relay must not bypass DisablePublicRelay.
	mgr.SetPolicy(relay.Policy{DisablePublicRelay: true, DefaultRelayURL: officialURL})
	if eff := mgr.EffectiveRelayURL(); eff != "" {
		t.Fatalf("expected empty effective relay when plugin defaultRelayUrl points to blocked official relay, got %q", eff)
	}

	// 5. Re-entering managed mode from a custom relay auto-migrates persisted custom URL/token back to plugin default;
	//    and in LAN-only mode (no defaultRelayUrl) with historical enabled=true + custom URL, reset-to-default clears it cleanly.
	mgr.SetPolicy(relay.Policy{DisablePublicRelay: true, DefaultRelayURL: intranetSrv.URL})
	if _, err := mgr.UpdateConfig(nil, &customURL, &tok, nil); err != nil {
		t.Fatalf("re-seed custom relay: %v", err)
	}
	mgr.SetPolicy(relay.Policy{DisableRemoteDevices: true, DisablePublicRelay: true, DefaultRelayURL: intranetSrv.URL})
	if st := mgr.Status(); st.UsingCustom || st.HasToken || st.RelayURL != intranetSrv.URL || mgr.RelayAuthToken() != "" {
		t.Fatalf("expected live managed policy reload to clear custom relay, got %+v tok=%q", st, mgr.RelayAuthToken())
	}
	enTrue := true
	mgr.SetPolicy(relay.Policy{DisablePublicRelay: true})
	if _, err := mgr.UpdateConfig(&enTrue, &customURL, &tok, nil); err != nil {
		t.Fatalf("seed custom+enabled before LAN-only policy: %v", err)
	}
	mgr.SetPolicy(relay.Policy{DisableRemoteDevices: true, DisablePublicRelay: true})
	var lanReset relay.StatusView
	mustJSON(t, doReq(t, h, http.MethodPut, "/api/v1/relay/config", map[string]any{"relayUrl": "", "clearToken": true}), http.StatusOK, &lanReset)
	if lanReset.UsingCustom || lanReset.HasToken || lanReset.RelayURL != "" {
		t.Fatalf("expected LAN-only reset-to-default to clear custom relay, got %+v", lanReset)
	}
}

func TestDeviceClientVoucherHTTPBoundary(t *testing.T) {
	t.Parallel()
	srv, _ := newTestSecurityServer(t)
	mgr, err := relay.NewManager(filepath.Join(t.TempDir(), "relay.json"), srv.Handler(), "test-1.0")
	if err != nil {
		t.Fatalf("new relay manager: %v", err)
	}
	t.Cleanup(mgr.Close)
	srv.SetRelayManager(mgr)
	h := srv.Handler()

	en := true
	dummyRelay := "http://127.0.0.1:1"
	if _, err := mgr.UpdateConfig(&en, &dummyRelay, nil, nil); err != nil {
		t.Fatalf("UpdateConfig: %v", err)
	}
	peerKey, err := relay.GenerateIdentityKey()
	if err != nil {
		t.Fatalf("GenerateIdentityKey: %v", err)
	}
	peerID := peerKey.DeviceID()
	if _, err := mgr.UpsertNode(relay.OwnedNode{
		DeviceID: peerID,
		SignPub:  relay.B64U(peerKey.PublicBytes()),
		Name:     "MacAir",
	}); err != nil {
		t.Fatalf("UpsertNode: %v", err)
	}

	// Non-tunnel local request must be rejected with 403.
	if rec := doReq(t, h, http.MethodPost, "/api/v1/devices/"+peerID+"/voucher", nil); rec.Code != http.StatusForbidden {
		t.Fatalf("local POST voucher expected 403, got %d %s", rec.Code, rec.Body.String())
	}

	// Remote tunnel without authenticated client ID must be rejected with 403.
	reqNoClient := httptest.NewRequest(http.MethodPost, "/api/v1/devices/"+peerID+"/voucher", nil)
	reqNoClient = reqNoClient.WithContext(relay.WithRemoteTunnel(reqNoClient.Context()))
	recNoClient := httptest.NewRecorder()
	h.ServeHTTP(recNoClient, reqNoClient)
	if recNoClient.Code != http.StatusForbidden {
		t.Fatalf("tunnel without clientID expected 403, got %d %s", recNoClient.Code, recNoClient.Body.String())
	}

	// Unknown remote client ID must be rejected with 403.
	reqUnknown := httptest.NewRequest(http.MethodPost, "/api/v1/devices/"+peerID+"/voucher", nil)
	reqUnknown = reqUnknown.WithContext(relay.WithRemoteClientID(relay.WithRemoteTunnel(reqUnknown.Context()), "not-paired"))
	recUnknown := httptest.NewRecorder()
	h.ServeHTTP(recUnknown, reqUnknown)
	if recUnknown.Code != http.StatusForbidden {
		t.Fatalf("unpaired remote client expected 403, got %d %s", recUnknown.Code, recUnknown.Body.String())
	}
}

// serial: mutates package-level relay.DefaultOfficialRelayURL
func TestServerHostPluginDisableWhenUnreachable(t *testing.T) {
	var publicHits atomic.Int32
	srv, st, mgr, _, _ := setupOfficialRelayServer(t, func() { publicHits.Add(1) })
	tmpDir := t.TempDir()

	intranetHub := relay.NewHub("", nil, "intranet-probe-1.0")
	if err := intranetHub.EnableRooms(filepath.Join(tmpDir, "rooms"), relay.RoomStoreOptions{}); err != nil {
		t.Fatalf("enable intranet rooms: %v", err)
	}
	t.Cleanup(intranetHub.Close)
	intranetSrv := httptest.NewServer(intranetHub.Handler())
	t.Cleanup(intranetSrv.Close)

	var probeReachable atomic.Bool
	var probeCalls atomic.Int32
	srv.remoteState.relayProbeFn = func(_ context.Context, baseURL string) bool {
		probeCalls.Add(1)
		if baseURL != intranetSrv.URL {
			return false
		}
		return probeReachable.Load()
	}

	bundledDir := filepath.Join(tmpDir, "bundled-plugins")
	extDir := filepath.Join(bundledDir, "intranet-relay-probe")
	if err := os.MkdirAll(extDir, 0o755); err != nil {
		t.Fatal(err)
	}
	mfBytes, _ := json.Marshal(plugins.Manifest{
		SchemaVersion: plugins.ExtensionSchemaVer, ID: "intranet-relay-probe", Name: "Intranet Relay Probe", Version: "1.0.0", Kind: "extension",
		Host: &plugins.HostSpec{Relay: &plugins.HostRelaySpec{
			DisablePublicRelay:      true,
			DefaultRelayURL:         intranetSrv.URL,
			PreferDirectFriendTopic: true,
			DisableWhenUnreachable:  true,
		}},
	})
	if err := os.WriteFile(filepath.Join(extDir, plugins.ManifestFileName), mfBytes, 0o644); err != nil {
		t.Fatal(err)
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
	srv.SetFriendsManager(friendsMgr)
	srv.SetGroupsManager(friends.NewGroupManager(st, mgr, filepath.Join(tmpDir, "attachments")))
	socialMgr, err := friends.NewSocialManager(filepath.Join(tmpDir, "social.json"), mgr)
	if err != nil {
		t.Fatalf("new social manager: %v", err)
	}
	srv.SetSocialManager(socialMgr)

	waitProbe := func(minCalls int32) {
		t.Helper()
		deadline := time.Now().Add(3 * time.Second)
		for time.Now().Before(deadline) {
			if probeCalls.Load() >= minCalls {
				srv.remoteState.relayProbeMu.Lock()
				done := srv.remoteState.relayProbeDone && !srv.remoteState.relayProbeInFlight
				srv.remoteState.relayProbeMu.Unlock()
				if done {
					return
				}
			}
			time.Sleep(10 * time.Millisecond)
		}
		t.Fatalf("timed out waiting for relay reachability probe (calls=%d)", probeCalls.Load())
	}

	waitProbe(1)
	publicHits.Store(0)
	h := srv.Handler()

	// 1. Unreachable default relay degrades cleanly: remote devices off, relay URL cleared,
	//    cat groups hub unavailable, social plaza disabled, and official public relay untouched.
	var rStatus relay.StatusView
	mustJSON(t, doReq(t, h, http.MethodGet, "/api/v1/relay/status", nil), http.StatusOK, &rStatus)
	if !rStatus.RemoteDisabled || !rStatus.PublicRelayDisabled || rStatus.RelayURL != "" || rStatus.DefaultRelayURL != "" {
		t.Fatalf("expected degraded relay status when unreachable, got %+v", rStatus)
	}
	var health map[string]any
	mustJSON(t, doReq(t, h, http.MethodGet, "/api/v1/health", nil), http.StatusOK, &health)
	if health["remoteDevicesDisabled"] != true || health["publicRelayDisabled"] != true {
		t.Fatalf("expected /api/v1/health to reflect degraded policy, got %+v", health)
	}
	var gSnap friends.GroupSnapshotView
	mustJSON(t, doReq(t, h, http.MethodGet, "/api/v1/groups", nil), http.StatusOK, &gSnap)
	if gSnap.HubAvailable || !gSnap.PublicRelayDisabled || !gSnap.PreferDirectFriendTopic {
		t.Fatalf("expected cat groups disabled when relay unreachable, got %+v", gSnap)
	}
	if ok, _ := socialMgr.Available(); ok {
		t.Fatalf("expected social plaza disabled when relay unreachable")
	}
	if publicHits.Load() != 0 {
		t.Fatalf("expected zero requests to official public relay, got %d", publicHits.Load())
	}

	// 2. When the default relay becomes reachable and plugins reload, policy promotes back cleanly.
	probeReachable.Store(true)
	pm.Reload()
	waitProbe(2)

	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		rStatus = relay.StatusView{}
		mustJSON(t, doReq(t, h, http.MethodGet, "/api/v1/relay/status", nil), http.StatusOK, &rStatus)
		if !rStatus.RemoteDisabled && rStatus.RelayURL == intranetSrv.URL {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	if rStatus.RemoteDisabled || !rStatus.PublicRelayDisabled || rStatus.RelayURL != intranetSrv.URL || rStatus.DefaultRelayURL != intranetSrv.URL {
		t.Fatalf("expected restored intranet relay status when reachable, got %+v", rStatus)
	}
	gSnap = friends.GroupSnapshotView{}
	mustJSON(t, doReq(t, h, http.MethodGet, "/api/v1/groups", nil), http.StatusOK, &gSnap)
	if !gSnap.HubAvailable || !gSnap.PublicRelayDisabled || !gSnap.PreferDirectFriendTopic {
		t.Fatalf("expected cat groups restored when relay reachable, got %+v", gSnap)
	}
	if ok, reason := socialMgr.Available(); !ok {
		t.Fatalf("expected social plaza enabled when relay reachable, reason=%q", reason)
	}
}
