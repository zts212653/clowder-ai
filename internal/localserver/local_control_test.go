package localserver

import (
	"context"
	"path/filepath"
	"testing"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/handoff"
)

func TestManagedByDesktopStateAndLocalControlEndpoints(t *testing.T) {
	dbPath := filepath.Join(t.TempDir(), "clowder.db")
	inst, err := Start(context.Background(), Options{
		Addr:             "127.0.0.1:0",
		DataPath:         dbPath,
		Version:          "v2.1.0-test",
		ManagedByDesktop: true,
		SkipHandoverTake: true,
	})
	if err != nil {
		t.Fatalf("Start: %v", err)
	}
	t.Cleanup(func() {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		_ = inst.Close(ctx)
	})

	st, err := handoff.ReadState(dbPath)
	if err != nil {
		t.Fatalf("ReadState: %v", err)
	}
	if !st.ManagedByDesktop || st.PID == 0 {
		t.Fatalf("expected ManagedByDesktop=true in server.json, got %+v", st)
	}

	// Begin + resume factory reset over loopback HTTP.
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	beginRes, err := handoff.RequestBeginFactoryReset(ctx, inst.URL(), dbPath)
	if err != nil {
		t.Fatalf("RequestBeginFactoryReset: %v", err)
	}
	if !beginRes.Paused || len(beginRes.WorkingTopics) != 0 {
		t.Fatalf("expected paused=true with 0 working topics, got %+v", beginRes)
	}
	if err := handoff.RequestResumeFactoryReset(ctx, inst.URL()); err != nil {
		t.Fatalf("RequestResumeFactoryReset: %v", err)
	}

	// Local shutdown endpoint closes ShutdownRequested() cleanly.
	if err := handoff.RequestShutdown(ctx, inst.URL(), "test shutdown"); err != nil {
		t.Fatalf("RequestShutdown: %v", err)
	}
	select {
	case <-inst.ShutdownRequested():
	case <-time.After(2 * time.Second):
		t.Fatal("expected ShutdownRequested() to close after POST /api/v1/local/shutdown")
	}
}
