package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/handoff"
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

func TestManagedTurnRejectsForcedRestartStopUpdate(t *testing.T) {
	db := filepath.Join(t.TempDir(), "managed.db")
	t.Setenv("CLOWDER_DATA_PATH", db)
	for _, key := range []string{"CLOWDER_AGENT_ID", "CLOWDER_TOPIC_ID"} {
		t.Setenv("CLOWDER_AGENT_ID", "")
		t.Setenv("CLOWDER_TOPIC_ID", "")
		t.Setenv(key, "managed")
		for _, run := range []func([]string, string, io.Writer) error{runStopCLI, runRestartCLI, runUpdateCLI} {
			var out bytes.Buffer
			if err := run([]string{"--force"}, db, &out); err == nil || !strings.Contains(err.Error(), "--force") {
				t.Fatalf("%s: %v", key, err)
			}
		}
	}
}

func TestManagedRestartScopesProtectionToHost(t *testing.T) {
	db := filepath.Join(t.TempDir(), "host.db")
	t.Setenv("CLOWDER_DATA_PATH", db)
	t.Setenv("CLOWDER_AGENT_ID", "managed")
	t.Setenv("CLOWDER_TOPIC_ID", "managed")
	if err := runStopCLI([]string{"--force", "--data", filepath.Join(t.TempDir(), "test.db")}, db, io.Discard); err != nil {
		t.Fatal(err)
	}
	if err := runStopCLI([]string{"--force", "--data", db + ".other"}, db, io.Discard); err == nil {
		t.Fatal("shared server.json bypassed guard")
	}
	cmd := localserver.ColdRestartCommand(os.Args[0], db)
	for _, kv := range cmd.Environ() {
		k, v, _ := strings.Cut(kv, "=")
		if (strings.EqualFold(k, "CLOWDER_AGENT_ID") || strings.EqualFold(k, "CLOWDER_TOPIC_ID")) && v != "" {
			t.Fatal("helper inherited agent identity")
		}
	}
}

func TestColdRestartOfflineAndLegacyHost(t *testing.T) {
	t.Parallel()
	var out bytes.Buffer
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/v1/topics":
			_ = json.NewEncoder(w).Encode(map[string]any{"topics": []any{}})
		default:
			http.NotFound(w, r)
		}
	}))
	st := &serverState{PID: os.Getpid(), Addr: srv.Listener.Addr().String()}
	check := func(force, allowed bool) {
		t.Helper()
		if handled, err := delegateBusyRestart(st, "", "", "", force, &out); handled || (err == nil) != allowed {
			t.Fatalf("delegate: %v %v", handled, err)
		}
		if err := prepareColdRestart(st.Addr, "test", force, &out); (err == nil) != allowed {
			t.Fatalf("prepare: %v", err)
		}
	}
	check(false, true)
	srv.Close()
	live := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { http.Error(w, "snapshot failed", 500) }))
	defer live.Close()
	if err := prepareColdRestart(live.URL, "test", true, &out); err == nil {
		t.Fatal("ignored live snapshot failure")
	}
	check(false, false)
	check(true, true)
}

func TestForcedColdRestartDelegatesBeforeStopping(t *testing.T) {
	t.Setenv("CLOWDER_AGENT_ID", "")
	t.Setenv("CLOWDER_TOPIC_ID", "")
	db := filepath.Join(t.TempDir(), "busy.db")
	t.Setenv("CLOWDER_DATA_PATH", db)
	origStop := stopServerProcessFn
	stopServerProcessFn = func(int, bool) error { t.Fatal("caller tried to stop backend"); return nil }
	t.Cleanup(func() { stopServerProcessFn = origStop })
	for _, mode := range []string{"immediate", "server", "failure", "managed-update"} {
		requests := make(chan handoff.DeferRestartRequest, 1)
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch r.URL.Path {
			case "/api/v1/local/handover":
				http.NotFound(w, r)
			case "/api/v1/system/runtime":
				_ = json.NewEncoder(w).Encode(handoff.RuntimeSnapshot{PID: os.Getpid(), WorkingTopics: []string{"busy"}})
			case "/api/v1/local/defer-restart":
				var req handoff.DeferRestartRequest
				if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
					t.Error(err)
				}
				requests <- req
				if mode == "failure" {
					http.Error(w, "spawn failed", 500)
					return
				}
				_ = json.NewEncoder(w).Encode(handoff.DeferRestartResult{Armed: true, Mode: mode})
			default:
				t.Errorf("unexpected request %s", r.URL.Path)
				http.NotFound(w, r)
			}
		}))
		if err := localserver.WriteState(db, localserver.State{PID: os.Getpid(), Addr: srv.Listener.Addr().String(), DataPath: db}); err != nil {
			t.Fatal(err)
		}
		var out bytes.Buffer
		var err error
		if mode == "managed-update" {
			t.Setenv("CLOWDER_AGENT_ID", "agent")
			err = maybeRestartAfterUpdate("new-bin", db, true, "v2", false, nil, false, "backup", &out)
		} else {
			err = runRestartCLI([]string{"--cold", "--force", "--addr", "127.0.0.1:9001", "--verify-backup", "backup", "--restart-desktop", "desktop"}, db, &out)
		}
		srv.Close()
		if (err != nil) != (mode == "failure") {
			t.Fatalf("%s: %v %s", mode, err, out.String())
		}
		select {
		case req := <-requests:
			if mode == "managed-update" {
				if req.Immediate || req.CLIBinPath != "new-bin" || req.BackupBinPath != "backup" {
					t.Fatalf("managed update: %+v", req)
				}
				continue
			}
			if !req.Immediate || !req.RestartDesktop || req.DesktopPath != "desktop" || req.BackupBinPath != "backup" || req.CLIBinPath == "" || req.Addr != "127.0.0.1:9001" {
				t.Fatalf("incomplete delegation: %+v", req)
			}
		default:
			t.Fatal("restart was not delegated")
		}
	}
}
