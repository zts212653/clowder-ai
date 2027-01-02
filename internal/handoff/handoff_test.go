//go:build darwin || linux

package handoff

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"sync"
	"testing"
	"time"
)

func TestSocketHandoverZeroDowntime(t *testing.T) {
	dataDir := t.TempDir()
	dataPath := filepath.Join(dataDir, "clowder.db")

	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("listen: %v", err)
	}
	addr := ln.Addr().String()

	oldSrv := &http.Server{
		Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			_, _ = w.Write([]byte("old"))
		}),
	}
	go func() { _ = oldSrv.Serve(ln) }()

	// Verify old serves.
	resp, err := http.Get("http://" + addr)
	if err != nil {
		t.Fatalf("get old: %v", err)
	}
	body, _ := io.ReadAll(resp.Body)
	resp.Body.Close()
	if string(body) != "old" {
		t.Fatalf("expected old, got %q", string(body))
	}

	offer, err := Open(dataDir, dataPath)
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	defer offer.Close()

	// Override selfPID briefly so Take in the same process does not reject its own PID.
	origSelf := selfPID
	selfPID = func() int { return origSelf() + 99999 }
	defer func() { selfPID = origSelf }()

	if !HasOffer(dataDir, dataPath) {
		t.Fatalf("expected HasOffer to be true")
	}

	errCh := make(chan error, 1)
	go func() {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		conn, aerr := offer.Accept(ctx)
		if aerr != nil {
			errCh <- aerr
			return
		}
		defer conn.Close()
		f, ferr := ln.(*net.TCPListener).File()
		if ferr != nil {
			errCh <- ferr
			return
		}
		gerr := conn.Give(f, Meta{
			Addr: addr,
			PID:  origSelf(),
			ActiveSlots: []ActiveSlot{
				{TopicID: "t1", AgentID: "claude", MessageID: "m1"},
			},
		})
		_ = f.Close()
		if gerr != nil {
			errCh <- gerr
			return
		}
		errCh <- conn.AwaitAck(5 * time.Second)
	}()

	taken, err := Take(dataDir, dataPath, Hello{PID: origSelf() + 1, Version: "v2-test"}, 5*time.Second)
	if err != nil {
		t.Fatalf("Take: %v", err)
	}
	if taken == nil {
		t.Fatalf("expected non-nil Taken")
	}
	if len(taken.Meta.ActiveSlots) != 1 || taken.Meta.ActiveSlots[0].TopicID != "t1" {
		t.Fatalf("unexpected active slots: %+v", taken.Meta.ActiveSlots)
	}

	newSrv := &http.Server{
		Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			_, _ = w.Write([]byte("new"))
		}),
	}
	go func() { _ = newSrv.Serve(taken.Listener) }()
	defer newSrv.Close()

	if err := taken.Ack(); err != nil {
		t.Fatalf("Ack: %v", err)
	}
	if err := <-errCh; err != nil {
		t.Fatalf("offer side error: %v", err)
	}

	// Old stops accepting; port stays open via newSrv!
	_ = ln.Close()
	_ = oldSrv.Close()

	client := &http.Client{Transport: &http.Transport{DisableKeepAlives: true}}
	resp2, err := client.Get("http://" + addr)
	if err != nil {
		t.Fatalf("get new: %v", err)
	}
	body2, _ := io.ReadAll(resp2.Body)
	resp2.Body.Close()
	if string(body2) != "new" {
		t.Fatalf("expected new, got %q", string(body2))
	}
}

func TestSocketHandoverLargeMeta(t *testing.T) {
	t.Parallel()
	dataDir := t.TempDir()
	dataPath := filepath.Join(dataDir, "clowder.db")

	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("listen: %v", err)
	}
	defer ln.Close()
	addr := ln.Addr().String()

	offer, err := Open(dataDir, dataPath)
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	defer offer.Close()

	// Rewrite pointer PID to our live parent PID so Take() treats the offer as a
	// peer without mutating the package-level selfPID hook.
	ptrPath := filepath.Join(dataDir, pointerName)
	rawPtr, err := os.ReadFile(ptrPath)
	if err != nil {
		t.Fatalf("read pointer: %v", err)
	}
	var p pointer
	if err := json.Unmarshal(rawPtr, &p); err != nil {
		t.Fatalf("unmarshal pointer: %v", err)
	}
	p.PID = os.Getppid()
	rewritten, _ := json.Marshal(p)
	if err := os.WriteFile(ptrPath, rewritten, 0o600); err != nil {
		t.Fatalf("write pointer: %v", err)
	}

	// Build a Meta payload well above macOS's 8 KiB Unix stream socket buffer
	// and the old 64 KiB single-read buffer (40 active slots x 16 paths).
	slots := make([]ActiveSlot, 0, 40)
	for i := range 40 {
		paths := make([]string, 0, 16)
		for j := range 16 {
			paths = append(paths, fmt.Sprintf("/Users/example/repos/clowder-ai-worktrees/topic-%02d/internal/pkg/sub_%02d/file_%02d.go", i, j, j))
		}
		slots = append(slots, ActiveSlot{
			TopicID:     fmt.Sprintf("topic-%02d", i),
			AgentID:     "antigravity",
			MessageID:   fmt.Sprintf("msg-%02d", i),
			RecentPaths: paths,
		})
	}
	wantMeta := Meta{
		Addr:        addr,
		PID:         os.Getppid(),
		Version:     "v2.1.5-large-meta-test",
		ActiveSlots: slots,
		Upstreams: []UpstreamBridge{{
			BridgeSock:  filepath.Join(offer.Dir(), "b"),
			ActiveSlots: slots[:10],
		}},
	}
	encoded, err := json.Marshal(wantMeta)
	if err != nil {
		t.Fatalf("marshal wantMeta: %v", err)
	}
	if len(encoded) <= 64*1024 {
		t.Fatalf("expected test Meta > 64 KiB, got %d bytes", len(encoded))
	}

	errCh := make(chan error, 1)
	go func() {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		conn, aerr := offer.Accept(ctx)
		if aerr != nil {
			errCh <- aerr
			return
		}
		defer conn.Close()
		f, ferr := ln.(*net.TCPListener).File()
		if ferr != nil {
			errCh <- ferr
			return
		}
		gerr := conn.Give(f, wantMeta)
		_ = f.Close()
		if gerr != nil {
			errCh <- gerr
			return
		}
		errCh <- conn.AwaitAck(5 * time.Second)
	}()

	taken, err := Take(dataDir, dataPath, Hello{PID: os.Getpid() + 1, Version: "v2-large"}, 5*time.Second)
	if err != nil {
		t.Fatalf("Take large Meta (%d bytes): %v", len(encoded), err)
	}
	defer taken.Listener.Close()

	if len(taken.Meta.ActiveSlots) != len(wantMeta.ActiveSlots) {
		t.Fatalf("active slots mismatch: got %d want %d", len(taken.Meta.ActiveSlots), len(wantMeta.ActiveSlots))
	}
	last := len(wantMeta.ActiveSlots) - 1
	if !slices.Equal(taken.Meta.ActiveSlots[last].RecentPaths, wantMeta.ActiveSlots[last].RecentPaths) {
		t.Fatalf("last slot RecentPaths corrupted: got %v want %v", taken.Meta.ActiveSlots[last].RecentPaths, wantMeta.ActiveSlots[last].RecentPaths)
	}
	if len(taken.Meta.Upstreams) != 1 || len(taken.Meta.Upstreams[0].ActiveSlots) != 10 {
		t.Fatalf("upstreams mismatch: %+v", taken.Meta.Upstreams)
	}
	if err := taken.Ack(); err != nil {
		t.Fatalf("Ack: %v", err)
	}
	if err := <-errCh; err != nil {
		t.Fatalf("offer side error: %v", err)
	}
}

type stubBridgeHandler struct {
	mu       sync.Mutex
	steered  []SteerRequest
	canceled []CancelRequest
	handoffs []HandoffRequest
}

func (h *stubBridgeHandler) Steer(_ context.Context, req SteerRequest) SteerResponse {
	h.mu.Lock()
	h.steered = append(h.steered, req)
	h.mu.Unlock()
	return SteerResponse{OK: true}
}

func (h *stubBridgeHandler) Cancel(_ context.Context, req CancelRequest) {
	h.mu.Lock()
	h.canceled = append(h.canceled, req)
	h.mu.Unlock()
}

func (h *stubBridgeHandler) QueueHandoff(_ context.Context, req HandoffRequest) HandoffResponse {
	h.mu.Lock()
	h.handoffs = append(h.handoffs, req)
	h.mu.Unlock()
	return HandoffResponse{
		OK:          true,
		FromAgentID: req.FromAgentID,
		Action:      "handoff",
		Targets:     req.Targets,
		Goal:        req.Goal,
	}
}

func TestDrainBridgeEventsAndControl(t *testing.T) {
	t.Parallel()
	dir := t.TempDir()
	sock := filepath.Join(dir, "b")
	h := &stubBridgeHandler{}
	bs, err := StartBridgeServer(sock, h)
	if err != nil {
		t.Fatalf("StartBridgeServer: %v", err)
	}

	// Emit one event before client subscribes (verifies backlog buffering).
	bs.Emit(BridgeEvent{
		Kind:      "sse",
		TopicID:   "t1",
		EventType: "message_delta",
		EventData: json.RawMessage(`{"text":"hello"}`),
	})

	bc := NewBridgeClient(sock)
	defer bc.Close()

	got := make(chan BridgeEvent, 8)
	streamDone := make(chan error, 1)
	go func() {
		streamDone <- bc.StreamEvents(context.Background(), func(ev BridgeEvent) {
			got <- ev
		})
	}()

	// Receive buffered event.
	select {
	case ev := <-got:
		if ev.Kind != "sse" || ev.TopicID != "t1" {
			t.Fatalf("unexpected buffered event: %+v", ev)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for buffered event")
	}

	// Emit live slot_drained event.
	bs.Emit(BridgeEvent{Kind: "slot_drained", TopicID: "t1", AgentID: "claude", MessageID: "m1"})
	select {
	case ev := <-got:
		if ev.Kind != "slot_drained" || ev.AgentID != "claude" {
			t.Fatalf("unexpected live event: %+v", ev)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for live event")
	}

	// Forward Steer, QueueHandoff & Cancel.
	sResp, err := bc.Steer(context.Background(), SteerRequest{TopicID: "t1", AgentID: "claude", Text: "check this"})
	if err != nil || !sResp.OK {
		t.Fatalf("Steer failed: resp=%+v err=%v", sResp, err)
	}
	hResp, err := bc.QueueHandoff(context.Background(), HandoffRequest{
		TopicID:     "t1",
		FromAgentID: "claude",
		Targets:     []string{"codex"},
		Goal:        "review changes",
	})
	if err != nil || !hResp.OK || len(hResp.Targets) != 1 || hResp.Targets[0] != "codex" {
		t.Fatalf("QueueHandoff failed: resp=%+v err=%v", hResp, err)
	}
	if err := bc.Cancel(context.Background(), CancelRequest{TopicID: "t1", AgentID: "claude"}); err != nil {
		t.Fatalf("Cancel failed: %v", err)
	}

	// Close bridge -> stream should terminate cleanly.
	bs.Close()
	select {
	case err := <-streamDone:
		if err != nil {
			t.Fatalf("StreamEvents returned error on close: %v", err)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for stream close")
	}

	h.mu.Lock()
	defer h.mu.Unlock()
	if len(h.steered) != 1 || h.steered[0].Text != "check this" {
		t.Fatalf("unexpected steered calls: %+v", h.steered)
	}
	if len(h.canceled) != 1 || h.canceled[0].TopicID != "t1" {
		t.Fatalf("unexpected canceled calls: %+v", h.canceled)
	}
}

func TestBridgeServerPreservesControlEventsUnderSSEFloodAndWaitsFlush(t *testing.T) {
	t.Parallel()
	dir, err := sockDir()
	if err != nil {
		t.Fatalf("sockDir: %v", err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(dir) })
	bs, err := StartBridgeServer(filepath.Join(dir, "b"), nil)
	if err != nil {
		t.Fatalf("StartBridgeServer: %v", err)
	}
	defer bs.Close()

	// Emit control events before and interleaved with >512 SSE deltas while no subscriber is connected.
	bs.Emit(BridgeEvent{Kind: "delegate", TopicID: "t1", SpeakerID: "cat1", ReplyMsgID: "m1", ReturnToAgentID: "lead"})
	for range maxBridgeBacklog + 120 {
		bs.Emit(BridgeEvent{Kind: "sse", TopicID: "t1", EventType: "delta", EventData: json.RawMessage(`{"text":"x"}`)})
	}
	bs.Emit(BridgeEvent{Kind: "slot_drained", TopicID: "t1", AgentID: "cat1", MessageID: "m1"})
	for range 40 {
		bs.Emit(BridgeEvent{Kind: "sse", TopicID: "t1", EventType: "delta", EventData: json.RawMessage(`{"text":"y"}`)})
	}

	flushed := make(chan struct{})
	go func() {
		bs.WaitFlushed(3 * time.Second)
		close(flushed)
	}()
	select {
	case <-flushed:
		t.Fatal("WaitFlushed returned before any subscriber claimed backlog")
	case <-time.After(40 * time.Millisecond):
	}

	bc := NewBridgeClient(bs.SockPath())
	defer bc.Close()
	var mu sync.Mutex
	var got []BridgeEvent
	doneCh, err := bc.SubscribeEvents(context.Background(), func(ev BridgeEvent) {
		mu.Lock()
		got = append(got, ev)
		mu.Unlock()
	})
	if err != nil {
		t.Fatalf("SubscribeEvents: %v", err)
	}

	select {
	case <-flushed:
	case <-time.After(2 * time.Second):
		t.Fatal("WaitFlushed did not unblock after subscriber connected")
	}

	// Verify slow-subscriber buffer also preserves control events under SSE flood.
	var slowBuf []BridgeEvent
	slowBuf = appendBridgeEvent(slowBuf, BridgeEvent{Kind: "delegate", ReplyMsgID: "m2"}, maxBridgeSubBuffer)
	for range maxBridgeSubBuffer + 60 {
		slowBuf = appendBridgeEvent(slowBuf, BridgeEvent{Kind: "sse", EventType: "delta"}, maxBridgeSubBuffer)
	}
	slowBuf = appendBridgeEvent(slowBuf, BridgeEvent{Kind: "slot_drained", MessageID: "m2"}, maxBridgeSubBuffer)
	if len(slowBuf) != maxBridgeSubBuffer || slowBuf[0].Kind != "delegate" || slowBuf[len(slowBuf)-1].Kind != "slot_drained" {
		t.Fatalf("slow-subscriber buffer evicted control events: len=%d first=%+v last=%+v", len(slowBuf), slowBuf[0], slowBuf[len(slowBuf)-1])
	}

	bs.Close()
	if err := <-doneCh; err != nil {
		t.Fatalf("stream error: %v", err)
	}

	mu.Lock()
	defer mu.Unlock()
	var ctrl []BridgeEvent
	for _, ev := range got {
		if ev.Kind != "sse" {
			ctrl = append(ctrl, ev)
		}
	}
	if len(ctrl) != 2 || ctrl[0].Kind != "delegate" || ctrl[0].ReplyMsgID != "m1" || ctrl[0].ReturnToAgentID != "lead" || ctrl[1].Kind != "slot_drained" || ctrl[1].MessageID != "m1" {
		t.Fatalf("control events lost or reordered under SSE flood: %+v (total received=%d)", ctrl, len(got))
	}
}
