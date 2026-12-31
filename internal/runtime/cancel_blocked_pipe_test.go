package runtime

import (
	"bufio"
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// TestBlockedPipeCancelHelperProcess is a deterministic subprocess used to simulate a
// CLI that stops consuming stdin so the parent's stdin pipe fills completely.
func TestBlockedPipeCancelHelperProcess(t *testing.T) {
	mode := os.Getenv("BLOCKED_PIPE_CANCEL_HELPER")
	if mode == "" {
		return
	}
	defer os.Exit(0)

	writeMsg := func(v any) {
		b, _ := json.Marshal(v)
		_, _ = os.Stdout.Write(append(b, '\n'))
	}
	markReady := func() {
		if p := os.Getenv("BLOCKED_PIPE_CANCEL_READY"); p != "" {
			_ = os.WriteFile(p, []byte("1"), 0600)
		}
	}
	if mode == "claude-noread" {
		// Never consumes stdin: used to block the parent's initial frame write.
		time.Sleep(60 * time.Second)
		return
	}
	if mode == "claude-early-exit" {
		_, _ = os.Stderr.WriteString("fatal startup error\n")
		os.Exit(1)
	}
	if mode == "claude-startup-burst" {
		// Emit >256 KiB of SessionStart hook events BEFORE reading stdin so both
		// Windows (4 KiB) and Unix (64 KiB) pipes deadlock unless stdout is drained
		// concurrently with the initial stdin write.
		writeMsg(map[string]any{
			"type":       "system",
			"subtype":    "hook_response",
			"hook_name":  "SessionStart:startup",
			"hook_event": "SessionStart",
			"output":     strings.Repeat("H", 256*1024),
		})
		scanner := bufio.NewScanner(os.Stdin)
		scanner.Buffer(make([]byte, 64*1024), 8*1024*1024)
		if !scanner.Scan() {
			os.Exit(2)
		}
		writeMsg(map[string]any{"type": "system", "subtype": "init", "session_id": "burst-claude-1", "model": "mock"})
		writeMsg(map[string]any{"type": "assistant", "message": map[string]any{
			"id":      "msg_burst_1",
			"content": []map[string]any{{"type": "text", "text": "ok"}},
		}})
		writeMsg(map[string]any{"type": "result", "subtype": "success", "is_error": false, "session_id": "burst-claude-1"})
		return
	}
	scanner := bufio.NewScanner(os.Stdin)
	scanner.Buffer(make([]byte, 64*1024), 8*1024*1024)

	switch mode {
	case "acp-noread":
		for scanner.Scan() {
			line := strings.TrimSpace(scanner.Text())
			if line == "" {
				continue
			}
			var req struct {
				ID     json.RawMessage `json:"id"`
				Method string          `json:"method"`
			}
			_ = json.Unmarshal([]byte(line), &req)
			switch req.Method {
			case "initialize":
				writeMsg(map[string]any{"jsonrpc": "2.0", "id": req.ID, "result": map[string]any{"protocolVersion": 1}})
			case "session/new":
				writeMsg(map[string]any{"jsonrpc": "2.0", "id": req.ID, "result": map[string]any{"sessionId": "stall-acp-noread"}})
				markReady()
				time.Sleep(60 * time.Second)
				return
			}
		}
	case "codex-noread":
		for scanner.Scan() {
			line := strings.TrimSpace(scanner.Text())
			if line == "" {
				continue
			}
			var req struct {
				ID     json.RawMessage `json:"id"`
				Method string          `json:"method"`
			}
			_ = json.Unmarshal([]byte(line), &req)
			switch req.Method {
			case "initialize":
				writeMsg(map[string]any{"jsonrpc": "2.0", "id": req.ID, "result": map[string]any{}})
			case "thread/start", "thread/resume":
				writeMsg(map[string]any{"jsonrpc": "2.0", "id": req.ID, "result": map[string]any{
					"thread": map[string]any{"id": "stall-codex-noread", "model": "mock"},
					"model":  "mock",
				}})
				markReady()
				time.Sleep(60 * time.Second)
				return
			}
		}
	case "pi-noread":
		for scanner.Scan() {
			line := strings.TrimSpace(scanner.Text())
			if line == "" {
				continue
			}
			var req struct {
				ID   string `json:"id"`
				Type string `json:"type"`
			}
			_ = json.Unmarshal([]byte(line), &req)
			if req.Type == "get_state" {
				writeMsg(map[string]any{"id": req.ID, "type": "response", "success": true, "data": map[string]any{
					"sessionId": "stall-pi-noread",
					"model":     map[string]any{"id": "mock"},
				}})
				markReady()
				time.Sleep(60 * time.Second)
				return
			}
		}
	case "acp":
		for scanner.Scan() {
			line := strings.TrimSpace(scanner.Text())
			if line == "" {
				continue
			}
			var req struct {
				ID     json.RawMessage `json:"id"`
				Method string          `json:"method"`
			}
			_ = json.Unmarshal([]byte(line), &req)
			switch req.Method {
			case "initialize":
				writeMsg(map[string]any{"jsonrpc": "2.0", "id": req.ID, "result": map[string]any{"protocolVersion": 1}})
			case "session/new":
				writeMsg(map[string]any{"jsonrpc": "2.0", "id": req.ID, "result": map[string]any{"sessionId": "stall-acp-1"}})
			case "session/prompt":
				writeMsg(map[string]any{
					"jsonrpc": "2.0",
					"method":  "session/update",
					"params": map[string]any{
						"sessionId": "stall-acp-1",
						"update":    map[string]any{"sessionUpdate": "agent_message_chunk", "content": map[string]any{"type": "text", "text": "ready"}},
					},
				})
				time.Sleep(60 * time.Second)
				return
			}
		}
	case "codex":
		for scanner.Scan() {
			line := strings.TrimSpace(scanner.Text())
			if line == "" {
				continue
			}
			var req struct {
				ID     json.RawMessage `json:"id"`
				Method string          `json:"method"`
			}
			_ = json.Unmarshal([]byte(line), &req)
			switch req.Method {
			case "initialize":
				writeMsg(map[string]any{"jsonrpc": "2.0", "id": req.ID, "result": map[string]any{}})
			case "thread/start", "thread/resume":
				writeMsg(map[string]any{"jsonrpc": "2.0", "id": req.ID, "result": map[string]any{
					"thread": map[string]any{"id": "stall-thread-1", "model": "mock"},
					"model":  "mock",
				}})
			case "turn/start":
				writeMsg(map[string]any{"jsonrpc": "2.0", "id": req.ID, "result": map[string]any{
					"turn": map[string]any{"id": "stall-turn-1"},
				}})
				time.Sleep(60 * time.Second)
				return
			}
		}
	case "pi":
		for scanner.Scan() {
			line := strings.TrimSpace(scanner.Text())
			if line == "" {
				continue
			}
			var req struct {
				ID   string `json:"id"`
				Type string `json:"type"`
			}
			_ = json.Unmarshal([]byte(line), &req)
			switch req.Type {
			case "get_state":
				writeMsg(map[string]any{"id": req.ID, "type": "response", "success": true, "data": map[string]any{
					"sessionId": "stall-pi-1",
					"model":     map[string]any{"id": "mock"},
				}})
			case "prompt":
				writeMsg(map[string]any{"id": req.ID, "type": "response", "success": true})
				time.Sleep(60 * time.Second)
				return
			}
		}
	case "claude":
		if !scanner.Scan() {
			return
		}
		writeMsg(map[string]any{"type": "system", "subtype": "init", "session_id": "stall-claude-1", "model": "mock"})
		writeMsg(map[string]any{"type": "assistant", "message": map[string]any{
			"id":      "msg_1",
			"content": []map[string]any{{"type": "text", "text": "ready"}},
		}})
		time.Sleep(60 * time.Second)
		return
	}
	time.Sleep(60 * time.Second)
}

func waitForBlockedSteer(t *testing.T, steerDone <-chan error) {
	t.Helper()
	select {
	case err := <-steerDone:
		t.Fatalf("huge Steer unexpectedly returned before cancel (err=%v); pipe was not blocked", err)
	case <-time.After(120 * time.Millisecond):
	}
}

func waitBlockedPipeCancelTeardown(t *testing.T, handle RunHandle, steerDone <-chan error, cancel context.CancelFunc) {
	t.Helper()
	start := time.Now()
	cancel()

	var sawCancelErr, sawDone bool
	eventsClosed := make(chan struct{})
	go func() {
		defer close(eventsClosed)
		for ev := range handle.Events() {
			if ev.Kind == EventError && ev.Err != "" {
				sawCancelErr = true
			}
			if ev.Kind == EventDone {
				sawDone = true
			}
		}
	}()
	select {
	case <-eventsClosed:
	case <-time.After(6 * time.Second):
		t.Fatalf("cancel hung with a full stdin pipe (blocked write held lock): elapsed=%v", time.Since(start))
	}
	select {
	case err := <-steerDone:
		if err == nil {
			t.Fatal("blocked Steer should return an error after process tree kill")
		}
	case <-time.After(4 * time.Second):
		t.Fatal("blocked Steer goroutine did not return after process tree kill")
	}
	if !sawCancelErr || !sawDone {
		t.Fatalf("expected cancel error and done events, got err=%v done=%v", sawCancelErr, sawDone)
	}
}

func TestClaudeInitialFrameWriteBlockedCancelDoesNotHang(t *testing.T) {
	t.Parallel()
	tmpDir := t.TempDir()
	r := &ClaudeRunner{
		Binary: os.Args[0],
		Args:   []string{"-test.run=TestBlockedPipeCancelHelperProcess"},
	}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	type runResult struct {
		handle RunHandle
		err    error
	}
	resCh := make(chan runResult, 1)
	go func() {
		h, err := r.Run(ctx, RunRequest{
			Cwd:    tmpDir,
			Prompt: strings.Repeat("X", 4*1024*1024),
			Env:    map[string]string{"BLOCKED_PIPE_CANCEL_HELPER": "claude-noread"},
		})
		resCh <- runResult{handle: h, err: err}
	}()
	select {
	case res := <-resCh:
		t.Fatalf("Run returned before cancel despite a blocked initial frame write (handle=%v err=%v)", res.handle, res.err)
	case <-time.After(150 * time.Millisecond):
	}
	cancel()
	select {
	case res := <-resCh:
		if res.err == nil {
			t.Fatal("expected an error from the canceled initial frame write")
		}
	case <-time.After(6 * time.Second):
		t.Fatal("Claude Run hung on a blocked initial frame write after cancel")
	}
}

func TestClaudeLargeStartupStdoutAndLargeInitialPromptDoesNotDeadlock(t *testing.T) {
	t.Parallel()
	tmpDir := t.TempDir()
	r := &ClaudeRunner{
		Binary: os.Args[0],
		Args:   []string{"-test.run=TestBlockedPipeCancelHelperProcess"},
	}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()

	handle, err := r.Run(ctx, RunRequest{
		Cwd:    tmpDir,
		Prompt: strings.Repeat("P", 256*1024),
		Env:    map[string]string{"BLOCKED_PIPE_CANCEL_HELPER": "claude-startup-burst"},
	})
	if err != nil {
		t.Fatalf("Claude Run deadlocked or failed with large startup stdout + large prompt: %v", err)
	}
	var gotText strings.Builder
	var sawDone bool
	for ev := range handle.Events() {
		switch ev.Kind {
		case EventTextDelta:
			gotText.WriteString(ev.Text)
		case EventError:
			t.Fatalf("unexpected error event: %s", ev.Err)
		case EventDone:
			sawDone = true
		}
	}
	if !sawDone || gotText.String() != "ok" {
		t.Fatalf("unexpected stream result: sawDone=%v text=%q", sawDone, gotText.String())
	}
}

func TestClaudeInitialPromptWriteFailureSurfacesStderr(t *testing.T) {
	t.Parallel()
	tmpDir := t.TempDir()
	r := &ClaudeRunner{
		Binary: os.Args[0],
		Args:   []string{"-test.run=TestBlockedPipeCancelHelperProcess"},
	}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()

	handle, err := r.Run(ctx, RunRequest{
		Cwd:    tmpDir,
		Prompt: strings.Repeat("E", 256*1024),
		Env:    map[string]string{"BLOCKED_PIPE_CANCEL_HELPER": "claude-early-exit"},
	})
	if err == nil {
		// On very fast exits where stdin write still landed in kernel buffer before close,
		// drain events and verify the surfaced error event contains stderr.
		var errMsg string
		for ev := range handle.Events() {
			if ev.Kind == EventError {
				errMsg = ev.Err
			}
		}
		if !strings.Contains(errMsg, "fatal startup error") {
			t.Fatalf("expected fatal startup error in stream events, got %q", errMsg)
		}
		return
	}
	if !strings.Contains(err.Error(), "fatal startup error") {
		t.Fatalf("expected stderr detail in Run error, got: %v", err)
	}
}

func waitHelperReady(t *testing.T, path string) {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		if _, err := os.Stat(path); err == nil {
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatalf("timed out waiting for helper ready marker %s", path)
}

func runInitialPromptBlockedCancelTest(t *testing.T, mode string, run func(ctx context.Context, req RunRequest) (RunHandle, error)) {
	t.Helper()
	ready := filepath.Join(t.TempDir(), "ready")
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	type runResult struct {
		handle RunHandle
		err    error
	}
	cwd := t.TempDir()
	resCh := make(chan runResult, 1)
	go func() {
		h, err := run(ctx, RunRequest{
			Cwd:    cwd,
			Prompt: strings.Repeat("X", 4*1024*1024),
			Env: map[string]string{
				"BLOCKED_PIPE_CANCEL_HELPER": mode,
				"BLOCKED_PIPE_CANCEL_READY":  ready,
			},
		})
		resCh <- runResult{handle: h, err: err}
	}()
	waitHelperReady(t, ready)
	time.Sleep(100 * time.Millisecond)
	select {
	case res := <-resCh:
		t.Fatalf("Run returned before cancel despite a blocked initial prompt write (handle=%v err=%v)", res.handle, res.err)
	default:
	}
	cancel()
	select {
	case res := <-resCh:
		if res.err == nil {
			t.Fatal("expected an error from the canceled initial prompt write")
		}
	case <-time.After(6 * time.Second):
		t.Fatal("Run hung on a blocked initial prompt write after cancel")
	}
}

func TestACPInitialPromptWriteBlockedCancelDoesNotHang(t *testing.T) {
	t.Parallel()
	r := &ACPRunner{
		Binary: os.Args[0],
		Args:   []string{"-test.run=TestBlockedPipeCancelHelperProcess"},
	}
	runInitialPromptBlockedCancelTest(t, "acp-noread", r.Run)
}

func TestCodexInitialPromptWriteBlockedCancelDoesNotHang(t *testing.T) {
	t.Parallel()
	r := &CodexRunner{
		Binary: os.Args[0],
		Args:   []string{"-test.run=TestBlockedPipeCancelHelperProcess"},
	}
	runInitialPromptBlockedCancelTest(t, "codex-noread", r.Run)
}

func TestPiInitialPromptWriteBlockedCancelDoesNotHang(t *testing.T) {
	t.Parallel()
	r := &PiRunner{
		Binary:     os.Args[0],
		SessionDir: t.TempDir(),
		Args:       []string{"-test.run=TestBlockedPipeCancelHelperProcess"},
	}
	runInitialPromptBlockedCancelTest(t, "pi-noread", r.Run)
}

func waitEventText(t *testing.T, handle RunHandle, want string) {
	t.Helper()
	deadline := time.After(4 * time.Second)
	for {
		select {
		case ev, ok := <-handle.Events():
			if !ok {
				t.Fatalf("events closed before seeing %q", want)
			}
			if ev.Kind == EventTextDelta && strings.Contains(ev.Text, want) {
				return
			}
		case <-deadline:
			t.Fatalf("timed out waiting for text %q", want)
		}
	}
}

func TestFullPipeWriteBlockedCancelDoesNotDeadlockACP(t *testing.T) {
	t.Parallel()
	// Mirrors AGY concurrent session/prompt steering: the initial prompt keeps
	// inFlight=1 while a second blocked Steer raises inFlight=2; cancellation
	// must still force-kill the tree without waiting on handle.mu/writeMu.
	tmpDir := t.TempDir()
	r := &ACPRunner{
		Binary:                     os.Args[0],
		Args:                       []string{"-test.run=TestBlockedPipeCancelHelperProcess"},
		AllowConcurrentPromptSteer: true,
	}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	handle, err := r.Run(ctx, RunRequest{
		Cwd:    tmpDir,
		Prompt: "hello",
		Env:    map[string]string{"BLOCKED_PIPE_CANCEL_HELPER": "acp"},
	})
	if err != nil {
		t.Fatalf("Run failed: %v", err)
	}
	waitEventText(t, handle, "ready")
	huge := strings.Repeat("A", 4*1024*1024)
	steerDone := make(chan error, 1)
	go func() { steerDone <- handle.Steer(context.Background(), huge) }()
	waitForBlockedSteer(t, steerDone)
	waitBlockedPipeCancelTeardown(t, handle, steerDone, cancel)
}

func TestFullPipeWriteBlockedCancelDoesNotDeadlockCodex(t *testing.T) {
	t.Parallel()
	tmpDir := t.TempDir()
	r := &CodexRunner{
		Binary: os.Args[0],
		Args:   []string{"-test.run=TestBlockedPipeCancelHelperProcess"},
	}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	handle, err := r.Run(ctx, RunRequest{
		Cwd:    tmpDir,
		Prompt: "hello",
		Env:    map[string]string{"BLOCKED_PIPE_CANCEL_HELPER": "codex"},
	})
	if err != nil {
		t.Fatalf("Run failed: %v", err)
	}
	huge := strings.Repeat("B", 4*1024*1024)
	steerDone := make(chan error, 1)
	go func() { steerDone <- handle.Steer(context.Background(), huge) }()
	waitForBlockedSteer(t, steerDone)
	waitBlockedPipeCancelTeardown(t, handle, steerDone, cancel)
}

func TestFullPipeWriteBlockedCancelDoesNotDeadlockPi(t *testing.T) {
	t.Parallel()
	tmpDir := t.TempDir()
	r := &PiRunner{
		Binary:     os.Args[0],
		SessionDir: t.TempDir(),
		Args:       []string{"-test.run=TestBlockedPipeCancelHelperProcess"},
	}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	handle, err := r.Run(ctx, RunRequest{
		Cwd:    tmpDir,
		Prompt: "hello",
		Env:    map[string]string{"BLOCKED_PIPE_CANCEL_HELPER": "pi"},
	})
	if err != nil {
		t.Fatalf("Run failed: %v", err)
	}
	huge := strings.Repeat("C", 4*1024*1024)
	steerDone := make(chan error, 1)
	go func() { steerDone <- handle.Steer(context.Background(), huge) }()
	waitForBlockedSteer(t, steerDone)
	waitBlockedPipeCancelTeardown(t, handle, steerDone, cancel)
}

func TestFullPipeWriteBlockedCancelDoesNotDeadlockClaude(t *testing.T) {
	t.Parallel()
	tmpDir := t.TempDir()
	r := &ClaudeRunner{
		Binary: os.Args[0],
		Args:   []string{"-test.run=TestBlockedPipeCancelHelperProcess"},
	}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	handle, err := r.Run(ctx, RunRequest{
		Cwd:    tmpDir,
		Prompt: "hello",
		Env:    map[string]string{"BLOCKED_PIPE_CANCEL_HELPER": "claude"},
	})
	if err != nil {
		t.Fatalf("Run failed: %v", err)
	}
	waitEventText(t, handle, "ready")
	huge := strings.Repeat("D", 4*1024*1024)
	steerDone := make(chan error, 1)
	go func() { steerDone <- handle.Steer(context.Background(), huge) }()
	waitForBlockedSteer(t, steerDone)
	waitBlockedPipeCancelTeardown(t, handle, steerDone, cancel)
}

func envValue(env []string, key string) (string, bool) {
	for _, kv := range env {
		k, v, ok := strings.Cut(kv, "=")
		if ok && strings.EqualFold(k, key) {
			return v, true
		}
	}
	return "", false
}

func TestAgentEnvAppliesNonInteractiveGitEnv(t *testing.T) {
	t.Setenv("CI", "keep-ci")
	t.Setenv("PAGER", "keep-pager")
	env := sanitizeEnv("", nil, map[string]string{"GIT_TERMINAL_PROMPT": "1"})
	if v, ok := envValue(env, "GIT_TERMINAL_PROMPT"); !ok || v != "0" {
		t.Fatalf("expected GIT_TERMINAL_PROMPT=0, got %q (present=%v)", v, ok)
	}
	if v, ok := envValue(env, "GCM_INTERACTIVE"); !ok || v != "never" {
		t.Fatalf("expected GCM_INTERACTIVE=never, got %q (present=%v)", v, ok)
	}
	if v, _ := envValue(env, "CI"); v != "keep-ci" {
		t.Fatalf("must not overwrite CI=1 globally, got CI=%q", v)
	}
	if v, _ := envValue(env, "PAGER"); v != "keep-pager" {
		t.Fatalf("must not overwrite PAGER=cat globally, got PAGER=%q", v)
	}
	r := &ACPRunner{}
	_, acpEnv := r.prepareRunEnv(RunRequest{Env: map[string]string{"GIT_TERMINAL_PROMPT": "1"}}, nil)
	if v, ok := envValue(acpEnv, "GIT_TERMINAL_PROMPT"); !ok || v != "0" {
		t.Fatalf("ACP prepareRunEnv must force GIT_TERMINAL_PROMPT=0, got %q", v)
	}
	if v, ok := envValue(acpEnv, "GCM_INTERACTIVE"); !ok || v != "never" {
		t.Fatalf("ACP prepareRunEnv must force GCM_INTERACTIVE=never, got %q", v)
	}
}
