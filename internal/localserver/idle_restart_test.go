package localserver

import (
	"context"
	"path/filepath"
	"testing"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/server"
)

func TestLocalDeferRestartArmsAndFiresWhenIdle(t *testing.T) {
	t.Parallel()
	dbPath := filepath.Join(t.TempDir(), "clowder.db")
	inst, err := Start(context.Background(), Options{
		Addr:             "127.0.0.1:0",
		DataPath:         dbPath,
		Version:          "v2.0.38-test",
		SkipHandoverTake: true,
	})
	if err != nil {
		t.Fatalf("Start failed: %v", err)
	}
	t.Cleanup(func() {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		_ = inst.Close(ctx)
	})

	fired := make(chan server.DeferRestartRequest, 1)
	inst.idleRestartMu.Lock()
	inst.idlePollInterval = 20 * time.Millisecond
	inst.idleStableTicks = 2
	inst.idleRestartExecFn = func(req server.DeferRestartRequest) error {
		fired <- req
		return nil
	}
	inst.idleRestartMu.Unlock()

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	res, err := RequestDeferRestart(ctx, inst.URL(), server.DeferRestartRequest{
		TargetVersion:  "v2.0.39",
		BackupBinPath:  `C:\tmp\clowder.exe.prev`,
		DesktopPath:    `C:\tmp\clowder-desktop.exe`,
		RestartDesktop: true,
		Reason:         "test idle restart",
	})
	if err != nil {
		t.Fatalf("RequestDeferRestart failed: %v", err)
	}
	if !res.Armed || res.Mode != "server" || res.TargetVersion != "v2.0.39" {
		t.Fatalf("unexpected DeferRestartResult: %+v", res)
	}

	select {
	case req := <-fired:
		if req.TargetVersion != "v2.0.39" || req.BackupBinPath != `C:\tmp\clowder.exe.prev` || !req.RestartDesktop {
			t.Fatalf("unexpected fired DeferRestartRequest: %+v", req)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("expected deferred idle restart watcher to fire once idle")
	}
	req := server.DeferRestartRequest{Immediate: true, BackupBinPath: "backup", DesktopPath: "desktop", RestartDesktop: true, Addr: "127.0.0.1:9876"}
	if res, err := RequestDeferRestart(ctx, inst.URL(), req); err != nil || !res.Armed || res.Mode != "immediate" {
		t.Fatalf("immediate restart: %+v %v", res, err)
	}
	select {
	case got := <-fired:
		if got != req {
			t.Fatalf("lost options: %+v", got)
		}
	case <-ctx.Done():
		t.Fatal("helper never started")
	}
	inst.idleRestartMu.Lock()
	inst.idleRestartExecFn = func(server.DeferRestartRequest) error { return context.Canceled }
	inst.idleRestartMu.Unlock()
	if _, err := RequestDeferRestart(ctx, inst.URL(), req); err == nil {
		t.Fatal("spawn failure reported as success")
	}
}
