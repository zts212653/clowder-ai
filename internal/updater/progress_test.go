package updater

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"sync"
	"testing"
	"time"
)

func saveAndRestoreDownloadTimeouts(t *testing.T) {
	t.Helper()
	origWarn := DownloadStallWarnAfter
	origAbort := DownloadStallAbortAfter
	origMax := DownloadMaxTotalTime
	origTick := DownloadProgressTick
	t.Cleanup(func() {
		DownloadStallWarnAfter = origWarn
		DownloadStallAbortAfter = origAbort
		DownloadMaxTotalTime = origMax
		DownloadProgressTick = origTick
	})
}

func TestDownloadToFileWithProgressKnownAndUnknownTotal(t *testing.T) {
	saveAndRestoreDownloadTimeouts(t)
	DownloadProgressTick = 20 * time.Millisecond

	payload := bytes.Repeat([]byte("A"), 128*1024)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/known":
			w.Header().Set("Content-Length", "131072")
			_, _ = w.Write(payload)
		case "/chunked":
			fl, ok := w.(http.Flusher)
			if !ok {
				http.Error(w, "no flusher", http.StatusInternalServerError)
				return
			}
			half := len(payload) / 2
			_, _ = w.Write(payload[:half])
			fl.Flush()
			time.Sleep(35 * time.Millisecond)
			_, _ = w.Write(payload[half:])
			fl.Flush()
		}
	}))
	defer srv.Close()

	// Case 1: known Content-Length
	var mu sync.Mutex
	var events []UpdateProgress
	dest1 := filepath.Join(t.TempDir(), "pkg1.bin")
	err := DownloadToFileWithProgress(context.Background(), srv.URL+"/known", dest1, "v2.0.0", DownloadOptions{
		Target: UpdateTargetDesktop,
		OnProgress: func(p UpdateProgress) {
			mu.Lock()
			events = append(events, p)
			mu.Unlock()
		},
	})
	if err != nil {
		t.Fatalf("known download failed: %v", err)
	}
	if len(events) == 0 || events[0].Phase != UpdatePhaseConnecting || events[0].Target != UpdateTargetDesktop {
		t.Fatalf("expected initial connecting event for desktop target, got %+v", events)
	}

	// Case 2: unknown Content-Length (chunked) must leave TotalBytes == 0
	events = nil
	dest2 := filepath.Join(t.TempDir(), "pkg2.bin")
	err = DownloadToFileWithProgress(context.Background(), srv.URL+"/chunked", dest2, "v2.0.0", DownloadOptions{
		Target: UpdateTargetCLI,
		OnProgress: func(p UpdateProgress) {
			mu.Lock()
			events = append(events, p)
			mu.Unlock()
		},
	})
	if err != nil {
		t.Fatalf("chunked download failed: %v", err)
	}
	var sawDownloading bool
	for _, ev := range events {
		if ev.TotalBytes != 0 {
			t.Fatalf("expected TotalBytes == 0 for unknown length, got %+v", ev)
		}
		if ev.Phase == UpdatePhaseDownloading {
			sawDownloading = true
		}
	}
	if !sawDownloading {
		t.Fatalf("expected downloading phase event, got %+v", events)
	}
}

func TestDownloadToFileWithProgressStallWarnAndResume(t *testing.T) {
	saveAndRestoreDownloadTimeouts(t)
	DownloadStallWarnAfter = 60 * time.Millisecond
	DownloadStallAbortAfter = 2 * time.Second
	DownloadProgressTick = 20 * time.Millisecond

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		fl := w.(http.Flusher)
		_, _ = w.Write([]byte("hello"))
		fl.Flush()
		time.Sleep(140 * time.Millisecond)
		_, _ = w.Write([]byte("-world"))
		fl.Flush()
	}))
	defer srv.Close()

	var mu sync.Mutex
	var sawStalled, sawResumedAfterStall bool
	dest := filepath.Join(t.TempDir(), "resume.bin")
	err := DownloadToFileWithProgress(context.Background(), srv.URL, dest, "v2.0.0", DownloadOptions{
		Target: UpdateTargetCLI,
		OnProgress: func(p UpdateProgress) {
			mu.Lock()
			defer mu.Unlock()
			if p.Stalled {
				sawStalled = true
			} else if sawStalled {
				sawResumedAfterStall = true
			}
		},
	})
	if err != nil {
		t.Fatalf("expected stall+resume download to succeed, got %v", err)
	}
	if !sawStalled || !sawResumedAfterStall {
		t.Fatalf("expected stalled=%v and resumed=%v to both be true", sawStalled, sawResumedAfterStall)
	}
}

func TestDownloadToFileWithProgressStallAbortAndTotalTimeout(t *testing.T) {
	saveAndRestoreDownloadTimeouts(t)

	// Stall abort while waiting for next byte
	DownloadStallWarnAfter = 40 * time.Millisecond
	DownloadStallAbortAfter = 120 * time.Millisecond
	DownloadMaxTotalTime = 5 * time.Second
	DownloadProgressTick = 15 * time.Millisecond

	stallSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		<-r.Context().Done()
	}))
	defer stallSrv.Close()

	dest1 := filepath.Join(t.TempDir(), "stall.bin")
	err := DownloadToFileWithProgress(context.Background(), stallSrv.URL, dest1, "v2.0.0", DownloadOptions{Target: UpdateTargetDesktop})
	if !errors.Is(err, ErrDownloadStalled) {
		t.Fatalf("expected ErrDownloadStalled, got %v", err)
	}

	// Safety total timeout even while bytes keep arriving
	DownloadStallWarnAfter = 5 * time.Second
	DownloadStallAbortAfter = 10 * time.Second
	DownloadMaxTotalTime = 120 * time.Millisecond

	dripSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		fl := w.(http.Flusher)
		tkr := time.NewTicker(20 * time.Millisecond)
		defer tkr.Stop()
		for {
			select {
			case <-r.Context().Done():
				return
			case <-tkr.C:
				_, _ = w.Write([]byte("x"))
				fl.Flush()
			}
		}
	}))
	defer dripSrv.Close()

	dest2 := filepath.Join(t.TempDir(), "timeout.bin")
	err = DownloadToFileWithProgress(context.Background(), dripSrv.URL, dest2, "v2.0.0", DownloadOptions{Target: UpdateTargetDesktop})
	if !errors.Is(err, ErrDownloadTimeout) {
		t.Fatalf("expected ErrDownloadTimeout, got %v", err)
	}
	if !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("expected wrapped context.DeadlineExceeded, got %v", err)
	}
}

func TestUpdateProgressEventJSONUnder200Bytes(t *testing.T) {
	t.Parallel()
	ev := UpdateProgressEvent{
		Progress: &UpdateProgress{
			Phase:           UpdatePhaseDownloading,
			Target:          UpdateTargetDesktop,
			DownloadedBytes: 17825792,
			TotalBytes:      42362470,
			BytesPerSecond:  2516582,
			ElapsedMs:       12345,
			IdleMs:          12345,
			Stalled:         true,
		},
	}
	b, err := json.Marshal(ev)
	if err != nil {
		t.Fatalf("marshal failed: %v", err)
	}
	if len(b) >= 200 {
		t.Fatalf("expected lightweight update_progress payload < 200B, got %dB: %s", len(b), string(b))
	}
}

func TestClassifyDownloadErrPreservesBothSentinelAndCause(t *testing.T) {
	t.Parallel()
	cause := context.Canceled
	err := classifyDownloadErr("pkg.zip", cause, context.Background(), true)
	if !errors.Is(err, ErrDownloadStalled) {
		t.Fatalf("missing ErrDownloadStalled sentinel: %v", err)
	}
	if !errors.Is(err, cause) {
		t.Fatalf("missing underlying cause in error chain: %v", err)
	}
}
