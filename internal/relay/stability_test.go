package relay

import (
	"context"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/coder/websocket"
)

func TestPingLoopToleratesSingleTimeoutAndCancelsOnConsecutiveMisses(t *testing.T) {
	t.Parallel()
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	var calls atomic.Int32
	var timedOut atomic.Bool
	// Pattern: timeout -> ok (resets) -> timeout -> timeout (triggers cancel)
	pingFn := func(context.Context) error {
		n := calls.Add(1)
		switch n {
		case 1:
			return context.DeadlineExceeded
		case 2:
			return nil
		default:
			return context.DeadlineExceeded
		}
	}

	done := make(chan struct{})
	go func() {
		defer close(done)
		runPingLoop(ctx, pingFn, cancel, 15*time.Millisecond, 10*time.Millisecond, 2, func() {
			timedOut.Store(true)
		})
	}()

	select {
	case <-done:
	case <-time.After(2 * time.Second):
		t.Fatal("ping loop did not exit after consecutive timeouts")
	}
	if !timedOut.Load() {
		t.Fatal("expected onTimeout callback on consecutive misses")
	}
	if got := calls.Load(); got != 4 {
		t.Fatalf("expected 4 pings (miss, ok, miss, miss), got %d", got)
	}

	// Non-timeout transport error (e.g. io.EOF) cancels immediately on first failure.
	ctx2, cancel2 := context.WithCancel(context.Background())
	defer cancel2()
	var calls2 atomic.Int32
	var timedOut2 atomic.Bool
	done2 := make(chan struct{})
	go func() {
		defer close(done2)
		runPingLoop(ctx2, func(context.Context) error {
			calls2.Add(1)
			return io.EOF
		}, cancel2, 15*time.Millisecond, 10*time.Millisecond, 3, func() {
			timedOut2.Store(true)
		})
	}()
	select {
	case <-done2:
	case <-time.After(2 * time.Second):
		t.Fatal("ping loop did not exit immediately on io.EOF")
	}
	if calls2.Load() != 1 || timedOut2.Load() {
		t.Fatalf("expected immediate cancel on io.EOF without timeout flag, calls=%d timedOut=%v", calls2.Load(), timedOut2.Load())
	}
}

func TestHubOfflineGraceSuppressesBriefReconnectFlap(t *testing.T) {
	t.Parallel()
	hub := NewHub("", nil, "test-1.0")
	hub.SetOfflineGrace(1200 * time.Millisecond)
	defer hub.Close()
	hubSrv := httptest.NewServer(hub.Handler())
	defer hubSrv.Close()

	cfgPath := filepath.Join(t.TempDir(), "relay.json")
	mgr, err := NewManager(cfgPath, http.NotFoundHandler(), "test-1.0")
	if err != nil {
		t.Fatal(err)
	}
	defer mgr.Close()

	en := true
	u := hubSrv.URL
	name := "GraceHost"
	if _, err := mgr.UpdateConfig(&en, &u, nil, &name); err != nil {
		t.Fatal(err)
	}
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) && !mgr.Status().Connected {
		time.Sleep(20 * time.Millisecond)
	}
	if !mgr.Status().Connected {
		t.Fatal("daemon did not connect")
	}
	devID := mgr.Identity().DeviceID()

	// Connect a watching client.
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	clientWS := strings.Replace(hubSrv.URL, "http://", "ws://", 1) + "/relay/client"
	conn, _, err := websocket.Dial(ctx, clientWS, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = conn.Close(websocket.StatusNormalClosure, "") }()

	watchRaw, _ := json.Marshal(Envelope{Op: "watch", DeviceIDs: []string{devID}})
	if err := conn.Write(ctx, websocket.MessageText, watchRaw); err != nil {
		t.Fatal(err)
	}
	initEnv, err := readEnvelope(ctx, conn)
	if err != nil || initEnv.Op != "device_status" || initEnv.Online == nil || !*initEnv.Online {
		t.Fatalf("expected initial online status, got env=%+v err=%v", initEnv, err)
	}

	statuses := make(chan bool, 16)
	go func() {
		for {
			env, err := readEnvelope(ctx, conn)
			if err != nil {
				return
			}
			if env.Op == "device_status" && env.DeviceID == devID && env.Online != nil {
				statuses <- *env.Online
			}
		}
	}()

	// Force-close active daemon connection so it reconnects well within the 450ms grace window.
	mgr.mu.Lock()
	active := mgr.activeConn
	mgr.mu.Unlock()
	if active != nil {
		_ = active.Close(websocket.StatusGoingAway, "brief_flap")
	}

	// Wait until daemon reconnects and verify no false offline status arrived during the flap.
	reconnDeadline := time.Now().Add(4 * time.Second)
	for time.Now().Before(reconnDeadline) {
		mgr.mu.RLock()
		reconnected := mgr.connected && mgr.activeConn != active && mgr.activeConn != nil
		mgr.mu.RUnlock()
		if reconnected {
			break
		}
		time.Sleep(25 * time.Millisecond)
	}
	// Drain any status emitted up to 400ms after reconnect; none may be false.
	checkTimer := time.NewTimer(400 * time.Millisecond)
	defer checkTimer.Stop()
	for {
		select {
		case on := <-statuses:
			if !on {
				t.Fatalf("unexpected offline flap broadcast during brief reconnect")
			}
		case <-checkTimer.C:
			goto verifyRealOffline
		}
	}

verifyRealOffline:
	// Now truly shut down daemon -> client must receive online=false after grace expires.
	mgr.Close()
	select {
	case on := <-statuses:
		if on {
			// Wait for the subsequent false if an online came right before shutdown.
			select {
			case on2 := <-statuses:
				if on2 {
					t.Fatal("expected offline status after daemon Close")
				}
			case <-time.After(3 * time.Second):
				t.Fatal("timed out waiting for offline status")
			}
		}
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for offline status after grace period")
	}
}

func TestOversizedHTTPResponseReturns413WithoutDroppingTunnel(t *testing.T) {
	t.Parallel()
	hub := NewHub("", nil, "test-1.0")
	hub.SetOfflineGrace(0)
	defer hub.Close()
	hubSrv := httptest.NewServer(hub.Handler())
	defer hubSrv.Close()

	// Uncompressible random payload (>12 MiB) whose double-base64 envelope exceeds 15 MiB.
	huge := make([]byte, 12<<20)
	if _, err := rand.Read(huge); err != nil {
		t.Fatal(err)
	}
	localMux := http.NewServeMux()
	localMux.HandleFunc("GET /api/v1/topics", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`[{"id":"alive"}]`))
	})
	localMux.HandleFunc("GET /api/v1/attachments/huge", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/octet-stream")
		_, _ = w.Write(huge)
	})

	cfgPath := filepath.Join(t.TempDir(), "relay.json")
	mgr, err := NewManager(cfgPath, localMux, "test-1.0")
	if err != nil {
		t.Fatal(err)
	}
	defer mgr.Close()

	en := true
	u := hubSrv.URL
	if _, err := mgr.UpdateConfig(&en, &u, nil, nil); err != nil {
		t.Fatal(err)
	}
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) && !mgr.Status().Connected {
		time.Sleep(20 * time.Millisecond)
	}

	pair, err := mgr.CreatePairing()
	if err != nil {
		t.Fatal(err)
	}
	frag := strings.SplitN(pair.URL, "#pair=", 2)[1]
	rawPair, _ := DecodeB64U(frag)
	var payload PairingPayload
	_ = json.Unmarshal(rawPair, &payload)
	daemonSignPub, _ := DecodeB64U(payload.SignPub)
	pairSecret, _ := DecodeB64U(payload.PairSecret)

	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	conn, _, err := websocket.Dial(ctx, strings.Replace(hubSrv.URL, "http://", "ws://", 1)+"/relay/client", nil)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = conn.Close(websocket.StatusNormalClosure, "") }()

	phone := newTestPhoneClient(t, "Phone")
	sc, _, err := phone.handshake(t, ctx, conn, "sess-big", payload.DeviceID, daemonSignPub, pairSecret)
	if err != nil {
		t.Fatal(err)
	}

	sendReq := func(tf TunnelFrame) TunnelFrame {
		t.Helper()
		pt, _ := json.Marshal(tf)
		seq, ct := sc.Seal(pt)
		raw, _ := json.Marshal(Envelope{Op: "frame", DeviceID: payload.DeviceID, SessionID: "sess-big", Seq: seq, Ct: base64.StdEncoding.EncodeToString(ct)})
		if err := conn.Write(ctx, websocket.MessageText, raw); err != nil {
			t.Fatalf("write frame: %v", err)
		}
		env, err := readEnvelope(ctx, conn)
		if err != nil {
			t.Fatalf("read frame: %v", err)
		}
		ctBytes, _ := base64.StdEncoding.DecodeString(env.Ct)
		dec, err := sc.Open(env.Seq, ctBytes)
		if err != nil {
			t.Fatalf("decrypt resp: %v", err)
		}
		var out TunnelFrame
		_ = json.Unmarshal(dec, &out)
		return out
	}

	bigRes := sendReq(TunnelFrame{Type: "http_req", ID: "r-big", Method: "GET", Path: "/api/v1/attachments/huge"})
	if bigRes.Status != http.StatusRequestEntityTooLarge {
		t.Fatalf("expected 413 for oversized payload, got status=%d err=%q", bigRes.Status, bigRes.Error)
	}

	// Same session and tunnel must stay completely healthy for subsequent requests.
	okRes := sendReq(TunnelFrame{Type: "http_req", ID: "r-ok", Method: "GET", Path: "/api/v1/topics"})
	if okRes.Status != http.StatusOK {
		t.Fatalf("expected tunnel to stay alive with 200 after oversized response, got %d", okRes.Status)
	}
}

func TestHubHealthAndPeerSendWriteFailure(t *testing.T) {
	t.Parallel()
	hub := NewHub("", nil, "test-2.0")
	defer hub.Close()
	hubSrv := httptest.NewServer(hub.Handler())
	defer hubSrv.Close()

	resp, err := http.Get(hubSrv.URL + "/relay/health")
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	var body map[string]any
	if err := json.NewDecoder(resp.Body).Decode(&body); err != nil {
		t.Fatal(err)
	}
	for _, field := range []string{"onlineDevices", "activeClients", "activeSessions", "uptimeSec"} {
		if _, ok := body[field]; !ok {
			t.Fatalf("expected %q in /relay/health response: %+v", field, body)
		}
	}

	// Verify peer_send to an offline device returns ErrPeerOffline immediately.
	cfgPath := filepath.Join(t.TempDir(), "relay.json")
	mgr, err := NewManager(cfgPath, http.NotFoundHandler(), "test-2.0")
	if err != nil {
		t.Fatal(err)
	}
	defer mgr.Close()
	en := true
	u := hubSrv.URL
	if _, err := mgr.UpdateConfig(&en, &u, nil, nil); err != nil {
		t.Fatal(err)
	}
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) && !mgr.Status().Connected {
		time.Sleep(20 * time.Millisecond)
	}
	start := time.Now()
	_, err = mgr.SendPeer(context.Background(), "nonexistent-peer-id", json.RawMessage(`{}`))
	if !errors.Is(err, ErrPeerOffline) {
		t.Fatalf("expected ErrPeerOffline, got %v", err)
	}
	if time.Since(start) > 2*time.Second {
		t.Fatalf("expected immediate ErrPeerOffline, took %s", time.Since(start))
	}
}

func TestHubCloseSendsGoingAwayAndDaemonClearsLastError(t *testing.T) {
	t.Parallel()
	hub := NewHub("", nil, "test-going-away")
	hub.SetOfflineGrace(0)
	hubSrv := httptest.NewServer(hub.Handler())
	defer hubSrv.Close()

	cfgPath := filepath.Join(t.TempDir(), "relay.json")
	mgr, err := NewManager(cfgPath, http.NotFoundHandler(), "test-1.0")
	if err != nil {
		t.Fatal(err)
	}
	defer mgr.Close()
	en := true
	u := hubSrv.URL
	if _, err := mgr.UpdateConfig(&en, &u, nil, nil); err != nil {
		t.Fatal(err)
	}
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) && !mgr.Status().Connected {
		time.Sleep(20 * time.Millisecond)
	}
	if !mgr.Status().Connected {
		t.Fatal("daemon failed to connect")
	}

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	wsURL := "ws" + strings.TrimPrefix(hubSrv.URL, "http") + "/relay/client"
	clientConn, _, err := websocket.Dial(ctx, wsURL, nil)
	if err != nil {
		t.Fatalf("dial client ws: %v", err)
	}
	defer clientConn.CloseNow()
	devID := mgr.Status().DeviceID
	if err := writeEnvelope(ctx, clientConn, &sync.Mutex{}, Envelope{Op: "watch", DeviceIDs: []string{devID}}); err != nil {
		t.Fatal(err)
	}
	initEnv, err := readEnvelope(ctx, clientConn)
	if err != nil || initEnv.Op != "device_status" || initEnv.Online == nil || !*initEnv.Online {
		t.Fatalf("expected initial online status, got env=%+v err=%v", initEnv, err)
	}

	// Observe daemon disconnect status & read client WS concurrently so GoingAway completes immediately.
	discCh := make(chan StatusView, 8)
	mgr.SetStatusObserver(func(st StatusView) {
		if !st.Connected {
			select {
			case discCh <- st:
			default:
			}
		}
	})
	clientErrCh := make(chan error, 1)
	go func() {
		env, readErr := readEnvelope(ctx, clientConn)
		if readErr == nil {
			clientErrCh <- errors.New("unexpected envelope after hub.Close: " + env.Op)
			return
		}
		clientErrCh <- readErr
	}()

	// Shutting down hub must send StatusGoingAway without emitting false device_status offline frames.
	hub.Close()
	select {
	case readErr := <-clientErrCh:
		if status := websocket.CloseStatus(readErr); status != websocket.StatusGoingAway {
			t.Fatalf("expected StatusGoingAway (1001), got %v (err=%v)", status, readErr)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for client StatusGoingAway")
	}

	// Daemon handles StatusGoingAway quietly without surfacing a scary LastError.
	select {
	case st := <-discCh:
		if st.LastError != "" {
			t.Fatalf("expected empty LastError on GoingAway, got %q", st.LastError)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for daemon GoingAway disconnect notification")
	}
}

func TestReconnectPolicyBackoffCapAndDisconnectLogThrottle(t *testing.T) {
	t.Parallel()
	var rp reconnectPolicy

	// Exponential ramp must cap at relayMaxBackoff (2m) with jitter within [0.75, 1.25].
	first := rp.nextDelay()
	if first < relayMinBackoff*3/4 || first > relayMinBackoff*5/4 {
		t.Fatalf("first delay = %s, want around %s", first, relayMinBackoff)
	}
	for i := 0; i < 15; i++ {
		d := rp.nextDelay()
		if d > relayMaxBackoff*5/4 {
			t.Fatalf("delay %s exceeded jittered cap %s", d, relayMaxBackoff*5/4)
		}
	}
	if rp.backoff != relayMaxBackoff {
		t.Fatalf("backoff = %s, want cap %s", rp.backoff, relayMaxBackoff)
	}

	// Disconnect log throttling: first logs immediately, repeats within 5m suppressed, summary after 5m, reset after recovery.
	t0 := time.Date(2026, 12, 28, 12, 0, 0, 0, time.UTC)
	if ok, sup := rp.shouldLogDisconnect(t0); !ok || sup != 0 {
		t.Fatalf("first disconnect: ok=%v sup=%d, want true, 0", ok, sup)
	}
	for i := 1; i <= 3; i++ {
		if ok, sup := rp.shouldLogDisconnect(t0.Add(time.Duration(i) * time.Minute)); ok || sup != 0 {
			t.Fatalf("throttled #%d: ok=%v sup=%d, want false, 0", i, ok, sup)
		}
	}
	if ok, sup := rp.shouldLogDisconnect(t0.Add(relayDisconnectLogWait)); !ok || sup != 3 {
		t.Fatalf("after window: ok=%v sup=%d, want true, 3", ok, sup)
	}

	// Recovery resets backoff and log throttle immediately.
	rp.reset()
	if afterReset := rp.nextDelay(); afterReset > relayMinBackoff*5/4 {
		t.Fatalf("delay after reset = %s, want around %s", afterReset, relayMinBackoff)
	}
	if ok, sup := rp.shouldLogDisconnect(t0.Add(relayDisconnectLogWait + time.Second)); !ok || sup != 0 {
		t.Fatalf("first disconnect after reset: ok=%v sup=%d, want true, 0", ok, sup)
	}

	// WS dial hitting 302 redirect, 200 HTML, or 200 text/plain BOM+HTML fails fast with ErrRelayInvalidResponse.
	for _, tc := range []struct {
		status int
		ct     string
		loc    string
		body   []byte
	}{
		{http.StatusFound, "", "https://portal.corp.local/block", nil},
		{http.StatusOK, "text/html; charset=utf-8", "", nil},
		{http.StatusOK, "text/plain", "", append([]byte{0xEF, 0xBB, 0xBF}, []byte("<html>proxy</html>")...)},
	} {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if tc.loc != "" {
				w.Header().Set("Location", tc.loc)
			}
			if tc.ct != "" {
				w.Header().Set("Content-Type", tc.ct)
			}
			w.WriteHeader(tc.status)
			_, _ = w.Write(tc.body)
		}))
		wsURL := "ws" + strings.TrimPrefix(srv.URL, "http") + "/relay/daemon"
		_, err := dialRelayWebSocket(context.Background(), Config{}, wsURL, true)
		srv.Close()
		if !errors.Is(err, ErrRelayInvalidResponse) {
			t.Fatalf("ws dial status=%d ct=%q: want ErrRelayInvalidResponse, got %v", tc.status, tc.ct, err)
		}
	}
}

func newTestStubPump(cap int) (*wsWritePump, context.CancelFunc) {
	ctx, cancel := context.WithCancel(context.Background())
	return &wsWritePump{ctx: ctx, cancel: cancel, sendCh: make(chan []byte, cap)}, cancel
}

func TestHubWatchIndexLifecycleAndBroadcast(t *testing.T) {
	t.Parallel()
	hub := NewHub("", nil, "test-watch-index")
	hub.SetOfflineGrace(0)

	drain := func(p *wsWritePump) []Envelope {
		var out []Envelope
		for {
			select {
			case raw := <-p.sendCh:
				var env Envelope
				if err := json.Unmarshal(raw, &env); err != nil {
					t.Fatalf("unmarshal envelope: %v", err)
				}
				out = append(out, env)
			default:
				return out
			}
		}
	}

	dPump1, dCancel1 := newTestStubPump(16)
	defer dCancel1()
	d1 := &hubDaemon{deviceID: "dev-a", deviceName: "A", writer: dPump1, cancel: dCancel1}
	dPump2, dCancel2 := newTestStubPump(16)
	defer dCancel2()
	d2 := &hubDaemon{deviceID: "dev-b", deviceName: "B", writer: dPump2, cancel: dCancel2}
	cPump, cCancel := newTestStubPump(16)
	defer cCancel()
	c1 := &hubClient{writer: cPump, cancel: cCancel}

	hub.mu.Lock()
	hub.daemons[d1.deviceID] = d1
	hub.daemons[d2.deviceID] = d2
	hub.clients[c1] = struct{}{}
	hub.mu.Unlock()

	// Deduplicates watch IDs, trims whitespace, ignores self on daemon watch, and sends snapshots.
	hub.handleClientWatch(c1, []string{"dev-a", " dev-b ", "dev-a", ""})
	if got := drain(cPump); len(got) != 2 || got[0].DeviceID != "dev-a" || got[1].DeviceID != "dev-b" {
		t.Fatalf("client initial snapshots = %+v, want [dev-a, dev-b]", got)
	}
	hub.handleDaemonPeerWatch(d1, []string{"dev-a", "dev-b", "dev-b", ""})
	if got := drain(dPump1); len(got) != 1 || got[0].Op != "peer_status" || got[0].DeviceID != "dev-b" {
		t.Fatalf("daemon initial snapshots = %+v, want [dev-b]", got)
	}

	// Updating watch set prunes removed bucket and routes broadcasts strictly to current watchers.
	hub.handleClientWatch(c1, []string{"dev-b", "dev-c"})
	drain(cPump)
	hub.broadcastDeviceStatus("dev-a", false, "A")
	if got := drain(cPump); len(got) != 0 {
		t.Fatalf("unwatched dev-a leaked to client: %+v", got)
	}
	hub.broadcastDeviceStatus("dev-b", true, "B")
	if got := drain(cPump); len(got) != 1 || got[0].Op != "device_status" || got[0].DeviceID != "dev-b" {
		t.Fatalf("client broadcast = %+v, want dev-b", got)
	}
	if got := drain(dPump1); len(got) != 1 || got[0].Op != "peer_status" || got[0].DeviceID != "dev-b" {
		t.Fatalf("daemon broadcast = %+v, want dev-b", got)
	}

	// Evicting a daemon immediately removes its reverse-index entries; stale watch calls are ignored.
	dPump1New, dCancel1New := newTestStubPump(16)
	defer dCancel1New()
	d1New := &hubDaemon{deviceID: "dev-a", deviceName: "A2", writer: dPump1New, cancel: dCancel1New}
	if !hub.registerDaemon(d1New) {
		t.Fatal("registerDaemon replacement failed")
	}
	hub.handleDaemonPeerWatch(d1, []string{"dev-b"}) // superseded daemon must not re-insert into index
	hub.unregisterDaemon(d1, nil)
	hub.unregisterClient(c1, nil)
	hub.handleClientWatch(c1, []string{"dev-b"}) // unregistered client must not re-insert into index

	hub.mu.RLock()
	cwLen, dwLen := len(hub.clientWatchers), len(hub.daemonWatchers)
	hub.mu.RUnlock()
	if cwLen != 0 || dwLen != 0 {
		t.Fatalf("watcher indexes leaked: clientWatchers=%d daemonWatchers=%d", cwLen, dwLen)
	}
}

func BenchmarkHubBroadcastDeviceStatus(b *testing.B) {
	for _, watchers := range []int{0, 2} {
		b.Run("4000Online_"+strconv.Itoa(watchers)+"Watchers", func(b *testing.B) {
			hub := NewHub("", nil, "bench")
			var cancels []context.CancelFunc
			defer func() {
				for _, fn := range cancels {
					fn()
				}
			}()

			var active []*wsWritePump
			hub.mu.Lock()
			for i := 0; i < 4000; i++ {
				id := "dev-" + strconv.Itoa(i)
				p, cancel := newTestStubPump(4)
				cancels = append(cancels, cancel)
				d := &hubDaemon{deviceID: id, deviceName: id, writer: p, cancel: cancel}
				hub.daemons[id] = d
				if i > 0 && i <= watchers {
					next := map[string]struct{}{"dev-0": {}}
					replaceWatchers(hub.daemonWatchers, d, nil, next)
					d.watched = next
					active = append(active, p)
				}
			}
			hub.mu.Unlock()

			b.ReportAllocs()
			b.ResetTimer()
			for i := 0; i < b.N; i++ {
				hub.broadcastDeviceStatus("dev-0", true, "dev-0")
				for _, p := range active {
					<-p.sendCh
				}
			}
		})
	}
}
