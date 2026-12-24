package handoff

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestStateReadWriteAndRemoveIfOwner(t *testing.T) {
	t.Parallel()
	dbPath := filepath.Join(t.TempDir(), "clowder.db")
	want := State{
		PID:              4242,
		Addr:             "127.0.0.1:3030",
		DataPath:         dbPath,
		Version:          "v2.1.0",
		ManagedByDesktop: true,
	}
	if err := WriteState(dbPath, want); err != nil {
		t.Fatalf("WriteState: %v", err)
	}
	got, err := ReadState(dbPath)
	if err != nil {
		t.Fatalf("ReadState: %v", err)
	}
	if !got.ManagedByDesktop || got.PID != 4242 || got.Addr != want.Addr {
		t.Fatalf("unexpected state: %+v", got)
	}
	// Wrong PID must not remove state.
	RemoveStateIfOwner(dbPath, 9999)
	if _, err := os.Stat(StatePath(dbPath)); err != nil {
		t.Fatalf("wrong PID removed server.json: %v", err)
	}
	RemoveStateIfOwner(dbPath, 4242)
	if _, err := os.Stat(StatePath(dbPath)); !os.IsNotExist(err) {
		t.Fatalf("owner PID did not remove server.json: err=%v", err)
	}
}

func TestRequestShutdownAndFactoryResetClientRoundTrip(t *testing.T) {
	t.Parallel()
	var gotShutdownReason string
	var gotResetDataPath string
	var resumed bool

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/v1/local/shutdown":
			var req ShutdownRequest
			_ = json.NewDecoder(r.Body).Decode(&req)
			gotShutdownReason = req.Reason
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte(`{"status":"shutting_down"}`))
		case "/api/v1/local/factory-reset/begin":
			var req BeginFactoryResetRequest
			_ = json.NewDecoder(r.Body).Decode(&req)
			gotResetDataPath = req.DataPath
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte(`{"paused":true}`))
		case "/api/v1/local/factory-reset/resume":
			resumed = true
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte(`{"status":"resumed"}`))
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()

	res, err := RequestBeginFactoryReset(ctx, srv.URL, "/tmp/clowder.db")
	if err != nil || !res.Paused || gotResetDataPath != "/tmp/clowder.db" {
		t.Fatalf("RequestBeginFactoryReset: res=%+v err=%v path=%q", res, err, gotResetDataPath)
	}
	if err := RequestResumeFactoryReset(ctx, srv.URL); err != nil || !resumed {
		t.Fatalf("RequestResumeFactoryReset: err=%v resumed=%v", err, resumed)
	}
	if err := RequestShutdown(ctx, srv.URL, "desktop quit"); err != nil || gotShutdownReason != "desktop quit" {
		t.Fatalf("RequestShutdown: err=%v reason=%q", err, gotShutdownReason)
	}
}

func TestSpawnServeValidatesMissingBinary(t *testing.T) {
	t.Parallel()
	_, err := SpawnServe(context.Background(), SpawnOptions{
		CLIBinPath:   filepath.Join(t.TempDir(), "missing-clowder"),
		DataPath:     filepath.Join(t.TempDir(), "clowder.db"),
		ReadyTimeout: time.Second,
	})
	if err == nil || !strings.Contains(err.Error(), "not found") {
		t.Fatalf("expected missing binary error, got %v", err)
	}
}

func TestServerLockExclusivityAndRelease(t *testing.T) {
	t.Parallel()
	dbPath := filepath.Join(t.TempDir(), "clowder.db")
	lock1, err := AcquireServerLock(dbPath)
	if err != nil {
		t.Fatalf("AcquireServerLock first: %v", err)
	}
	if _, err := AcquireServerLock(dbPath); !errors.Is(err, ErrServerLockBusy) {
		lock1.Release()
		t.Fatalf("expected ErrServerLockBusy while lock1 is held, got %v", err)
	}
	lock1.Release()

	lock2, err := AcquireServerLock(dbPath)
	if err != nil {
		t.Fatalf("AcquireServerLock after release: %v", err)
	}
	lock2.Release()

	if !IsProcessAlive(os.Getpid()) {
		t.Fatal("expected current process PID to report alive")
	}
	if IsProcessAlive(0) || IsProcessAlive(-1) {
		t.Fatal("expected non-positive PID to report not alive")
	}
}
