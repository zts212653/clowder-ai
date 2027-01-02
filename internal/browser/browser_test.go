package browser

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/coder/websocket"
)

func TestExtensionIDMatchesManifestKey(t *testing.T) {
	t.Parallel()
	got, err := ExtensionIDFromManifest()
	if err != nil {
		t.Fatalf("ExtensionIDFromManifest: %v", err)
	}
	if got != ExtensionID {
		t.Fatalf("ExtensionID mismatch: const=%q manifest=%q", ExtensionID, got)
	}
	if ExtensionVersion() == "" {
		t.Fatal("expected non-empty ExtensionVersion")
	}
}

func TestWriteExtensionIdempotent(t *testing.T) {
	t.Parallel()
	dir := filepath.Join(t.TempDir(), "Clowder Browser Extension")
	if err := Write(dir, "http://127.0.0.1:4567"); err != nil {
		t.Fatalf("Write: %v", err)
	}
	cfgBytes, err := os.ReadFile(filepath.Join(dir, "config.js"))
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(cfgBytes), `ws://127.0.0.1:4567`) {
		t.Fatalf("unexpected config.js: %s", cfgBytes)
	}
	manifestBytes, err := os.ReadFile(filepath.Join(dir, "manifest.json"))
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(manifestBytes), `"Clowder Browser"`) {
		t.Fatalf("unexpected manifest.json: %s", manifestBytes)
	}

	// Second Write with same URL should leave mtime untouched
	st1, _ := os.Stat(filepath.Join(dir, "background.js"))
	time.Sleep(15 * time.Millisecond)
	if err := Write(dir, "http://127.0.0.1:4567"); err != nil {
		t.Fatal(err)
	}
	st2, _ := os.Stat(filepath.Join(dir, "background.js"))
	if !st1.ModTime().Equal(st2.ModTime()) {
		t.Fatalf("expected unchanged file not to be rewritten")
	}
}

func TestDiffSnapshots(t *testing.T) {
	t.Parallel()
	prev := "- heading \"Inbox\"\n- button \"Compose\" [ref=e1]\n- text \"Unread: 3\""
	curr := "- heading \"Inbox\"\n- button \"Compose\" [ref=e1]\n- text \"Unread: 2\""
	out, isDiff := diffSnapshots(prev, curr)
	if !isDiff {
		t.Fatalf("expected incremental diff, got full:\n%s", out)
	}
	if !strings.Contains(out, `- - text "Unread: 3"`) || !strings.Contains(out, `+ - text "Unread: 2"`) {
		t.Fatalf("unexpected diff output:\n%s", out)
	}
	cut := curr + "\n... (truncated)"
	for _, before := range []string{cut, prev + "\n... (truncated)"} {
		if summary, _ := diffSnapshots(before, cut); !strings.Contains(summary, "truncated") {
			t.Fatalf("lost truncation: %s", summary)
		}
	}
	same, isDiff2 := diffSnapshots(curr, curr)
	if !isDiff2 || !strings.Contains(same, "unconfirmed") {
		t.Fatalf("expected no page changes, got %q (%v)", same, isDiff2)
	}
}

func TestRelayMCPAndThreeLayerAutoReap(t *testing.T) {
	t.Setenv("CLOWDER_AGENT_ID", "agent-test")
	relay := NewRelay()

	defer relay.Close()
	relay.SetConfig(Config{IdleTimeoutSec: 2, MaxTabsPerSession: 2})

	mux := http.NewServeMux()
	mux.HandleFunc("GET /api/v1/browser/ws", relay.ServeWS)
	mux.HandleFunc("POST /api/v1/browser/mcp", relay.ServeMCP)
	mux.HandleFunc("DELETE /api/v1/browser/sessions/{id}", func(w http.ResponseWriter, r *http.Request) {
		closed := relay.CloseSession(r.Context(), r.PathValue("id"))
		_ = json.NewEncoder(w).Encode(map[string]int{"closed": closed})
	})
	srv := httptest.NewServer(mux)
	defer srv.Close()

	// Connect a mock extension WebSocket client
	wsURL := "ws" + strings.TrimPrefix(srv.URL, "http") + "/api/v1/browser/ws"
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	conn, _, err := websocket.Dial(ctx, wsURL, &websocket.DialOptions{HTTPHeader: http.Header{"Origin": {ExtensionOrigin}}})
	if err != nil {
		t.Fatalf("dial ws: %v", err)
	}
	defer conn.CloseNow()

	var (
		mu             sync.Mutex
		ownedTabs      = map[int]string{} // tabId -> sessionId
		nextTabID      = 100
		reapedSessions []string
		reapedTabIDs   []int
		reapDoneCh     = make(chan string, 10)
	)

	sendMock := func(v any) {
		b, _ := json.Marshal(v)
		_ = conn.Write(ctx, websocket.MessageText, b)
	}
	sendMock(map[string]any{"type": "hello", "browser": "Chrome", "version": "0.1.0", "managedCount": 0})

	// Mock extension loop
	go func() {
		for {
			_, data, err := conn.Read(ctx)
			if err != nil {
				return
			}
			var msg map[string]any
			if json.Unmarshal(data, &msg) != nil {
				continue
			}
			switch msg["type"] {
			case "call":
				id, _ := msg["id"].(string)
				sid, _ := msg["sessionId"].(string)
				tool, _ := msg["tool"].(string)
				args, _ := msg["args"].(map[string]any)
				mu.Lock()
				var res map[string]any
				if strings.HasPrefix(sid, "stdio-") && msg["agentId"] != "agent-test" {
					t.Error("missing agent identity")
				}
				if tool == "browser_tabs" && args["action"] == "new" {
					nextTabID++
					tid := nextTabID
					ownedTabs[tid] = sid
					res = map[string]any{
						"tabId":        tid,
						"ownedTabId":   tid,
						"url":          args["url"],
						"title":        "Mock Page",
						"snapshot":     "- heading \"Mock\"\n- button \"Go\" [ref=e1]",
						"fullSnapshot": true,
					}
				} else if tool == "browser_click" {
					// Return modified snapshot to verify incremental diff
					var tid int
					for k, s := range ownedTabs {
						if s == sid {
							tid = k
						}
					}
					res = map[string]any{
						"tabId":      tid,
						"ownedTabId": tid,
						"url":        "https://example.com",
						"title":      "Mock Page",
						"snapshot":   "- heading \"Mock\"\n- button \"Done\" [ref=e1]",
					}
				} else {
					res = map[string]any{"text": "ok"}
				}
				mu.Unlock()
				sendMock(map[string]any{"type": "result", "id": id, "result": res})

			case "reap_tabs":
				rawIDs, _ := msg["tabIds"].([]any)
				mu.Lock()
				var closed []int
				for _, x := range rawIDs {
					tid := int(x.(float64))
					if _, ok := ownedTabs[tid]; ok {
						delete(ownedTabs, tid)
						closed = append(closed, tid)
						reapedTabIDs = append(reapedTabIDs, tid)
					}
				}
				mu.Unlock()
				if id, _ := msg["id"].(string); id != "" {
					sendMock(map[string]any{"type": "result", "id": id, "result": map[string]any{"closedTabIds": closed}})
				}
				reapDoneCh <- "reap_tabs"

			case "reap_session":
				sid, _ := msg["sessionId"].(string)
				mu.Lock()
				var closed []int
				for tid, s := range ownedTabs {
					if s == sid {
						delete(ownedTabs, tid)
						closed = append(closed, tid)
					}
				}
				reapedSessions = append(reapedSessions, sid)
				mu.Unlock()
				if id, _ := msg["id"].(string); id != "" {
					sendMock(map[string]any{"type": "result", "id": id, "result": map[string]any{"closedTabIds": closed}})
				}
				reapDoneCh <- "reap_session:" + sid
			}
		}
	}()

	// Wait until relay registers the extension
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		if relay.Status().Connected {
			break
		}
		time.Sleep(15 * time.Millisecond)
	}
	if !relay.Status().Connected {
		t.Fatal("extension did not register as connected")
	}

	// 1. Test stdio bridge: initialize + tools/list + open 3 tabs (maxTabs=2 => 1st tab LRU-evicted) + exit reaps remaining tabs
	stdioInput := strings.Join([]string{
		`{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}`,
		`{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}`,
		`{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"browser_tabs","arguments":{"action":"new","url":"https://a.test"}}}`,
		`{"jsonrpc":"2.0","id":4,"method":"tools/call","params":{"name":"browser_tabs","arguments":{"action":"new","url":"https://b.test"}}}`,
		`{"jsonrpc":"2.0","id":5,"method":"tools/call","params":{"name":"browser_tabs","arguments":{"action":"new","url":"https://c.test"}}}`,
	}, "\n") + "\n"

	var stdioOut bytes.Buffer
	if err := ServeStdio(strings.NewReader(stdioInput), &stdioOut, srv.URL); err != nil {
		t.Fatalf("ServeStdio: %v", err)
	}
	lines := strings.Split(strings.TrimSpace(stdioOut.String()), "\n")
	if len(lines) != 5 {
		t.Fatalf("expected 5 JSON-RPC responses, got %d:\n%s", len(lines), stdioOut.String())
	}
	if !strings.Contains(lines[1], `"browser_snapshot"`) {
		t.Fatalf("tools/list missing browser_snapshot: %s", lines[1])
	}

	// Verify Layer 3 (LRU eviction) fired for tab 101 and Layer 1 (session close) reaped remaining tabs on stdio EOF
	select {
	case <-reapDoneCh:
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for auto-reap event")
	}
	time.Sleep(80 * time.Millisecond)

	mu.Lock()
	remaining := len(ownedTabs)
	evictedCount := len(reapedTabIDs)
	reapedSessCount := len(reapedSessions)
	mu.Unlock()
	if evictedCount < 1 {
		t.Fatalf("expected LRU eviction when exceeding maxTabs=2, got reapedTabIDs=%v", reapedTabIDs)
	}
	if reapedSessCount < 1 || remaining != 0 {
		t.Fatalf("expected stdio exit to reap remaining session tabs; reapedSessions=%v remaining=%d", reapedSessions, remaining)
	}

	// 2. Test Layer 2 (idle timeout reaping) + incremental snapshot diff via direct HTTP MCP
	if _, err := relay.Call(ctx, "idle-sess", "browser_tabs", map[string]any{"action": "new", "url": "https://idle.test"}); err != nil {
		t.Fatal(err)
	}
	clickRaw, err := relay.Call(ctx, "idle-sess", "browser_click", map[string]any{"ref": "e1"})
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(clickRaw), "Page changes since last snapshot") {
		t.Fatalf("expected incremental diff after click, got: %s", clickRaw)
	}

	// Advance clock by calling reapIdleSessions with future timestamp
	closed := relay.reapIdleSessions(time.Now().Add(5 * time.Second))
	if closed != 1 {
		t.Fatalf("expected idle reaper to close 1 tab, got %d", closed)
	}
}

func TestDefaultDirUsesUserHomeDir(t *testing.T) {
	home := filepath.Join(t.TempDir(), "host")
	t.Setenv("HOME", home)
	t.Setenv("USERPROFILE", home)

	want := filepath.Join(home, ExtensionFolder)
	if got := DefaultDir(); got != want {
		t.Fatalf("DefaultDir(): got %q, want %q", got, want)
	}
}

func TestDesktopAndExtension(t *testing.T) {
	t.Parallel()
	r := NewRelay()
	t.Cleanup(r.Close)
	srv := httptest.NewServer(http.HandlerFunc(r.ServeWS))
	t.Cleanup(srv.Close)
	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	t.Cleanup(cancel)
	dial := func(h http.Header, want bool) *websocket.Conn {
		c, res, err := websocket.Dial(ctx, "ws"+strings.TrimPrefix(srv.URL, "http"), &websocket.DialOptions{HTTPHeader: h})
		if want {
			if err != nil {
				t.Fatal(err)
			}
			t.Cleanup(func() { c.CloseNow() })
		} else if err == nil || res == nil || res.StatusCode != 403 {
			t.Fatalf("unexpected handshake: %v", err)
		}
		return c
	}
	wait := func(check func() bool) {
		for !check() {
			select {
			case <-ctx.Done():
				t.Fatal(ctx.Err())
			case <-time.After(time.Millisecond):
			}
		}
	}
	const header = "X-Clowder-Desktop-Token"
	auth := http.Header{header: {"test"}}
	dial(auth, false)
	r.SetDesktopToken("test")
	dial(http.Header{header: {"wrong"}}, false)
	dial(http.Header{header: {"test"}, "Origin": {ExtensionOrigin}}, false)
	desktop := dial(auth, true)
	// Registration order is nondeterministic: wait until the desktop socket is
	// actually registered before dialing the extension so the table is stable.
	wait(func() bool {
		b := r.Status().Browsers
		return len(b) == 1 && b[0].Kind == "embedded"
	})
	ext := dial(http.Header{"Origin": {ExtensionOrigin}}, true)
	wait(func() bool { return len(r.Status().Browsers) == 2 })
	if b := r.Status().Browsers; b[0].Kind != "embedded" || b[1].ID != "b1" {
		t.Fatal(b)
	}
	write := func(c *websocket.Conn, v any) {
		data, err := json.Marshal(v)
		if err != nil {
			t.Fatal(err)
		}
		if err = c.Write(ctx, websocket.MessageText, data); err != nil {
			t.Fatal(err)
		}
	}
	call := func(c *websocket.Conn) extToolResult {
		type reply struct {
			raw json.RawMessage
			err error
		}
		done := make(chan reply, 1)
		go func() {
			v, err := r.Call(ctx, "s", "browser_tabs", map[string]any{"action": "list"})
			done <- reply{v, err}
		}()
		_, data, err := c.Read(ctx)
		if err != nil {
			t.Fatal(err)
		}
		var msg wsInbound
		if err = json.Unmarshal(data, &msg); err != nil {
			t.Fatal(err)
		}
		write(c, map[string]any{"type": "result", "id": msg.ID, "result": extToolResult{TabID: 1, OwnedTabID: 1, Snapshot: "- button"}})
		v := <-done
		var result extToolResult
		if v.err != nil || json.Unmarshal(v.raw, &result) != nil {
			t.Fatal(v.err)
		}
		return result
	}
	if v := call(ext); !strings.Contains(v.Text, "embedded") {
		t.Fatal(v)
	}
	write(desktop, map[string]any{"type": "status", "openTabCount": 1, "managedTabs": []any{}})
	wait(func() bool { return r.Status().Browsers[0].OpenTabCount == 1 })
	if v := call(ext); v.Snapshot == "- button" {
		t.Fatal("session drifted")
	}
	if _, err := r.Call(ctx, "s", "browser_tabs", map[string]any{"action": "use", "browser": "embedded"}); err != nil {
		t.Fatal(err)
	}
	if v := call(desktop); v.Snapshot != "- button" {
		t.Fatal(v)
	}
	if _, err := r.Call(ctx, "s", "browser_tabs", map[string]any{"action": "use", "browser": "Chrome"}); err != nil {
		t.Fatal(err)
	}
	if v := call(ext); v.Snapshot == "- button" {
		t.Fatal("extension snapshot lost")
	}
	done := make(chan error, 1)
	go func() { _, err := r.Call(ctx, "s", "browser_snapshot", nil); done <- err }()
	if _, _, err := ext.Read(ctx); err != nil {
		t.Fatal(err)
	}
	ext.CloseNow()
	if err := <-done; err == nil || ctx.Err() != nil {
		t.Fatal("pending call did not fail on disconnect", err)
	}
	wait(func() bool { return len(r.Status().Browsers) == 1 })
	if _, err := r.Call(ctx, "s", "browser_snapshot", nil); err == nil || ctx.Err() != nil {
		t.Fatal("disconnected selection fell through", err)
	}
	go func() { _, err := r.Call(ctx, "desktop", "browser_snapshot", nil); done <- err }()
	if _, _, err := desktop.Read(ctx); err != nil {
		t.Fatal(err)
	}
	replacement := dial(auth, true)
	if err := <-done; err == nil || ctx.Err() != nil {
		t.Fatal("desktop replacement did not cancel pending call", err)
	}
	replacement.CloseNow()
	wait(func() bool { return !r.Status().Connected })
	ext = dial(http.Header{"Origin": {ExtensionOrigin}}, true)
	write(ext, map[string]any{"type": "status", "managedCount": 1, "managedTabs": []managedTabInfo{{TabID: 1, SessionID: "s", LastUsedAt: time.Now().UnixMilli()}}})
	wait(func() bool { return r.Status().ManagedCount == 1 })
	closed := make(chan int, 1)
	go func() { closed <- r.CloseSession(ctx, "s") }()
	_, data, err := ext.Read(ctx)
	if err != nil {
		t.Fatal(err)
	}
	var msg wsInbound
	if json.Unmarshal(data, &msg) != nil || msg.Type != "reap_session" || msg.SessionID != "s" {
		t.Fatal(string(data))
	}
	write(ext, map[string]any{"type": "result", "id": msg.ID, "result": extToolResult{ClosedTabIDs: []int{1}}})
	if <-closed != 1 {
		t.Fatal("reconnected tab not reaped")
	}
}

func TestDesktopConnectInvokesEmbeddedCallback(t *testing.T) {
	t.Parallel()
	r := NewRelay()
	defer r.Close()
	r.SetDesktopToken("test")
	var mu sync.Mutex
	var calls int
	done := make(chan struct{}, 4)
	r.SetOnConnected(func() {
		mu.Lock()
		calls++
		mu.Unlock()
		select {
		case done <- struct{}{}:
		default:
		}
	})
	srv := httptest.NewServer(http.HandlerFunc(r.ServeWS))
	defer srv.Close()
	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	c, _, err := websocket.Dial(ctx, "ws"+strings.TrimPrefix(srv.URL, "http"), &websocket.DialOptions{
		HTTPHeader: http.Header{"X-Clowder-Desktop-Token": {"test"}},
	})
	if err != nil {
		t.Fatal(err)
	}
	defer c.CloseNow()
	select {
	case <-done:
	case <-ctx.Done():
		t.Fatal("embedded connected callback was not invoked")
	}

	ext, _, err := websocket.Dial(ctx, "ws"+strings.TrimPrefix(srv.URL, "http"), &websocket.DialOptions{
		HTTPHeader: http.Header{"Origin": {ExtensionOrigin}},
	})
	if err != nil {
		t.Fatal(err)
	}
	defer ext.CloseNow()
	select {
	case <-done:
	case <-ctx.Done():
		t.Fatal("extension connected callback was not invoked")
	}

	mu.Lock()
	got := calls
	mu.Unlock()
	if got != 2 {
		t.Fatalf("expected two callback invocations (embedded + extension), got %d", got)
	}
}

func TestHTTPBrowserSession(t *testing.T) {
	t.Parallel()
	r := NewRelay()
	defer r.Close()
	srv := httptest.NewServer(http.HandlerFunc(r.ServeWS))
	defer srv.Close()
	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	conn, _, err := websocket.Dial(ctx, "ws"+strings.TrimPrefix(srv.URL, "http"), &websocket.DialOptions{HTTPHeader: http.Header{"Origin": {ExtensionOrigin}}})
	if err != nil {
		t.Fatal(err)
	}
	defer conn.CloseNow()
	for !r.Status().Connected {
		select {
		case <-ctx.Done():
			t.Fatal("timed out waiting for extension socket registration")
		case <-time.After(time.Millisecond):
		}
	}
	post := func(id, method string) *httptest.ResponseRecorder {
		req := httptest.NewRequestWithContext(ctx, "POST", "/", strings.NewReader(`{"jsonrpc":"2.0","id":1,"method":"`+method+`","params":{"name":"browser_tabs","arguments":{"action":"list"}}}`))
		req.RemoteAddr = "127.0.0.1:1234"
		req.Header.Set("Mcp-Session-Id", id)
		w := httptest.NewRecorder()
		r.ServeMCP(w, req)
		return w
	}
	id := post("", "initialize").Header().Get("Mcp-Session-Id")
	if id == "" || id == post("", "initialize").Header().Get("Mcp-Session-Id") {
		t.Fatal("missing or shared HTTP session")
	}
	for range 2 {
		done := make(chan *httptest.ResponseRecorder, 1)
		go func() { done <- post(id, "tools/call") }()
		_, data, err := conn.Read(ctx)
		if err != nil {
			t.Fatal(err)
		}
		var msg wsInbound
		if json.Unmarshal(data, &msg) != nil || msg.SessionID != id {
			t.Fatal(string(data))
		}
		if err = conn.Write(ctx, websocket.MessageText, []byte(`{"type":"result","id":"`+msg.ID+`","result":{"text":"ok"}}`)); err != nil {
			t.Fatal(err)
		}
		if w := <-done; !strings.Contains(w.Body.String(), "ok") {
			t.Fatal(w.Body.String())
		}
	}
}

func TestRelayWSCaptureAndManifestLeastPrivilege(t *testing.T) {
	t.Parallel()
	rawManifest, err := extFiles.ReadFile("ext/manifest.json")
	if err != nil {
		t.Fatalf("read manifest: %v", err)
	}
	manifestStr := string(rawManifest)
	for _, perm := range []string{`"contextMenus"`, `"activeTab"`, `"scripting"`} {
		if !strings.Contains(manifestStr, perm) {
			t.Fatalf("manifest missing permission %s", perm)
		}
	}
	if strings.Contains(manifestStr, "<all_urls>") || strings.Contains(manifestStr, "host_permissions") {
		t.Fatalf("manifest must not request broad host permissions:\n%s", manifestStr)
	}

	r := NewRelay()
	defer r.Close()
	var got CapturePayload
	r.SetCaptureHandler(func(_ context.Context, p CapturePayload) (CaptureResult, error) {
		if p.URL == "javascript:alert(1)" {
			return CaptureResult{}, context.DeadlineExceeded
		}
		got = p
		return CaptureResult{ID: "cap_ws_1", Deduplicated: false}, nil
	})
	srv := httptest.NewServer(http.HandlerFunc(r.ServeWS))
	defer srv.Close()

	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	conn, _, err := websocket.Dial(ctx, "ws"+strings.TrimPrefix(srv.URL, "http"), &websocket.DialOptions{HTTPHeader: http.Header{"Origin": {ExtensionOrigin}}})
	if err != nil {
		t.Fatal(err)
	}
	defer conn.CloseNow()

	if err := conn.Write(ctx, websocket.MessageText, []byte(`{"type":"capture","id":"req1","capture":{"kind":"selection","source":"spoofed","url":"https://example.com/post","title":"Post","selection":"关键段落","note":"看看这个"}}`)); err != nil {
		t.Fatal(err)
	}
	_, data, err := conn.Read(ctx)
	if err != nil {
		t.Fatal(err)
	}
	var ack map[string]any
	if err := json.Unmarshal(data, &ack); err != nil {
		t.Fatalf("decode capture_ack: %v", err)
	}
	if ack["type"] != "capture_ack" || ack["id"] != "req1" || ack["ok"] != true || ack["captureId"] != "cap_ws_1" {
		t.Fatalf("unexpected capture_ack: %+v", ack)
	}
	if got.Source != "browser-ext" || got.Selection != "关键段落" || got.Note != "看看这个" {
		t.Fatalf("unexpected normalized capture payload: %+v", got)
	}

	// Handler errors propagate cleanly with ok=false.
	if err := conn.Write(ctx, websocket.MessageText, []byte(`{"type":"capture","id":"req2","capture":{"url":"javascript:alert(1)"}}`)); err != nil {
		t.Fatal(err)
	}
	_, data2, err := conn.Read(ctx)
	if err != nil {
		t.Fatal(err)
	}
	var errAck map[string]any
	if err := json.Unmarshal(data2, &errAck); err != nil || errAck["ok"] != false || errAck["id"] != "req2" {
		t.Fatalf("expected error capture_ack, got %s", data2)
	}
}

func TestBrowserClickSchemaAndValidation(t *testing.T) {
	t.Parallel()
	var clickTool map[string]any
	for _, tool := range Tools() {
		if tool["name"] == "browser_click" {
			clickTool = tool
			break
		}
	}
	if clickTool == nil {
		t.Fatal("browser_click schema missing")
	}
	schema := clickTool["inputSchema"].(map[string]any)
	if _, hasReq := schema["required"]; hasReq {
		t.Fatalf("browser_click should not force required ref when x/y coordinates are supported: %+v", schema["required"])
	}
	props := schema["properties"].(map[string]any)
	for _, k := range []string{"ref", "x", "y", "button", "double", "modifiers"} {
		if _, ok := props[k]; !ok {
			t.Fatalf("browser_click missing property %q", k)
		}
	}

	cases := []struct {
		name    string
		args    map[string]any
		wantErr bool
	}{
		{"ref only", map[string]any{"ref": "e1"}, false},
		{"coords zero left", map[string]any{"x": 0.0, "y": 0.0}, false},
		{"coords right click", map[string]any{"x": 240.5, "y": 180.0, "button": "right"}, false},
		{"missing both", map[string]any{}, true},
		{"x without y", map[string]any{"x": 100.0}, true},
		{"both ref and coords", map[string]any{"ref": "e1", "x": 10.0, "y": 20.0}, true},
		{"negative coord", map[string]any{"x": -1.0, "y": 10.0}, true},
		{"invalid button", map[string]any{"x": 10.0, "y": 20.0, "button": "side"}, true},
	}
	for _, tc := range cases {
		err := validateClickArgs(tc.args)
		if tc.wantErr && err == nil {
			t.Errorf("%s: expected error, got nil", tc.name)
		}
		if !tc.wantErr && err != nil {
			t.Errorf("%s: unexpected error: %v", tc.name, err)
		}
	}
}
