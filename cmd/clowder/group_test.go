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

func TestGroupFilesAndPullCLI(t *testing.T) {
	materializeCalls := 0
	var pulledPaths []string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/groups/后端联调群/files":
			_, _ = w.Write([]byte(`{"groupId":"rg_backend","groupName":"后端联调群","topicId":"tp_backend","isDirect":false,"files":[
				{"seq":1,"messageId":"m1","sender":"老王","timestamp":"2026-12-29T10:00:00Z","fileId":"rf_lazy01","name":"design.pdf","mimeType":"application/pdf","size":10240,"downloaded":false},
				{"seq":2,"messageId":"m2","sender":"你","timestamp":"2026-12-29T10:05:00Z","fileId":"","name":"shot.png","mimeType":"image/png","size":2048,"downloaded":true,"path":"/tmp/shot.png"}
			]}`))
		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/groups/泽丰/files":
			_, _ = w.Write([]byte(`{"groupId":"rg_direct1","groupName":"泽丰","topicId":"tp_direct1","isDirect":true,"files":[
				{"seq":1,"messageId":"dm1","sender":"泽丰","timestamp":"2026-12-29T11:00:00Z","fileId":"rf_dir01","name":"contract.md","mimeType":"text/markdown","size":512,"downloaded":false}
			]}`))
		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/groups/重名群/files":
			http.Error(w, `{"error":"群 \"重名群\" 匹配到多个会话：rg_dup1 (重名群), rg_dup2 (重名群)（请指定群 ID）"}`, http.StatusNotFound)
		case r.Method == http.MethodPost && strings.HasSuffix(r.URL.Path, "/materialize"):
			materializeCalls++
			pulledPaths = append(pulledPaths, r.URL.Path)
			_, _ = w.Write([]byte(`{"id":"rf_lazy01","name":"design.pdf","mimeType":"application/pdf","size":10240,"path":"/sandbox/.attachments/tp_backend/gf_rf_lazy01_design.pdf"}`))
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()
	t.Setenv("CLOWDER_API_URL", srv.URL)
	t.Setenv("CLOWDER_DATA_PATH", "")

	// 1. group files lists lazy + downloaded files without triggering materialize.
	var out bytes.Buffer
	if err := runGroupCLI([]string{"files", "后端联调群"}, "", &out); err != nil {
		t.Fatalf("group files failed: %v", err)
	}
	txt := out.String()
	for _, want := range []string{"design.pdf", "fileId=rf_lazy01", "clowder group pull rg_backend rf_lazy01", "shot.png", "/tmp/shot.png"} {
		if !strings.Contains(txt, want) {
			t.Fatalf("group files missing %q:\n%s", want, txt)
		}
	}
	if materializeCalls != 0 {
		t.Fatalf("group files auto-materialized (calls=%d)", materializeCalls)
	}

	// 2. group files supports 1v1 room matched by friend remark name + --json.
	out.Reset()
	if err := runGroupCLI([]string{"files", "泽丰", "--json"}, "", &out); err != nil {
		t.Fatalf("group files by friend remark failed: %v", err)
	}
	var listed struct {
		GroupID  string           `json:"groupId"`
		IsDirect bool             `json:"isDirect"`
		Files    []groupFileEntry `json:"files"`
	}
	if err := json.Unmarshal(out.Bytes(), &listed); err != nil || listed.GroupID != "rg_direct1" || !listed.IsDirect || len(listed.Files) != 1 || listed.Files[0].FileID != "rf_dir01" {
		t.Fatalf("unexpected direct group files json: err=%v raw=%s", err, out.String())
	}

	// 3. group pull sends group name / 1v1 friend name directly to server materialize endpoint.
	out.Reset()
	if err := runGroupCLI([]string{"pull", "后端联调群", "rf_lazy01"}, "", &out); err != nil {
		t.Fatalf("group pull failed: %v", err)
	}
	if !strings.Contains(out.String(), "/sandbox/.attachments/tp_backend/gf_rf_lazy01_design.pdf") {
		t.Fatalf("unexpected group pull output: %s", out.String())
	}
	out.Reset()
	if err := runGroupCLI([]string{"pull", "--json", "泽丰", "rf_dir01"}, "", &out); err != nil {
		t.Fatalf("group pull 1v1 failed: %v", err)
	}
	if materializeCalls != 2 || pulledPaths[0] != "/api/v1/groups/后端联调群/files/rf_lazy01/materialize" || pulledPaths[1] != "/api/v1/groups/泽丰/files/rf_dir01/materialize" {
		t.Fatalf("unexpected materialize calls (%d): %v", materializeCalls, pulledPaths)
	}

	// 4. Ambiguous group name surfaces server error with candidate IDs; invalid fileId is rejected upfront.
	if err := runGroupCLI([]string{"files", "重名群"}, "", &bytes.Buffer{}); err == nil || !strings.Contains(err.Error(), "rg_dup1") || !strings.Contains(err.Error(), "rg_dup2") {
		t.Fatalf("expected ambiguity error with both IDs, got: %v", err)
	}
	if err := runGroupCLI([]string{"pull", "后端联调群", "../escape"}, "", &bytes.Buffer{}); err == nil {
		t.Fatal("expected invalid fileId error")
	}
}

func TestGroupOwnerKickAndTransferCLI(t *testing.T) {
	var calls []string
	var sawAgentHeader string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/api/v1/groups" && r.Method == http.MethodGet {
			_, _ = w.Write([]byte(`{
				"myDeviceId":"dev_owner_1111",
				"groups":[{
					"id":"rg_team1","name":"猫咖大群","ownerDeviceId":"dev_owner_1111",
					"members":[
						{"deviceId":"dev_owner_1111","displayName":"主人","online":true,"cats":[{"name":"斑斑"}]},
						{"deviceId":"dev_zombie_aaa1","displayName":"僵尸号","online":false,"cats":[]},
						{"deviceId":"dev_zombie_bbb2","displayName":"僵尸号","online":false,"cats":[]}
					]
				}]
			}`))
			return
		}
		calls = append(calls, r.Method+" "+r.URL.Path)
		sawAgentHeader = r.Header.Get("X-Clowder-Agent-Id")
		_, _ = w.Write([]byte(`{"groups":[]}`))
	}))
	defer srv.Close()

	t.Setenv("CLOWDER_API_URL", srv.URL)
	t.Setenv("CLOWDER_AGENT_ID", "")
	t.Setenv("CLOWDER_TOPIC_ID", "")

	// list shows [群主] and short device IDs.
	var out bytes.Buffer
	if err := runGroupCLI([]string{"list"}, "", &out); err != nil {
		t.Fatalf("group list failed: %v", err)
	}
	if !strings.Contains(out.String(), "[群主]") || !strings.Contains(out.String(), "dev_zomb") {
		t.Fatalf("expected owner tag and short ID in list output:\n%s", out.String())
	}

	// Ambiguous member display name refuses to guess and prints candidate IDs.
	if err := runGroupCLI([]string{"kick", "猫咖大群", "僵尸号"}, "", &bytes.Buffer{}); err == nil || !strings.Contains(err.Error(), "dev_zombie_aaa1") || !strings.Contains(err.Error(), "dev_zombie_bbb2") {
		t.Fatalf("expected ambiguous member error, got: %v", err)
	}

	// Unique device ID prefix resolves accurately for kick and owner transfer.
	out.Reset()
	if err := runGroupCLI([]string{"kick", "猫咖大群", "dev_zombie_aaa1"}, "", &out); err != nil {
		t.Fatalf("group kick failed: %v", err)
	}
	out.Reset()
	if err := runGroupCLI([]string{"owner", "rg_team1", "dev_zombie_bbb2"}, "", &out); err != nil {
		t.Fatalf("group owner failed: %v", err)
	}
	if len(calls) != 2 || calls[0] != "DELETE /api/v1/groups/rg_team1/members/dev_zombie_aaa1" || calls[1] != "POST /api/v1/groups/rg_team1/owner" {
		t.Fatalf("unexpected CLI calls: %+v", calls)
	}

	// Agent env propagates X-Clowder-Agent-Id so server blocks agent kick/transfer.
	t.Setenv("CLOWDER_AGENT_ID", "banban")
	_ = runGroupCLI([]string{"kick", "rg_team1", "dev_zombie_aaa1"}, "", &bytes.Buffer{})
	if sawAgentHeader != "banban" {
		t.Fatalf("expected X-Clowder-Agent-Id=banban forwarded, got %q", sawAgentHeader)
	}
}
