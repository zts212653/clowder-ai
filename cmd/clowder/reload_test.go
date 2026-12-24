//go:build darwin || linux

package main

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/localserver"
)

// TestHotReloadPreservesRunningSession verifies real multi-process zero-downtime hot
// handover: an old `clowder serve` process running a live mock turn hands its TCP socket
// to a newly compiled successor via `clowder reload`, keeps the turn alive without marking
// it interrupted, and exits cleanly once the turn finishes.
func TestHotReloadPreservesRunningSession(t *testing.T) {
	t.Parallel()
	tmpDir := t.TempDir()
	binOld := filepath.Join(tmpDir, "clowder-v1")
	binNew := filepath.Join(tmpDir, "clowder-v2")

	buildBinsParallel(t, [][2]string{
		{binOld, "v2.0.0-old"},
		{binNew, "v2.0.0-new"},
	})

	dbPath := filepath.Join(tmpDir, "clowder.db")
	fakeHome := filepath.Join(tmpDir, "home")
	_ = os.MkdirAll(fakeHome, 0o755)
	isolatedEnv := append(os.Environ(), "HOME="+fakeHome, "CLOWDER_HOST_HOME=")

	// Start old server on an ephemeral loopback port.
	oldCmd := exec.Command(binOld, "serve", "--addr", "127.0.0.1:0", "--data", dbPath)
	oldCmd.Env = append(append([]string(nil), isolatedEnv...), "CLOWDER_MOCK_DELAY_MS=1100")
	var oldLog bytes.Buffer
	oldCmd.Stdout = &oldLog
	oldCmd.Stderr = &oldLog
	if err := oldCmd.Start(); err != nil {
		t.Fatalf("start old server: %v", err)
	}
	oldExited := make(chan error, 1)
	go func() { oldExited <- oldCmd.Wait() }()

	// Wait for server.json and healthy endpoint.
	var st *localserver.State
	deadline := time.Now().Add(10 * time.Second)
	for time.Now().Before(deadline) {
		if s, err := localserver.ReadState(dbPath); err == nil && s.PID == oldCmd.Process.Pid && s.Addr != "" {
			if h, ok := localserver.QueryHealth(s.Addr); ok && h.Version == "v2.0.0-old" {
				st = s
				break
			}
		}
		time.Sleep(80 * time.Millisecond)
	}
	if st == nil {
		_ = oldCmd.Process.Kill()
		t.Fatalf("old server did not become healthy; log:\n%s", oldLog.String())
	}
	baseURL := localserver.NormalizeLoopbackURL(st.Addr)

	// Ensure we clean up whichever new server takes over.
	t.Cleanup(func() {
		if cur, err := localserver.ReadState(dbPath); err == nil && cur.PID > 0 && cur.PID != oldCmd.Process.Pid {
			_ = stopServerProcess(cur.PID, true)
		}
		_ = oldCmd.Process.Kill()
	})

	// Create a mock agent and a topic, then post a message so a turn is actively running.
	postJSON := func(path string, body any) map[string]any {
		t.Helper()
		b, _ := json.Marshal(body)
		resp, err := http.Post(baseURL+path, "application/json", bytes.NewReader(b))
		if err != nil {
			t.Fatalf("POST %s: %v", path, err)
		}
		defer resp.Body.Close()
		var out map[string]any
		_ = json.NewDecoder(resp.Body).Decode(&out)
		if resp.StatusCode < 200 || resp.StatusCode >= 300 {
			t.Fatalf("POST %s HTTP %d: %v", path, resp.StatusCode, out)
		}
		return out
	}

	agResp := postJSON("/api/v1/agents", map[string]any{
		"name":        "slowcat",
		"displayName": "SlowCat",
		"adapter":     "mock",
		"available":   true,
	})
	agentID, _ := agResp["id"].(string)
	if agentID == "" {
		t.Fatalf("missing mock agent id: %v", agResp)
	}

	tpResp := postJSON("/api/v1/topics", map[string]any{
		"title":             "Self-Edit Hot Reload Test",
		"preferredAgentIds": []string{agentID},
	})
	topicID, _ := tpResp["id"].(string)
	if topicID == "" {
		t.Fatalf("missing topic id: %v", tpResp)
	}

	// Trigger a slow mock turn (1800ms via CLOWDER_MOCK_DELAY_MS) so it is genuinely
	// in-flight when `clowder reload` runs.
	postJSON("/api/v1/topics/"+topicID+"/messages", map[string]any{
		"content": "@slowcat please run self-reload test",
	})
	time.Sleep(150 * time.Millisecond)

	// Trigger `clowder reload` using the NEW binary!
	reloadCmd := exec.Command(binNew, "reload", "--data", dbPath, "--no-desktop", "--timeout", "20s")
	reloadCmd.Env = isolatedEnv
	reloadOut, err := reloadCmd.CombinedOutput()
	if err != nil {
		t.Fatalf("clowder reload failed: %v\noutput:\n%s\nold log:\n%s", err, string(reloadOut), oldLog.String())
	}
	if !strings.Contains(string(reloadOut), "热重启完成") || !strings.Contains(string(reloadOut), "v2.0.0-new") {
		t.Fatalf("unexpected reload output:\n%s", string(reloadOut))
	}
	if !strings.Contains(string(reloadOut), "后台静默排空 1 个活跃话题") {
		t.Fatalf("expected draining 1 active topic in reload output, got:\n%s", string(reloadOut))
	}

	// Immediately verify the SAME port is now served by v2.0.0-new with ZERO downtime!
	h, ok := localserver.QueryHealth(st.Addr)
	if !ok || h.Version != "v2.0.0-new" {
		t.Fatalf("expected v2.0.0-new on %s immediately after reload, got ok=%v health=%+v", st.Addr, ok, h)
	}

	// Verify server.json now points to the new PID.
	newSt, err := localserver.ReadState(dbPath)
	if err != nil || newSt.PID == oldCmd.Process.Pid || newSt.Version != "v2.0.0-new" {
		t.Fatalf("unexpected server.json after handover: %+v err=%v", newSt, err)
	}

	// Wait for old process to finish draining and exit cleanly with code 0.
	select {
	case exitErr := <-oldExited:
		if exitErr != nil {
			t.Fatalf("old process exited with error: %v\nlog:\n%s", exitErr, oldLog.String())
		}
	case <-time.After(15 * time.Second):
		t.Fatalf("timed out waiting for old process to drain and exit\nlog:\n%s", oldLog.String())
	}
	if !strings.Contains(oldLog.String(), "all in-flight turns drained cleanly") ||
		!strings.Contains(oldLog.String(), "hot handover drain finished; exiting cleanly") {
		t.Fatalf("expected old process to wait for Drained() instead of exiting early via Err(), log:\n%s", oldLog.String())
	}

	// Verify the agent's reply completed cleanly (NOT interrupted / NOT error).
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	req, _ := http.NewRequestWithContext(ctx, http.MethodGet, baseURL+"/api/v1/topics/"+topicID+"/messages", nil)
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("list messages from new server: %v", err)
	}
	defer resp.Body.Close()
	var msgList struct {
		Messages []struct {
			SenderType string `json:"senderType"`
			Status     string `json:"status"`
			Content    string `json:"content"`
		} `json:"messages"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&msgList); err != nil {
		t.Fatalf("decode messages: %v", err)
	}
	foundComplete := false
	for _, m := range msgList.Messages {
		if m.SenderType == "agent" {
			if m.Status == "interrupted" || m.Status == "error" {
				t.Fatalf("agent message was interrupted/errored during hot reload: %+v", m)
			}
			if m.Status == "complete" {
				foundComplete = true
			}
		}
	}
	if !foundComplete {
		t.Fatalf("expected completed agent reply after hot reload drain, got %+v", msgList.Messages)
	}
}

// TestHotReloadChainedPreservesRunningSession verifies back-to-back hot reloads (v1 -> v2 -> v3)
// while an agent turn in v1 is still draining: v2 exits cleanly with 0 local turns, v3 spares
// v1's active slot during startup recovery, and v1 finishes cleanly without interrupting the topic.
func buildBinsParallel(t *testing.T, specs [][2]string) {
	t.Helper()
	errs := make(chan error, len(specs))
	for _, spec := range specs {
		go func(outPath, ver string) {
			cmd := exec.Command("go", "build", "-trimpath", "-ldflags", "-X main.version="+ver, "-o", outPath, ".")
			if out, err := cmd.CombinedOutput(); err != nil {
				errs <- &exec.Error{Name: ver + ": " + string(out), Err: err}
				return
			}
			errs <- nil
		}(spec[0], spec[1])
	}
	for range specs {
		if err := <-errs; err != nil {
			t.Fatalf("build binary failed: %v", err)
		}
	}
}

func TestHotReloadChainedPreservesRunningSession(t *testing.T) {
	t.Parallel()
	tmpDir := t.TempDir()
	binV1 := filepath.Join(tmpDir, "clowder-v1")
	binV2 := filepath.Join(tmpDir, "clowder-v2")
	binV3 := filepath.Join(tmpDir, "clowder-v3")

	buildBinsParallel(t, [][2]string{
		{binV1, "v1.0.0"},
		{binV2, "v2.0.0"},
		{binV3, "v3.0.0"},
	})

	dbPath := filepath.Join(tmpDir, "clowder.db")
	fakeHome := filepath.Join(tmpDir, "home")
	_ = os.MkdirAll(fakeHome, 0o755)
	isolatedEnv := append(os.Environ(), "HOME="+fakeHome, "CLOWDER_HOST_HOME=")

	v1Cmd := exec.Command(binV1, "serve", "--addr", "127.0.0.1:0", "--data", dbPath)
	v1Cmd.Env = append(append([]string(nil), isolatedEnv...), "CLOWDER_MOCK_DELAY_MS=2200")
	var v1Log bytes.Buffer
	v1Cmd.Stdout = &v1Log
	v1Cmd.Stderr = &v1Log
	if err := v1Cmd.Start(); err != nil {
		t.Fatalf("start v1 server: %v", err)
	}
	v1Exited := make(chan error, 1)
	go func() { v1Exited <- v1Cmd.Wait() }()

	var st *localserver.State
	deadline := time.Now().Add(10 * time.Second)
	for time.Now().Before(deadline) {
		if s, err := localserver.ReadState(dbPath); err == nil && s.PID == v1Cmd.Process.Pid && s.Addr != "" {
			if h, ok := localserver.QueryHealth(s.Addr); ok && h.Version == "v1.0.0" {
				st = s
				break
			}
		}
		time.Sleep(80 * time.Millisecond)
	}
	if st == nil {
		_ = v1Cmd.Process.Kill()
		t.Fatalf("v1 server did not become healthy; log:\n%s", v1Log.String())
	}
	baseURL := localserver.NormalizeLoopbackURL(st.Addr)

	t.Cleanup(func() {
		if cur, err := localserver.ReadState(dbPath); err == nil && cur.PID > 0 && cur.PID != v1Cmd.Process.Pid {
			_ = stopServerProcess(cur.PID, true)
		}
		_ = v1Cmd.Process.Kill()
	})

	postJSON := func(path string, body any) map[string]any {
		t.Helper()
		b, _ := json.Marshal(body)
		resp, err := http.Post(baseURL+path, "application/json", bytes.NewReader(b))
		if err != nil {
			t.Fatalf("POST %s: %v", path, err)
		}
		defer resp.Body.Close()
		var out map[string]any
		_ = json.NewDecoder(resp.Body).Decode(&out)
		if resp.StatusCode < 200 || resp.StatusCode >= 300 {
			t.Fatalf("POST %s HTTP %d: %v", path, resp.StatusCode, out)
		}
		return out
	}

	agResp := postJSON("/api/v1/agents", map[string]any{
		"name":        "slowcat",
		"displayName": "SlowCat",
		"adapter":     "mock",
		"available":   true,
	})
	agentID, _ := agResp["id"].(string)
	tpResp := postJSON("/api/v1/topics", map[string]any{
		"title":             "Chained Reload Test",
		"preferredAgentIds": []string{agentID},
	})
	topicID, _ := tpResp["id"].(string)

	postJSON("/api/v1/topics/"+topicID+"/messages", map[string]any{
		"content": "@slowcat please run chained reload test",
	})
	time.Sleep(150 * time.Millisecond)

	// Reload 1: v1 -> v2 while v1's turn is actively running.
	cmd1 := exec.Command(binV2, "reload", "--data", dbPath, "--no-desktop", "--timeout", "20s")
	cmd1.Env = isolatedEnv
	out1, err := cmd1.CombinedOutput()
	if err != nil {
		t.Fatalf("reload v1->v2 failed: %v\n%s\nv1 log:\n%s", err, string(out1), v1Log.String())
	}
	if !strings.Contains(string(out1), "后台静默排空 1 个活跃话题") {
		t.Fatalf("expected v1->v2 to report 1 draining topic, got:\n%s", string(out1))
	}

	// Reload 2: v2 -> v3 immediately while v1 is STILL draining and v2 has 0 local turns!
	cmd2 := exec.Command(binV3, "reload", "--data", dbPath, "--no-desktop", "--timeout", "20s")
	cmd2.Env = isolatedEnv
	out2, err := cmd2.CombinedOutput()
	if err != nil {
		t.Fatalf("reload v2->v3 failed: %v\n%s\nv1 log:\n%s", err, string(out2), v1Log.String())
	}
	if !strings.Contains(string(out2), "v3.0.0") || !strings.Contains(string(out2), "后台静默排空 1 个活跃话题") {
		t.Fatalf("expected v2->v3 to carry forward 1 draining topic, got:\n%s", string(out2))
	}

	h, ok := localserver.QueryHealth(st.Addr)
	if !ok || h.Version != "v3.0.0" {
		t.Fatalf("expected v3.0.0 on %s immediately after chained reload, got ok=%v health=%+v", st.Addr, ok, h)
	}

	select {
	case exitErr := <-v1Exited:
		if exitErr != nil {
			t.Fatalf("v1 exited with error: %v\nlog:\n%s", exitErr, v1Log.String())
		}
	case <-time.After(15 * time.Second):
		t.Fatalf("timed out waiting for v1 to drain and exit\nlog:\n%s", v1Log.String())
	}

	// Verify both message and topic state in v3 are clean (not interrupted/error).
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	req, _ := http.NewRequestWithContext(ctx, http.MethodGet, baseURL+"/api/v1/topics/"+topicID+"/messages", nil)
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("list messages from v3: %v", err)
	}
	defer resp.Body.Close()
	var msgList struct {
		Messages []struct {
			SenderType string `json:"senderType"`
			Status     string `json:"status"`
		} `json:"messages"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&msgList); err != nil {
		t.Fatalf("decode messages: %v", err)
	}
	foundComplete := false
	for _, m := range msgList.Messages {
		if m.SenderType == "agent" {
			if m.Status == "interrupted" || m.Status == "error" {
				t.Fatalf("agent message was interrupted/errored during chained hot reload: %+v", m)
			}
			if m.Status == "complete" {
				foundComplete = true
			}
		}
	}
	if !foundComplete {
		t.Fatalf("expected completed agent reply after chained hot reload, got %+v", msgList.Messages)
	}

	tpReq, _ := http.NewRequestWithContext(ctx, http.MethodGet, baseURL+"/api/v1/topics/"+topicID, nil)
	tpGetResp, err := http.DefaultClient.Do(tpReq)
	if err != nil {
		t.Fatalf("get topic from v3: %v", err)
	}
	defer tpGetResp.Body.Close()
	var tpState struct {
		Status     string `json:"status"`
		StatusNote string `json:"statusNote"`
	}
	if err := json.NewDecoder(tpGetResp.Body).Decode(&tpState); err != nil {
		t.Fatalf("decode topic: %v", err)
	}
	if tpState.Status == "error" {
		t.Fatalf("topic status was set to error during chained reload: %+v", tpState)
	}
}
