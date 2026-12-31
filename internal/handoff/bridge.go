package handoff

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"sync"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
)

// BridgeHandler handles control RPCs forwarded from the successor to the draining predecessor.
type BridgeHandler interface {
	Steer(ctx context.Context, req SteerRequest) SteerResponse
	Cancel(ctx context.Context, req CancelRequest)
	QueueHandoff(ctx context.Context, req HandoffRequest) HandoffResponse
}

type bridgeSub struct {
	buf    []BridgeEvent
	notify chan struct{}
}

// BridgeServer runs on a private Unix socket in the draining predecessor, streaming
// live SSE/drain events to the successor and accepting Steer/Cancel control calls.
type BridgeServer struct {
	sock string
	ln   net.Listener
	srv  *http.Server

	mu               sync.Mutex
	closed           bool
	backlog          []BridgeEvent
	backlogDrainedCh chan struct{}
	subs             map[*bridgeSub]struct{}
	stopCh           chan struct{}
	stopOnce         sync.Once
}

const (
	maxBridgeBacklog   = 512
	maxBridgeSubBuffer = 256
)

func firstSSEIndex(buf []BridgeEvent) int {
	for i := range buf {
		if buf[i].Kind == "sse" {
			return i
		}
	}
	return -1
}

// appendBridgeEvent appends ev while bounding ephemeral SSE growth.
// Control events ("delegate", "slot_drained") are never evicted or dropped.
func appendBridgeEvent(buf []BridgeEvent, ev BridgeEvent, maxEvents int) []BridgeEvent {
	if len(buf) >= maxEvents {
		if idx := firstSSEIndex(buf); idx >= 0 {
			copy(buf[idx:], buf[idx+1:])
			buf[len(buf)-1] = ev
			return buf
		}
		if ev.Kind == "sse" {
			return buf
		}
	}
	return append(buf, ev)
}

// StartBridgeServer binds a Unix socket at sockPath and serves drain bridge endpoints.
func StartBridgeServer(sockPath string, handler BridgeHandler) (*BridgeServer, error) {
	_ = procutil.Remove(sockPath)
	ln, err := net.Listen("unix", sockPath)
	if err != nil {
		return nil, err
	}
	_ = os.Chmod(sockPath, 0o600)

	bs := &BridgeServer{
		sock:   sockPath,
		ln:     ln,
		subs:   map[*bridgeSub]struct{}{},
		stopCh: make(chan struct{}),
	}

	mux := http.NewServeMux()
	mux.HandleFunc("GET /events", bs.handleEvents)
	mux.HandleFunc("POST /steer", func(w http.ResponseWriter, r *http.Request) {
		var req SteerRequest
		if err := json.NewDecoder(io.LimitReader(r.Body, 4<<20)).Decode(&req); err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		var resp SteerResponse
		if handler != nil {
			resp = handler.Steer(r.Context(), req)
		} else {
			resp = SteerResponse{Closed: true, Error: "bridge handler unavailable"}
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(resp)
	})
	mux.HandleFunc("POST /cancel", func(w http.ResponseWriter, r *http.Request) {
		var req CancelRequest
		if err := json.NewDecoder(io.LimitReader(r.Body, 1<<20)).Decode(&req); err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		if handler != nil {
			handler.Cancel(r.Context(), req)
		}
		w.WriteHeader(http.StatusNoContent)
	})
	mux.HandleFunc("POST /handoff", func(w http.ResponseWriter, r *http.Request) {
		var req HandoffRequest
		if err := json.NewDecoder(io.LimitReader(r.Body, 1<<20)).Decode(&req); err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		var resp HandoffResponse
		if handler != nil {
			resp = handler.QueueHandoff(r.Context(), req)
		} else {
			resp = HandoffResponse{Closed: true, Error: "bridge handler unavailable"}
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(resp)
	})

	bs.srv = &http.Server{
		Handler:           mux,
		ReadHeaderTimeout: 10 * time.Second,
	}
	go func() {
		_ = bs.srv.Serve(ln)
	}()
	return bs, nil
}

// SockPath returns the Unix socket path of this bridge server.
func (bs *BridgeServer) SockPath() string {
	if bs == nil {
		return ""
	}
	return bs.sock
}

// Emit publishes a BridgeEvent to connected successor subscribers, or buffers it
// briefly until the successor connects.
func (bs *BridgeServer) Emit(ev BridgeEvent) {
	if bs == nil {
		return
	}
	bs.mu.Lock()
	defer bs.mu.Unlock()
	if bs.closed {
		return
	}
	if len(bs.subs) == 0 {
		bs.backlog = appendBridgeEvent(bs.backlog, ev, maxBridgeBacklog)
		return
	}
	for sub := range bs.subs {
		sub.buf = appendBridgeEvent(sub.buf, ev, maxBridgeSubBuffer)
		select {
		case sub.notify <- struct{}{}:
		default:
		}
	}
}

// WaitFlushed waits up to timeout for a successor subscriber to claim any
// buffered backlog events before the draining predecessor closes the bridge.
func (bs *BridgeServer) WaitFlushed(timeout time.Duration) {
	if bs == nil || timeout <= 0 {
		return
	}
	bs.mu.Lock()
	if bs.closed || len(bs.backlog) == 0 {
		bs.mu.Unlock()
		return
	}
	if bs.backlogDrainedCh == nil {
		bs.backlogDrainedCh = make(chan struct{})
	}
	ch := bs.backlogDrainedCh
	bs.mu.Unlock()

	timer := time.NewTimer(timeout)
	defer timer.Stop()
	select {
	case <-ch:
	case <-bs.stopCh:
	case <-timer.C:
	}
}

func (bs *BridgeServer) handleEvents(w http.ResponseWriter, r *http.Request) {
	flusher, ok := w.(http.Flusher)
	if !ok {
		http.Error(w, "streaming unsupported", http.StatusInternalServerError)
		return
	}

	sub := &bridgeSub{notify: make(chan struct{}, 1)}
	bs.mu.Lock()
	if bs.closed {
		bs.mu.Unlock()
		return
	}
	initial := bs.backlog
	bs.backlog = nil
	if bs.backlogDrainedCh != nil {
		close(bs.backlogDrainedCh)
		bs.backlogDrainedCh = nil
	}
	bs.subs[sub] = struct{}{}
	bs.mu.Unlock()

	defer func() {
		bs.mu.Lock()
		delete(bs.subs, sub)
		bs.mu.Unlock()
	}()

	w.Header().Set("Content-Type", "application/x-ndjson")
	w.Header().Set("Cache-Control", "no-cache")
	w.WriteHeader(http.StatusOK)
	flusher.Flush()

	writeEv := func(ev BridgeEvent) bool {
		b, err := json.Marshal(ev)
		if err != nil {
			return true
		}
		b = append(b, '\n')
		if _, err := w.Write(b); err != nil {
			return false
		}
		flusher.Flush()
		return true
	}

	for _, ev := range initial {
		if !writeEv(ev) {
			return
		}
	}

	popBatch := func() []BridgeEvent {
		bs.mu.Lock()
		if len(sub.buf) == 0 {
			bs.mu.Unlock()
			return nil
		}
		batch := sub.buf
		sub.buf = nil
		bs.mu.Unlock()
		return batch
	}

	for {
		if batch := popBatch(); len(batch) > 0 {
			for _, ev := range batch {
				if !writeEv(ev) {
					return
				}
			}
			continue
		}
		select {
		case <-r.Context().Done():
			return
		case <-bs.stopCh:
			// Drain any final queued events before closing stream.
			for _, ev := range popBatch() {
				if !writeEv(ev) {
					return
				}
			}
			return
		case <-sub.notify:
		}
	}
}

// Close shuts down the bridge server and ends any active /events stream.
func (bs *BridgeServer) Close() {
	if bs == nil {
		return
	}
	bs.mu.Lock()
	bs.closed = true
	bs.mu.Unlock()

	bs.stopOnce.Do(func() {
		close(bs.stopCh)
	})

	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	if bs.srv != nil {
		_ = bs.srv.Shutdown(ctx)
	}
	if bs.ln != nil {
		_ = bs.ln.Close()
	}
	if bs.sock != "" {
		_ = procutil.Remove(bs.sock)
	}
}

// BridgeClient talks to a draining predecessor's BridgeServer over Unix domain socket.
type BridgeClient struct {
	sock      string
	transport *http.Transport
	client    *http.Client
}

// NewBridgeClient creates a BridgeClient targeting the Unix socket at sockPath.
func NewBridgeClient(sockPath string) *BridgeClient {
	tr := &http.Transport{
		DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
			d := net.Dialer{Timeout: 3 * time.Second}
			return d.DialContext(ctx, "unix", sockPath)
		},
		ResponseHeaderTimeout: 6 * time.Second,
	}
	return &BridgeClient{
		sock:      sockPath,
		transport: tr,
		client:    &http.Client{Transport: tr},
	}
}

// SubscribeEvents synchronously establishes the GET /events stream and spawns a
// background reader invoking onEvent until EOF or ctx cancellation.
func (bc *BridgeClient) SubscribeEvents(ctx context.Context, onEvent func(BridgeEvent)) (<-chan error, error) {
	done := make(chan error, 1)
	if bc == nil || bc.sock == "" {
		close(done)
		return done, nil
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, "http://predecessor/events", nil)
	if err != nil {
		return nil, err
	}
	resp, err := bc.client.Do(req)
	if err != nil {
		return nil, err
	}
	if resp.StatusCode != http.StatusOK {
		_ = resp.Body.Close()
		return nil, fmt.Errorf("bridge events HTTP %d", resp.StatusCode)
	}
	go func() {
		defer close(done)
		defer resp.Body.Close()
		scanner := bufio.NewScanner(resp.Body)
		scanner.Buffer(make([]byte, 64*1024), 4*1024*1024)
		for scanner.Scan() {
			line := bytes.TrimSpace(scanner.Bytes())
			if len(line) == 0 {
				continue
			}
			var ev BridgeEvent
			if err := json.Unmarshal(line, &ev); err != nil {
				continue
			}
			if onEvent != nil {
				onEvent(ev)
			}
		}
		if err := scanner.Err(); err != nil && !errors.Is(err, io.EOF) && ctx.Err() == nil {
			done <- err
			return
		}
		done <- nil
	}()
	return done, nil
}

// StreamEvents subscribes to GET /events on the predecessor and invokes onEvent
// for every decoded BridgeEvent until the stream closes (EOF) or ctx is cancelled.
func (bc *BridgeClient) StreamEvents(ctx context.Context, onEvent func(BridgeEvent)) error {
	done, err := bc.SubscribeEvents(ctx, onEvent)
	if err != nil {
		return err
	}
	return <-done
}

// Steer forwards a mid-turn Steer request to the draining predecessor.
func (bc *BridgeClient) Steer(ctx context.Context, req SteerRequest) (SteerResponse, error) {
	if bc == nil || bc.sock == "" {
		return SteerResponse{Closed: true}, errors.New("bridge client closed")
	}
	b, err := json.Marshal(req)
	if err != nil {
		return SteerResponse{}, err
	}
	httpReq, err := http.NewRequestWithContext(ctx, http.MethodPost, "http://predecessor/steer", bytes.NewReader(b))
	if err != nil {
		return SteerResponse{}, err
	}
	httpReq.Header.Set("Content-Type", "application/json")
	resp, err := bc.client.Do(httpReq)
	if err != nil {
		return SteerResponse{Closed: true}, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return SteerResponse{}, fmt.Errorf("bridge steer HTTP %d", resp.StatusCode)
	}
	var out SteerResponse
	if err := json.NewDecoder(io.LimitReader(resp.Body, 1<<20)).Decode(&out); err != nil {
		return SteerResponse{}, err
	}
	return out, nil
}

// Cancel forwards a Cancel request to the draining predecessor.
func (bc *BridgeClient) Cancel(ctx context.Context, req CancelRequest) error {
	if bc == nil || bc.sock == "" {
		return nil
	}
	b, err := json.Marshal(req)
	if err != nil {
		return err
	}
	httpReq, err := http.NewRequestWithContext(ctx, http.MethodPost, "http://predecessor/cancel", bytes.NewReader(b))
	if err != nil {
		return err
	}
	httpReq.Header.Set("Content-Type", "application/json")
	resp, err := bc.client.Do(httpReq)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	return nil
}

// QueueHandoff forwards a mid-turn QueueHandoff request to the draining predecessor.
func (bc *BridgeClient) QueueHandoff(ctx context.Context, req HandoffRequest) (HandoffResponse, error) {
	if bc == nil || bc.sock == "" {
		return HandoffResponse{Closed: true}, errors.New("bridge client closed")
	}
	b, err := json.Marshal(req)
	if err != nil {
		return HandoffResponse{}, err
	}
	httpReq, err := http.NewRequestWithContext(ctx, http.MethodPost, "http://predecessor/handoff", bytes.NewReader(b))
	if err != nil {
		return HandoffResponse{}, err
	}
	httpReq.Header.Set("Content-Type", "application/json")
	resp, err := bc.client.Do(httpReq)
	if err != nil {
		return HandoffResponse{Closed: true}, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return HandoffResponse{}, fmt.Errorf("bridge handoff HTTP %d", resp.StatusCode)
	}
	var out HandoffResponse
	if err := json.NewDecoder(io.LimitReader(resp.Body, 1<<20)).Decode(&out); err != nil {
		return HandoffResponse{}, err
	}
	return out, nil
}

// SockPath returns the Unix socket path targeted by this client.
func (bc *BridgeClient) SockPath() string {
	if bc == nil {
		return ""
	}
	return bc.sock
}

// Close releases transport resources.
func (bc *BridgeClient) Close() {
	if bc != nil && bc.transport != nil {
		bc.transport.CloseIdleConnections()
	}
}
