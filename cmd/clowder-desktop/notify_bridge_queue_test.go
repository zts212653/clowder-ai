package main

import (
	"bufio"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/updater"
)

func TestDesktopBridgeFullQueuePreservesUserEventsAndFIFOOrderViaHandleEvents(t *testing.T) {
	t.Parallel()
	b := &desktopBridge{
		token:          "test-tok",
		clients:        make(map[chan bridgeSSEEvent]struct{}),
		pendingUpdates: make(map[chan bridgeSSEEvent]bridgeSSEEvent),
	}

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	req := httptest.NewRequest("GET", "/events?token=test-tok", nil).WithContext(ctx)
	pr, pw := io.Pipe()
	rw := &pipeResponseWriter{pw: pw, header: make(map[string][]string)}

	done := make(chan struct{})
	go func() {
		defer close(done)
		defer pw.Close()
		b.handleEvents(rw, req)
	}()

	// Wait for handleEvents to register its 16-slot client channel.
	var ch chan bridgeSSEEvent
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		b.mu.Lock()
		for c := range b.clients {
			ch = c
		}
		b.mu.Unlock()
		if ch != nil {
			break
		}
		time.Sleep(5 * time.Millisecond)
	}
	if ch == nil {
		t.Fatal("handleEvents did not register a client channel")
	}

	// While handleEvents is blocked writing ": connected", fill the 16-slot queue deterministically.
	b.mu.Lock()
	ch <- bridgeSSEEvent{Name: "files_dropped", Data: map[string]any{"count": 1}}
	ch <- bridgeSSEEvent{Name: "update_state", Data: updater.UpdateStatus{State: updater.UpdateStateDownloading, LatestVersion: "v2.0.41"}}
	for i := 0; i < 14; i++ {
		ch <- bridgeSSEEvent{Name: "notification_click", Data: map[string]any{"index": i}}
	}
	b.mu.Unlock()

	// Channel is now full (16/16). Emit terminal error state into pendingUpdates.
	b.EmitUpdateStatus(updater.UpdateStatus{State: updater.UpdateStateError, LatestVersion: "v2.0.41", Error: "stalled"})

	// Drain SSE stream until we see all 17 frames (1 files_dropped + 14 clicks + downloading + error).
	scanner := bufio.NewScanner(pr)
	var (
		clicks       int
		dropped      int
		updateStates []string
		curEvent     string
	)
	readDone := make(chan struct{})
	go func() {
		defer close(readDone)
		for scanner.Scan() {
			line := scanner.Text()
			if strings.HasPrefix(line, "event: ") {
				curEvent = strings.TrimPrefix(line, "event: ")
			} else if strings.HasPrefix(line, "data: ") {
				raw := strings.TrimPrefix(line, "data: ")
				switch curEvent {
				case "files_dropped":
					dropped++
				case "notification_click":
					clicks++
				case "update_state":
					var st updater.UpdateStatus
					if err := json.Unmarshal([]byte(raw), &st); err == nil {
						updateStates = append(updateStates, string(st.State))
					}
				}
				if dropped+clicks+len(updateStates) >= 17 {
					cancel()
					return
				}
			}
		}
	}()

	select {
	case <-readDone:
	case <-time.After(3 * time.Second):
		cancel()
		t.Fatalf("timed out waiting for 17 SSE frames: dropped=%d clicks=%d states=%v", dropped, clicks, updateStates)
	}
	<-done

	if dropped != 1 || clicks != 14 {
		t.Fatalf("expected dropped=1 clicks=14, got dropped=%d clicks=%d", dropped, clicks)
	}
	if len(updateStates) != 2 || updateStates[0] != "downloading" || updateStates[1] != "error" {
		t.Fatalf("expected FIFO update_state [downloading error], got %v", updateStates)
	}
}

type pipeResponseWriter struct {
	pw     *io.PipeWriter
	header http.Header
}

func (w *pipeResponseWriter) Header() http.Header         { return w.header }
func (w *pipeResponseWriter) WriteHeader(int)             {}
func (w *pipeResponseWriter) Flush()                      {}
func (w *pipeResponseWriter) Write(p []byte) (int, error) { return w.pw.Write(p) }

func TestFormatDesktopUpdateErrorDistinguishesChecksum30sTimeout(t *testing.T) {
	t.Parallel()
	err := fmt.Errorf("download checksums.txt: %w", updater.ErrDownloadTimeout)
	checksumMsg := formatDesktopUpdateError(updater.UpdatePhaseChecksum, err)
	if !strings.Contains(checksumMsg, "30") {
		t.Fatalf("expected checksum timeout message to mention 30 seconds, got %q", checksumMsg)
	}
	pkgMsg := formatDesktopUpdateError(updater.UpdatePhaseDownloading, err)
	if !strings.Contains(pkgMsg, "15") {
		t.Fatalf("expected package timeout message to mention 15 minutes, got %q", pkgMsg)
	}
}
