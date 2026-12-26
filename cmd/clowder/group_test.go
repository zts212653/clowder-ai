package main

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestGroupSendFlagOrderAndWorkRefs(t *testing.T) {
	var capturedPath string
	var captured struct {
		Text      string   `json:"text"`
		FilePaths []string `json:"filePaths"`
		WorkRefs  []string `json:"workRefs"`
	}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		capturedPath = r.URL.Path
		if err := json.NewDecoder(r.Body).Decode(&captured); err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"ok":true,"seq":7,"files":2}`))
	}))
	defer srv.Close()

	t.Setenv("CLOWDER_API_URL", srv.URL)
	t.Setenv("CLOWDER_AGENT_ID", "")
	t.Setenv("CLOWDER_TOPIC_ID", "")

	tmpFile := filepath.Join(t.TempDir(), "slides.html")
	if err := os.WriteFile(tmpFile, []byte("<h1>hi</h1>"), 0o600); err != nil {
		t.Fatal(err)
	}

	// 1) --file AFTER group name (matches --help usage and fixes Go flag order bug).
	var out bytes.Buffer
	if err := runGroupCLI([]string{"send", "讨论群", "--file", tmpFile, "--work", "q4-deck:v2", "请看PPT"}, "", &out); err != nil {
		t.Fatalf("group send with flags after group name failed: %v", err)
	}
	if !strings.HasSuffix(capturedPath, "/messages") {
		t.Fatalf("unexpected path: %s", capturedPath)
	}
	if captured.Text != "请看PPT" {
		t.Fatalf("expected text %q, got %q", "请看PPT", captured.Text)
	}
	if len(captured.FilePaths) != 1 || captured.FilePaths[0] != tmpFile {
		t.Fatalf("expected filePaths=[%s], got %+v", tmpFile, captured.FilePaths)
	}
	if len(captured.WorkRefs) != 1 || captured.WorkRefs[0] != "q4-deck:v2" {
		t.Fatalf("expected workRefs=[q4-deck:v2], got %+v", captured.WorkRefs)
	}

	// 2) --file BEFORE group name continues to work seamlessly, including file-only without text.
	captured = struct {
		Text      string   `json:"text"`
		FilePaths []string `json:"filePaths"`
		WorkRefs  []string `json:"workRefs"`
	}{}
	out.Reset()
	if err := runGroupCLI([]string{"send", "--file", tmpFile, "讨论群"}, "", &out); err != nil {
		t.Fatalf("group send with flag before group name failed: %v", err)
	}
	if captured.Text != "" || len(captured.FilePaths) != 1 || captured.FilePaths[0] != tmpFile {
		t.Fatalf("unexpected payload: %+v", captured)
	}

	// 3) group send --help prints accurate usage.
	out.Reset()
	if err := runGroupCLI([]string{"send", "--help"}, "", &out); err != nil {
		t.Fatalf("group send --help failed: %v", err)
	}
	if !strings.Contains(out.String(), "--file") || !strings.Contains(out.String(), "--work") {
		t.Fatalf("expected help output to document --file and --work, got:\n%s", out.String())
	}

	// 4) 202 pending_approval prints clear confirmation guidance instead of seq=0.
	pendingSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusAccepted)
		_, _ = w.Write([]byte(`{"status":"pending_approval","approvalId":"apr_grp_1","delivered":false}`))
	}))
	defer pendingSrv.Close()
	t.Setenv("CLOWDER_API_URL", pendingSrv.URL)
	out.Reset()
	if err := runGroupCLI([]string{"send", "讨论群", "待审消息"}, "", &out); err != nil {
		t.Fatalf("group send pending_approval failed: %v", err)
	}
	if !strings.Contains(out.String(), "已提交给主人确认") || !strings.Contains(out.String(), "apr_grp_1") {
		t.Fatalf("expected approval notice on 202, got %q", out.String())
	}
}

func TestGroupCreateInviteFlagAfterName(t *testing.T) {
	var captured struct {
		Name            string   `json:"name"`
		FriendDeviceIDs []string `json:"friendDeviceIds"`
	}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_ = json.NewDecoder(r.Body).Decode(&captured)
		_, _ = w.Write([]byte(`{"id":"grp_1","name":"产品讨论群"}`))
	}))
	defer srv.Close()

	t.Setenv("CLOWDER_API_URL", srv.URL)
	var out bytes.Buffer
	if err := runGroupCLI([]string{"create", "产品讨论群", "--invite", "Alice,Bob"}, "", &out); err != nil {
		t.Fatalf("group create with --invite after name failed: %v", err)
	}
	if captured.Name != "产品讨论群" || len(captured.FriendDeviceIDs) != 2 || captured.FriendDeviceIDs[0] != "Alice" {
		t.Fatalf("unexpected create payload: %+v", captured)
	}
}

func TestWorkShareCLIAndFriendSendWorkFlag(t *testing.T) {
	var lastPath string
	var lastPayload map[string]any
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		lastPath = r.URL.Path
		lastPayload = nil
		_ = json.NewDecoder(r.Body).Decode(&lastPayload)
		if r.URL.Path == "/api/v1/friends/send" {
			w.WriteHeader(http.StatusAccepted)
			_, _ = w.Write([]byte(`{"status":"pending_approval","approvalId":"apr_1"}`))
			return
		}
		_, _ = w.Write([]byte(`{"ok":true,"status":"sent","targetKind":"friend","targetName":"泽丰","version":2,"files":1}`))
	}))
	defer srv.Close()

	t.Setenv("CLOWDER_API_URL", srv.URL)
	t.Setenv("CLOWDER_AGENT_ID", "")
	t.Setenv("CLOWDER_TOPIC_ID", "")

	var out bytes.Buffer
	if err := runWorkCLI([]string{"share", "q4-deck", "--friend", "泽丰", "--version", "2", "--note", "最新版"}, "", &out); err != nil {
		t.Fatalf("work share CLI failed: %v", err)
	}
	if lastPath != "/api/v1/works/q4-deck/share" {
		t.Fatalf("unexpected work share path: %s", lastPath)
	}
	if lastPayload["targetKind"] != "friend" || lastPayload["targetId"] != "泽丰" || lastPayload["text"] != "最新版" {
		t.Fatalf("unexpected work share payload: %+v", lastPayload)
	}
	if _, hasDirectHuman := lastPayload["directHuman"]; hasDirectHuman {
		t.Fatalf("work share CLI must not infer directHuman when agentId is empty: %+v", lastPayload)
	}

	out.Reset()
	if err := runFriendSendCLI([]string{"泽丰", "--work", "q4-deck:v2", "请确认"}, "", nil, &out); err != nil {
		t.Fatalf("friend send --work failed: %v", err)
	}
	if lastPath != "/api/v1/friends/send" {
		t.Fatalf("unexpected friend send path: %s", lastPath)
	}
	refs, ok := lastPayload["workRefs"].([]any)
	if !ok || len(refs) != 1 || refs[0] != "q4-deck:v2" {
		t.Fatalf("expected workRefs=[q4-deck:v2], got %+v", lastPayload["workRefs"])
	}
	if !strings.Contains(out.String(), "已提交给主人确认") {
		t.Fatalf("expected approval notice on 202, got %q", out.String())
	}
}
