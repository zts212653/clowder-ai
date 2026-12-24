package main

import (
	"bytes"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestFriendSendCLIPendingApproval202Succeeds(t *testing.T) {
	t.Parallel()
	const raw = `{"status":"pending_approval","approvalId":"apr_test","delivered":false}`
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost || r.URL.Path != "/api/v1/friends/send" {
			t.Errorf("unexpected request %s %s", r.Method, r.URL.Path)
		}
		w.Header().Set("Content-Type", "application/json; charset=utf-8")
		w.WriteHeader(http.StatusAccepted)
		_, _ = io.WriteString(w, raw)
	}))
	defer srv.Close()

	var out bytes.Buffer
	if err := runFriendSendCLI([]string{"--api", srv.URL, "泽丰", "hello"}, "", strings.NewReader(""), &out); err != nil {
		t.Fatalf("202 pending approval must exit cleanly, got error: %v", err)
	}
	if got := strings.TrimSpace(out.String()); got == "" {
		t.Fatal("missing pending approval notice")
	}

	out.Reset()
	if err := runFriendSendCLI([]string{"--api", srv.URL, "--json", "泽丰", "hello"}, "", strings.NewReader(""), &out); err != nil {
		t.Fatalf("202 --json must exit cleanly, got error: %v", err)
	}
	if got := strings.TrimSpace(out.String()); got != raw {
		t.Fatalf("202 --json must pass raw response through, got %q", got)
	}
}

func TestFriendSendCLIBoundThreadEnvPropagationAndOverrides(t *testing.T) {
	var lastBody map[string]any
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		raw, _ := io.ReadAll(r.Body)
		lastBody = nil
		if err := json.Unmarshal(raw, &lastBody); err != nil {
			t.Errorf("unmarshal body: %v", err)
		}
		w.Header().Set("Content-Type", "application/json; charset=utf-8")
		w.WriteHeader(http.StatusOK)
		_, _ = io.WriteString(w, `{"delivered":true,"friendName":"泽丰","targetCat":"斑斑","via":"relay","latencyMs":12,"threadId":"ft_AAA"}`)
	}))
	defer srv.Close()

	t.Setenv("CLOWDER_TOPIC_ID", "topic-friend-1")
	t.Setenv("CLOWDER_AGENT_ID", "banban")
	t.Setenv("CLOWDER_FRIEND_THREAD_ID", "ft_AAA")
	t.Setenv("CLOWDER_FRIEND_DEVICE_ID", "dev_peer_A")

	var out bytes.Buffer
	// 1) Omitted --thread carries boundThreadId + boundFriendDeviceId while leaving threadId empty.
	if err := runFriendSendCLI([]string{"--api", srv.URL, "泽丰", "reply without flag"}, "", strings.NewReader(""), &out); err != nil {
		t.Fatalf("default send: %v", err)
	}
	if lastBody["threadId"] != "" || lastBody["boundThreadId"] != "ft_AAA" || lastBody["boundFriendDeviceId"] != "dev_peer_A" {
		t.Fatalf("unexpected bound payload: %+v", lastBody)
	}

	// 2) Explicit --thread takes precedence and suppresses implicit bound fields.
	if err := runFriendSendCLI([]string{"--api", srv.URL, "泽丰", "--thread", "ft_EXPLICIT", "reply with flag"}, "", strings.NewReader(""), &out); err != nil {
		t.Fatalf("explicit thread send: %v", err)
	}
	if lastBody["threadId"] != "ft_EXPLICIT" {
		t.Fatalf("expected explicit threadId, got %+v", lastBody)
	}
	if _, hasBound := lastBody["boundThreadId"]; hasBound {
		t.Fatalf("explicit --thread must not send boundThreadId: %+v", lastBody)
	}

	// 3) Switching --topic away from CLOWDER_TOPIC_ID must not leak bound friend thread.
	if err := runFriendSendCLI([]string{"--api", srv.URL, "泽丰", "--topic", "work-topic-other", "fresh send"}, "", strings.NewReader(""), &out); err != nil {
		t.Fatalf("topic override send: %v", err)
	}
	if _, hasBound := lastBody["boundThreadId"]; hasBound {
		t.Fatalf("overriding --topic must suppress boundThreadId: %+v", lastBody)
	}

	// 4) Switching --agent away from CLOWDER_AGENT_ID must not leak bound friend thread.
	if err := runFriendSendCLI([]string{"--api", srv.URL, "泽丰", "--agent", "other-cat", "fresh send"}, "", strings.NewReader(""), &out); err != nil {
		t.Fatalf("agent override send: %v", err)
	}
	if _, hasBound := lastBody["boundThreadId"]; hasBound {
		t.Fatalf("overriding --agent must suppress boundThreadId: %+v", lastBody)
	}
}

func TestFriendSendCLIFileFlagsAndFileOnlyMode(t *testing.T) {
	t.Parallel()
	dir := t.TempDir()
	f1 := filepath.Join(dir, "a.txt")
	f2 := filepath.Join(dir, "b.png")
	_ = os.WriteFile(f1, []byte("hello"), 0o600)
	_ = os.WriteFile(f2, []byte("img"), 0o600)

	var lastBody map[string]any
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		raw, _ := io.ReadAll(r.Body)
		lastBody = nil
		if err := json.Unmarshal(raw, &lastBody); err != nil {
			t.Errorf("unmarshal body: %v", err)
		}
		w.Header().Set("Content-Type", "application/json; charset=utf-8")
		w.WriteHeader(http.StatusOK)
		_, _ = io.WriteString(w, `{"delivered":true,"friendName":"泽丰","targetCat":"斑斑","via":"lan","latencyMs":4,"threadId":"ft_F1","files":[{"fileId":"lf_1","transport":"lan","name":"a.txt"}]}`)
	}))
	defer srv.Close()

	var out bytes.Buffer
	// 1) Repeatable --file and --file= interleaved with text.
	if err := runFriendSendCLI([]string{"--api", srv.URL, "泽丰", "--file", f1, "--file=" + f2, "请查收"}, "", strings.NewReader(""), &out); err != nil {
		t.Fatalf("send with files failed: %v", err)
	}
	gotFiles, _ := lastBody["filePaths"].([]any)
	if len(gotFiles) != 2 || gotFiles[0] != f1 || gotFiles[1] != f2 || lastBody["text"] != "请查收" {
		t.Fatalf("unexpected file payload: %+v", lastBody)
	}
	if !strings.Contains(out.String(), "附件=1") {
		t.Fatalf("expected attachment count in CLI output, got %q", out.String())
	}

	// 2) File-only send (no text argument) succeeds.
	out.Reset()
	if err := runFriendSendCLI([]string{"--api", srv.URL, "泽丰", "--file", f1}, "", strings.NewReader(""), &out); err != nil {
		t.Fatalf("file-only send failed: %v", err)
	}
	gotFiles, _ = lastBody["filePaths"].([]any)
	if len(gotFiles) != 1 || gotFiles[0] != f1 || lastBody["text"] != "" {
		t.Fatalf("unexpected file-only payload: %+v", lastBody)
	}

	// 3) Neither text nor files fails cleanly.
	if err := runFriendSendCLI([]string{"--api", srv.URL, "泽丰"}, "", strings.NewReader(""), &out); err == nil {
		t.Fatal("expected error when both text and --file are omitted")
	}

	for _, flag := range []string{"--file", "--file="} {
		if err := runFriendSendCLI([]string{"--api", srv.URL, "泽丰", "hi", flag}, "", strings.NewReader(""), &out); err == nil {
			t.Fatalf("%s without a path must fail before sending text", flag)
		}
	}
}
