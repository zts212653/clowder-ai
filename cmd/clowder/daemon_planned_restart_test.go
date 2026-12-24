package main

import (
	"bytes"
	"context"
	"errors"
	"os"
	"path/filepath"
	"testing"

	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/localserver"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func TestStopRunningServerClearsPlannedRestartOnStopFailure(t *testing.T) {
	home := t.TempDir()
	t.Setenv("PATH", t.TempDir())
	t.Setenv("HOME", home)
	t.Setenv("USERPROFILE", home)

	ctx := context.Background()
	dbPath := filepath.Join(t.TempDir(), "daemon-rollback.db")
	inst, err := localserver.Start(ctx, localserver.Options{
		Addr:             "127.0.0.1:0",
		DataPath:         dbPath,
		Version:          "v2.0.0",
		SkipHandoverTake: true,
	})
	if err != nil {
		t.Fatalf("localserver.Start: %v", err)
	}
	defer func() { _ = inst.Close(ctx) }()

	// Point server state at the current live PID + inst.Addr() so stopRunningServerWithOptions
	// prepares planned restart and then invokes stopServerProcessFn.
	if err := localserver.WriteState(dbPath, localserver.State{
		PID:      os.Getpid(),
		Addr:     inst.Addr(),
		DataPath: dbPath,
		Version:  "v2.0.0",
	}); err != nil {
		t.Fatalf("WriteState: %v", err)
	}

	origStop := stopServerProcessFn
	stopServerProcessFn = func(pid int, force bool) error {
		return errors.New("simulated stop failure")
	}
	t.Cleanup(func() { stopServerProcessFn = origStop })

	var out bytes.Buffer
	_, wasRunning, stopErr := stopRunningServerWithOptions(dbPath, true, "clowder restart", &out)
	if !wasRunning || stopErr == nil {
		t.Fatalf("expected stop error while running, got wasRunning=%v err=%v", wasRunning, stopErr)
	}

	// Planned-restart manifest must have been rolled back via DELETE /api/v1/local/planned-restart.
	st, err := store.Open(dbPath)
	if err != nil {
		t.Fatalf("store.Open: %v", err)
	}
	defer func() { _ = st.Close() }()
	if raw, err := st.GetSetting(ctx, engine.PlannedRestartSettingKey); err != nil || raw != "" {
		t.Fatalf("expected planned-restart manifest cleared after stop failure, got raw=%q err=%v", raw, err)
	}

	// Engine must also be out of planned-restart pause so new topics/messages are accepted.
	tp, err := st.CreateTopic(ctx, store.Topic{Title: "回滚后可继续发消息"}, nil)
	if err != nil {
		t.Fatalf("CreateTopic: %v", err)
	}
	if _, err := inst.Engine().PostUserMessage(ctx, engine.PostInput{
		TopicID: tp.ID,
		Content: "hello after rollback",
	}); err != nil {
		t.Fatalf("expected engine to accept messages after stop-failure rollback, got %v", err)
	}
}
