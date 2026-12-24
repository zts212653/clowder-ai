package server

import (
	"bytes"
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

// serial: mutates package-level relay.DefaultOfficialRelayURL
func TestServerRelayAPIAndPairingLifecycle(t *testing.T) {
	// Mutates package-level relay.DefaultOfficialRelayURL; must not run in parallel
	// with other tests that read relay.DefaultRelayHTTPBase().
	officialHub := relay.NewHub("", nil, "official-1.0")
	officialSrv := httptest.NewServer(officialHub.Handler())
	defer officialSrv.Close()
	origDefault := relay.DefaultOfficialRelayURL
	relay.DefaultOfficialRelayURL = officialSrv.URL
	t.Cleanup(func() { relay.DefaultOfficialRelayURL = origDefault })

	srv, _ := newTestSecurityServer(t)
	cfgPath := filepath.Join(t.TempDir(), "relay.json")
	mgr, err := relay.NewManager(cfgPath, srv.Handler(), "test-1.0")
	if err != nil {
		t.Fatalf("new relay manager: %v", err)
	}
	defer mgr.Close()
	srv.SetRelayManager(mgr)
	h := srv.Handler()

	// 1. Initial status returns generated deviceId & fingerprint, disabled by default, with official relay ready.
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/relay/status", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("GET status: %d %s", rec.Code, rec.Body.String())
	}
	var st relay.StatusView
	if err := json.Unmarshal(rec.Body.Bytes(), &st); err != nil {
		t.Fatalf("decode status: %v", err)
	}
	if st.Enabled || st.DeviceID == "" || st.Fingerprint == "" || st.UsingCustom || st.RelayURL != officialSrv.URL || st.DefaultRelayURL != officialSrv.URL {
		t.Fatalf("unexpected initial status: %+v", st)
	}

	// 2. Enabling without relayUrl succeeds immediately using the built-in official relay.
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodPut, "/api/v1/relay/config", bytes.NewBufferString(`{"enabled":true}`)))
	if rec.Code != http.StatusOK {
		t.Fatalf("expected 200 when enabling with built-in official relay, got %d %s", rec.Code, rec.Body.String())
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &st); err != nil {
		t.Fatalf("decode zero-config status: %v", err)
	}
	if !st.Enabled || st.UsingCustom || st.RelayURL != officialSrv.URL {
		t.Fatalf("unexpected zero-config enabled status: %+v", st)
	}

	// 2b. Pairing works immediately on the official relay without any custom relay setup.
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/api/v1/relay/pair", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("POST pair on official relay: %d %s", rec.Code, rec.Body.String())
	}
	var officialPair relay.ActivePairing
	if err := json.Unmarshal(rec.Body.Bytes(), &officialPair); err != nil {
		t.Fatalf("decode official pair: %v", err)
	}
	if !strings.HasPrefix(officialPair.URL, officialSrv.URL+"/#pair=") || !strings.Contains(officialPair.QRSVG, "<svg") {
		t.Fatalf("unexpected official pairing response: url=%q", officialPair.URL)
	}

	// 3. Configure custom relayUrl + token + deviceName.
	hub := relay.NewHub("tok123", nil, "test-1.0")
	hubSrv := httptest.NewServer(hub.Handler())
	defer hubSrv.Close()

	cfgBody, _ := json.Marshal(map[string]any{
		"enabled":    true,
		"relayUrl":   hubSrv.URL,
		"token":      "tok123",
		"deviceName": "办公室 Mac Mini",
	})
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodPut, "/api/v1/relay/config", bytes.NewReader(cfgBody)))
	if rec.Code != http.StatusOK {
		t.Fatalf("PUT config: %d %s", rec.Code, rec.Body.String())
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &st); err != nil {
		t.Fatalf("decode updated status: %v", err)
	}
	if !st.Enabled || !st.UsingCustom || !st.HasToken || st.DeviceName != "办公室 Mac Mini" || st.RelayURL != hubSrv.URL || st.CustomRelayURL != hubSrv.URL {
		t.Fatalf("unexpected updated status: %+v", st)
	}

	// 4. Create one-time QR pairing ticket on custom relay.
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/api/v1/relay/pair", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("POST pair: %d %s", rec.Code, rec.Body.String())
	}
	var pair relay.ActivePairing
	if err := json.Unmarshal(rec.Body.Bytes(), &pair); err != nil {
		t.Fatalf("decode pair: %v", err)
	}
	if !strings.HasPrefix(pair.URL, hubSrv.URL+"/#pair=") || !strings.Contains(pair.QRSVG, "<svg") {
		t.Fatalf("unexpected pairing response: url=%q", pair.URL)
	}

	// 4b. Resetting relayUrl to empty restores the official relay and clears custom token.
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodPut, "/api/v1/relay/config", bytes.NewBufferString(`{"relayUrl":""}`)))
	if rec.Code != http.StatusOK {
		t.Fatalf("PUT reset config: %d %s", rec.Code, rec.Body.String())
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &st); err != nil {
		t.Fatalf("decode reset status: %v", err)
	}
	if st.UsingCustom || st.CustomRelayURL != "" || st.HasToken || st.RelayURL != officialSrv.URL {
		t.Fatalf("expected reset to official relay, got %+v", st)
	}

	// 5. Renaming or revoking non-existent client returns 404; empty name returns 400.
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodPatch, "/api/v1/relay/clients/nonexistent", bytes.NewBufferString(`{"name":"我的主力机"}`)))
	if rec.Code != http.StatusNotFound {
		t.Fatalf("expected 404 for renaming nonexistent client, got %d", rec.Code)
	}
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodPatch, "/api/v1/relay/clients/nonexistent", bytes.NewBufferString(`{"name":"   "}`)))
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 for empty client name, got %d", rec.Code)
	}
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodDelete, "/api/v1/relay/clients/nonexistent", nil))
	if rec.Code != http.StatusNotFound {
		t.Fatalf("expected 404 for nonexistent client, got %d", rec.Code)
	}
}

// serial: mutates package-level relay.DefaultOfficialRelayURL
func TestServerRelayConfigValidationHTTP(t *testing.T) {
	officialHub := relay.NewHub("", nil, "official-1.0")
	officialSrv := httptest.NewServer(officialHub.Handler())
	defer officialSrv.Close()
	origDefault := relay.DefaultOfficialRelayURL
	relay.DefaultOfficialRelayURL = officialSrv.URL
	t.Cleanup(func() { relay.DefaultOfficialRelayURL = origDefault })

	srv, _ := newTestSecurityServer(t)
	cfgPath := filepath.Join(t.TempDir(), "relay.json")
	mgr, err := relay.NewManager(cfgPath, srv.Handler(), "test-1.0")
	if err != nil {
		t.Fatalf("new relay manager: %v", err)
	}
	defer mgr.Close()
	srv.SetRelayManager(mgr)
	h := srv.Handler()

	// Invalid relayUrl inputs must return 400 and leave persisted config unchanged.
	for _, bad := range []string{
		"not-a-url",
		"https://not-a-url",
		"not a url",
		"ftp://relay.example.com",
		"http://127.0.0.1:99999",
		"http://127.0.0.1:0",
		"http://127.0.0.1:",
	} {
		body, _ := json.Marshal(map[string]any{"enabled": true, "relayUrl": bad})
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, httptest.NewRequest(http.MethodPut, "/api/v1/relay/config", bytes.NewReader(body)))
		if rec.Code != http.StatusBadRequest {
			t.Fatalf("relayUrl=%q expected 400, got %d %s", bad, rec.Code, rec.Body.String())
		}
		if !strings.Contains(strings.ToLower(rec.Body.String()), "relayurl") {
			t.Fatalf("relayUrl=%q expected error mentioning relayUrl, got %s", bad, rec.Body.String())
		}
	}

	st := mgr.Status()
	if st.Enabled || st.UsingCustom || st.CustomRelayURL != "" || st.RelayURL != officialSrv.URL {
		t.Fatalf("invalid updates must not alter relay status, got %+v", st)
	}

	// Valid custom relayUrl succeeds, and empty relayUrl resets to official default.
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodPut, "/api/v1/relay/config", bytes.NewBufferString(`{"relayUrl":"ws://localhost:9000/relay/ws"}`)))
	if rec.Code != http.StatusOK {
		t.Fatalf("expected valid ws relayUrl to succeed, got %d %s", rec.Code, rec.Body.String())
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &st); err != nil {
		t.Fatalf("decode status: %v", err)
	}
	if !st.UsingCustom || st.CustomRelayURL != "http://localhost:9000" {
		t.Fatalf("expected normalized custom relayUrl http://localhost:9000, got %+v", st)
	}

	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodPut, "/api/v1/relay/config", bytes.NewBufferString(`{"relayUrl":""}`)))
	if rec.Code != http.StatusOK {
		t.Fatalf("expected empty relayUrl reset to succeed, got %d %s", rec.Code, rec.Body.String())
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &st); err != nil {
		t.Fatalf("decode reset status: %v", err)
	}
	if st.UsingCustom || st.CustomRelayURL != "" || st.RelayURL != officialSrv.URL {
		t.Fatalf("expected reset to official relay, got %+v", st)
	}

	// Regression (#284): valid relayUrl + token paired with overlong deviceName returns 400
	// and must not pollute in-memory status or leak to relay.json on subsequent valid saves.
	badBody, _ := json.Marshal(map[string]any{
		"relayUrl":   "http://127.0.0.1:9",
		"token":      "secret-rejected-token",
		"deviceName": strings.Repeat("x", store.MaxTitleRunes+1),
	})
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodPut, "/api/v1/relay/config", bytes.NewReader(badBody)))
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 for overlong deviceName, got %d %s", rec.Code, rec.Body.String())
	}

	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/relay/status", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("GET status after 400: %d %s", rec.Code, rec.Body.String())
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &st); err != nil {
		t.Fatalf("decode status after 400: %v", err)
	}
	if st.UsingCustom || st.HasToken || st.CustomRelayURL != "" || st.RelayURL != officialSrv.URL {
		t.Fatalf("rejected PUT polluted in-memory status: %+v", st)
	}

	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodPut, "/api/v1/relay/config", bytes.NewBufferString(`{"enabled":false}`)))
	if rec.Code != http.StatusOK {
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

func TestListMessagesCompactAndPagination(t *testing.T) {
	t.Parallel()
	srv, st := newTestSecurityServer(t)
	h := srv.Handler()
	ctx := t.Context()

	tp, err := st.CreateTopic(ctx, store.Topic{Title: "Mobile Perf"}, nil)
	if err != nil {
		t.Fatalf("create topic: %v", err)
	}
	huge := strings.Repeat("x", 1500)
	for i := 0; i < 4; i++ {
		msg := store.Message{
			TopicID:    tp.ID,
			Channel:    store.ChannelPublic,
			SenderType: store.SenderAgent,
			SenderName: "斑斑",
			Content:    "reply",
			Thinking:   huge,
			ToolEvents: []store.ToolEvent{{ID: "t1", Type: "tool_use", ToolName: "run", Input: huge, Output: huge}},
			Status:     store.StatusComplete,
		}
		if _, err := st.CreateMessage(ctx, msg); err != nil {
			t.Fatalf("create msg %d: %v", i, err)
		}
	}
	// Also insert a DM message that compact mode must strip.
	dm := store.Message{
		TopicID:    tp.ID,
		Channel:    store.ChannelDM,
		SenderType: store.SenderAgent,
		Content:    "secret dm",
		Status:     store.StatusComplete,
	}
	if _, err := st.CreateMessage(ctx, dm); err != nil {
		t.Fatalf("create dm: %v", err)
	}

	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/topics/"+tp.ID+"/messages?compact=1&limit=2", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("compact list: %d %s", rec.Code, rec.Body.String())
	}
	var page1 struct {
		Messages  []store.Message `json:"messages"`
		HasMore   bool            `json:"hasMore"`
		OldestSeq int64           `json:"oldestSeq"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &page1); err != nil {
		t.Fatalf("decode page1: %v", err)
	}
	if len(page1.Messages) != 2 || !page1.HasMore || page1.OldestSeq <= 0 {
		t.Fatalf("unexpected page1: len=%d hasMore=%v oldest=%d", len(page1.Messages), page1.HasMore, page1.OldestSeq)
	}
	for _, m := range page1.Messages {
		if m.Channel == store.ChannelDM {
			t.Fatalf("compact mode leaked DM message")
		}
		if len([]rune(m.Thinking)) > 1205 {
			t.Fatalf("expected thinking truncated, got %d runes", len([]rune(m.Thinking)))
		}
		if len(m.ToolEvents) != 1 || len([]rune(m.ToolEvents[0].Output)) > 405 {
			t.Fatalf("expected tool output truncated, got %d runes", len([]rune(m.ToolEvents[0].Output)))
		}
	}

	// Fetch older page via beforeSeq.
	rec2 := httptest.NewRecorder()
	h.ServeHTTP(rec2, httptest.NewRequest(http.MethodGet, "/api/v1/topics/"+tp.ID+"/messages?compact=1&limit=2&beforeSeq="+strconv.FormatInt(page1.OldestSeq, 10), nil))
	if rec2.Code != http.StatusOK {
		t.Fatalf("older page: %d %s", rec2.Code, rec2.Body.String())
	}
	var page2 struct {
		Messages []store.Message `json:"messages"`
		HasMore  bool            `json:"hasMore"`
	}
	if err := json.Unmarshal(rec2.Body.Bytes(), &page2); err != nil {
		t.Fatalf("decode page2: %v", err)
	}
	if len(page2.Messages) != 2 || page2.HasMore {
		t.Fatalf("unexpected page2: len=%d hasMore=%v", len(page2.Messages), page2.HasMore)
	}
}

// serial: mutates package-level relay.DefaultOfficialRelayURL
func TestServerHostPluginRelayPolicyEnforcementAndFriendsLANOnly(t *testing.T) {
	var publicHits atomic.Int32
	officialHub := relay.NewHub("", nil, "official-1.0")
	officialSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		publicHits.Add(1)
		officialHub.Handler().ServeHTTP(w, r)
	}))
	defer officialSrv.Close()
	origDefault := relay.DefaultOfficialRelayURL
	relay.DefaultOfficialRelayURL = officialSrv.URL
	t.Cleanup(func() { relay.DefaultOfficialRelayURL = origDefault })

	srv, st := newTestSecurityServer(t)
	tmpDir := t.TempDir()

	// Seed a bundled host extension declaring intranet relay policy.
	bundledDir := filepath.Join(tmpDir, "bundled-plugins")
	extDir := filepath.Join(bundledDir, "intranet-policy")
	if err := os.MkdirAll(extDir, 0o755); err != nil {
		t.Fatal(err)
	}
	mfBytes, _ := json.Marshal(plugins.Manifest{
		SchemaVersion: plugins.ExtensionSchemaVer,
		ID:            "intranet-policy",
		Name:          "Intranet Policy",
		Version:       "1.0.0",
		Kind:          "extension",
		Host: &plugins.HostSpec{
			Relay: &plugins.HostRelaySpec{
				DisableRemoteDevices: true,
				DisablePublicRelay:   true,
			},
		},
	})
	if err := os.WriteFile(filepath.Join(extDir, plugins.ManifestFileName), mfBytes, 0o644); err != nil {
		t.Fatal(err)
	}

	// Pre-populate relay.json with enabled=true to prove host policy overrides historical local state.
	relayPath := filepath.Join(tmpDir, "relay.json")
	mgr, err := relay.NewManager(relayPath, srv.Handler(), "test-1.0")
	if err != nil {
		t.Fatalf("new relay manager: %v", err)
	}
	defer mgr.Close()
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
	groupsMgr := friends.NewGroupManager(st, mgr, filepath.Join(tmpDir, "attachments"))
	srv.SetGroupsManager(groupsMgr)
	mgr.Start()
	friendsMgr.Start()
	if port := friendsMgr.Snapshot(context.Background()).EffectivePort; port > 0 {
		extra := []string{"127.0.0.1:" + strconv.Itoa(port)}
		if _, err := friendsMgr.UpdateProfile(context.Background(), nil, nil, nil, nil, nil, nil, &extra); err != nil {
			t.Fatalf("set loopback lan addr: %v", err)
		}
	}

	// Reset hit counter after pre-policy seeding to verify zero outbound public relay traffic under policy.
	publicHits.Store(0)
	h := srv.Handler()

	// 1. Health endpoint advertises both policy flags for instant UI hiding.
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/health", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("GET health: %d %s", rec.Code, rec.Body.String())
	}
	var health map[string]any
	if err := json.Unmarshal(rec.Body.Bytes(), &health); err != nil {
		t.Fatalf("decode health: %v", err)
	}
	if health["remoteDevicesDisabled"] != true || health["publicRelayDisabled"] != true {
		t.Fatalf("expected health policy flags true, got %+v", health)
	}

	// 2. Relay status reports disabled + empty public relay URL even though relay.json had enabled=true.
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/relay/status", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("GET relay status: %d %s", rec.Code, rec.Body.String())
	}
	var rStatus relay.StatusView
	if err := json.Unmarshal(rec.Body.Bytes(), &rStatus); err != nil {
		t.Fatalf("decode relay status: %v", err)
	}
	if rStatus.Enabled || rStatus.Connected || !rStatus.RemoteDisabled || !rStatus.PublicRelayDisabled || rStatus.RelayURL != "" || rStatus.DefaultRelayURL != "" {
		t.Fatalf("unexpected relay status under policy: %+v", rStatus)
	}

	// 3. All mutating /api/v1/relay/* endpoints reject with 403 Forbidden.
	for _, tc := range []struct {
		method string
		path   string
		body   string
	}{
		{http.MethodPut, "/api/v1/relay/config", `{"enabled":true}`},
		{http.MethodPost, "/api/v1/relay/pair", ""},
		{http.MethodPatch, "/api/v1/relay/clients/c1", `{"name":"phone"}`},
		{http.MethodDelete, "/api/v1/relay/clients/c1", ""},
	} {
		rec = httptest.NewRecorder()
		h.ServeHTTP(rec, httptest.NewRequest(tc.method, tc.path, bytes.NewBufferString(tc.body)))
		if rec.Code != http.StatusForbidden {
			t.Fatalf("%s %s expected 403, got %d %s", tc.method, tc.path, rec.Code, rec.Body.String())
		}
	}

	// 4. Cat Friends snapshot shows LAN-only mode, creates offline invite with zero public relay calls.
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/friends", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("GET friends: %d %s", rec.Code, rec.Body.String())
	}
	var fSnap friends.SnapshotView
	if err := json.Unmarshal(rec.Body.Bytes(), &fSnap); err != nil {
		t.Fatalf("decode friends snapshot: %v", err)
	}
	if !fSnap.PublicRelayDisabled || fSnap.RelayURL != "" || fSnap.RelayConnected {
		t.Fatalf("unexpected friends snapshot under policy: %+v", fSnap)
	}

	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/friends/card", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("GET friends card: %d %s", rec.Code, rec.Body.String())
	}
	var card friends.FriendCard
	if err := json.Unmarshal(rec.Body.Bytes(), &card); err != nil {
		t.Fatalf("decode friends card: %v", err)
	}
	if card.Mode != "card" || card.RelayURL != "" || !strings.HasPrefix(card.CardCode, "clowder-card://") {
		t.Fatalf("expected offline LAN-only card, got mode=%q relayUrl=%q cardCode=%q", card.Mode, card.RelayURL, card.CardCode)
	}

	// 5. Bare Friend ID fails fast with clear message without touching public relay.
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/api/v1/friends/add", bytes.NewBufferString(`{"code":"8F3A-C91D-2B04-7E11"}`)))
	if rec.Code != http.StatusBadRequest || !strings.Contains(rec.Body.String(), "禁用公网中继") {
		t.Fatalf("expected clear public-relay-disabled error for Friend ID, got %d %s", rec.Code, rec.Body.String())
	}
	if hits := publicHits.Load(); hits != 0 {
		t.Fatalf("expected 0 outbound requests to public relay under policy, got %d", hits)
	}

	// 6. Verify second LAN-only peer can send request + get approved via offline card with zero public relay calls.
	peerDir := t.TempDir()
	peerRelay, err := relay.NewManager(filepath.Join(peerDir, "relay.json"), http.NotFoundHandler(), "peer-1.0")
	if err != nil {
		t.Fatal(err)
	}
	defer peerRelay.Close()
	peerRelay.SetPolicy(relay.Policy{DisableRemoteDevices: true, DisablePublicRelay: true})
	peerFriends, err := friends.NewManager(filepath.Join(peerDir, "friends.json"), peerRelay, func(context.Context) ([]store.Agent, error) {
		return nil, nil
	})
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
	peerSnap := peerFriends.Snapshot(context.Background())
	if len(peerSnap.Friends) != 1 || peerSnap.Friends[0].Name != "LAN同事" {
		t.Fatalf("expected LAN friend synced on peer: %+v", peerSnap.Friends)
	}
	if hits := publicHits.Load(); hits != 0 {
		t.Fatalf("expected 0 public relay requests after LAN friend pairing, got %d", hits)
	}

	// 7. Under intranet policy with no self-hosted relay, Cat Groups are disabled (even with an
	//    explicit public hubUrl override), while opening a friend chat falls back cleanly to the
	//    LAN-direct friend topic and delivers messages over LAN with zero public relay traffic.
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/groups", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("GET groups: %d %s", rec.Code, rec.Body.String())
	}
	var gSnap friends.GroupSnapshotView
	if err := json.Unmarshal(rec.Body.Bytes(), &gSnap); err != nil {
		t.Fatalf("decode groups snapshot: %v", err)
	}
	if gSnap.HubAvailable || !gSnap.PublicRelayDisabled {
		t.Fatalf("expected groups disabled under LAN-only policy, got %+v", gSnap)
	}

	for _, payload := range []string{
		`{"name":"内网禁群"}`,
		`{"name":"绕过尝试","hubUrl":"https://public-hub.example.com"}`,
	} {
		rec = httptest.NewRecorder()
		h.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/api/v1/groups", bytes.NewBufferString(payload)))
		if rec.Code != http.StatusForbidden {
			t.Fatalf("POST /api/v1/groups (%s) expected 403 under intranet policy, got %d %s", payload, rec.Code, rec.Body.String())
		}
	}

	peerDevID := peerRelay.Identity().DeviceID()
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/api/v1/friends/"+peerDevID+"/topic", bytes.NewBufferString("{}")))
	if rec.Code != http.StatusOK {
		t.Fatalf("LAN fallback POST /api/v1/friends/{id}/topic expected 200, got %d %s", rec.Code, rec.Body.String())
	}
	var lanTopic store.Topic
	if err := json.Unmarshal(rec.Body.Bytes(), &lanTopic); err != nil {
		t.Fatalf("decode lan friend topic: %v", err)
	}
	if !store.IsFriendTopicExternalKey(lanTopic.ExternalKey) {
		t.Fatalf("expected LAN-only friend open to fall back to clowder:friend:* topic, got %q", lanTopic.ExternalKey)
	}
	if hits := publicHits.Load(); hits != 0 {
		t.Fatalf("expected 0 public relay requests after groups block and LAN friend topic fallback, got %d", hits)
	}
}
