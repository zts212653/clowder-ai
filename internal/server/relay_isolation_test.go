package server

import (
	"context"
	"crypto/ecdh"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/coder/websocket"

	"github.com/meow-club/clowder-ai-air/internal/library"
	"github.com/meow-club/clowder-ai-air/internal/relay"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

type relayIsoFixture struct {
	srv          *Server
	tp           store.Topic
	repoDir      string
	otherProjDir string
	outsideDir   string
	outsideFile  string
	visualFile   string
	attachFile   string
	workID       string
}

func setupRelayIsolationServer(t *testing.T) relayIsoFixture {
	t.Helper()
	srv, st, eng, dbPath := newTestServer(t)
	tmp := filepath.Dir(dbPath)
	repoDir := filepath.Join(tmp, "repo")
	otherProjDir := filepath.Join(tmp, "other-proj")
	outsideDir := filepath.Join(tmp, "outside")
	for _, d := range []string{filepath.Join(repoDir, "docs"), filepath.Join(repoDir, "sub"), otherProjDir, outsideDir} {
		if err := os.MkdirAll(d, 0o755); err != nil {
			t.Fatal(err)
		}
	}
	for p, content := range map[string]string{
		filepath.Join(repoDir, "README.md"):        "# Workspace Readme\n",
		filepath.Join(repoDir, "docs", "note.txt"): "doc inside workspace\n",
		filepath.Join(otherProjDir, "other.txt"):   "other project secret\n",
	} {
		if err := os.WriteFile(p, []byte(content), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	outsideFile := filepath.Join(outsideDir, "secret.txt")
	if err := os.WriteFile(outsideFile, []byte("HOST_SECRET_TOKEN=topsecret\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	// Best effort symlinks on platforms with symlink privileges.
	_ = os.Symlink(outsideFile, filepath.Join(repoDir, "escape.txt"))
	_ = os.Symlink(outsideFile, filepath.Join(repoDir, "sub", "deep_escape.txt"))

	eng.SetCLIEnv("http://127.0.0.1:3030", "/usr/local/bin/clowder", dbPath)
	srv.SetFeedbackDataPath(dbPath)
	srv.SetLibraryManager(library.NewManager(filepath.Join(tmp, "library")))

	ctx := context.Background()
	proj, err := st.EnsureProject(ctx, "repo", repoDir)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := st.EnsureProject(ctx, "other", otherProjDir); err != nil {
		t.Fatal(err)
	}
	tp, err := st.CreateTopic(ctx, store.Topic{Title: "Relay Isolation Test"}, []string{proj.ID})
	if err != nil {
		t.Fatal(err)
	}

	vdir, err := eng.TopicVisualDir(tp.ID)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(vdir, 0o755); err != nil {
		t.Fatal(err)
	}
	visualFile := filepath.Join(vdir, "chart.html")
	if err := os.WriteFile(visualFile, []byte("<h1>visual</h1>"), 0o644); err != nil {
		t.Fatal(err)
	}

	adir, err := eng.TopicAttachmentsDir(tp.ID)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(adir, 0o755); err != nil {
		t.Fatal(err)
	}
	attachFile := filepath.Join(adir, "att1__report.txt")
	if err := os.WriteFile(attachFile, []byte("attachment body"), 0o644); err != nil {
		t.Fatal(err)
	}

	worksRoot, err := eng.WorksRootDir()
	if err != nil {
		t.Fatal(err)
	}
	pub, _, err := srv.publishWork(ctx, workPublishInput{
		Root: worksRoot, File: strings.NewReader("<h1>demo work</h1>"),
		FileName: "demo.html", TopicID: tp.ID, Title: "Demo Work",
		SourcePath: filepath.Join(repoDir, "README.md"), Silent: true,
	})
	if err != nil {
		t.Fatal(err)
	}
	return relayIsoFixture{
		srv: srv, tp: tp, repoDir: repoDir, otherProjDir: otherProjDir,
		outsideDir: outsideDir, outsideFile: outsideFile,
		visualFile: visualFile, attachFile: attachFile, workID: pub.Work.ID,
	}
}

func dialPairedTestTunnel(t *testing.T, handler http.Handler) func(method, target, body string) (int, []byte) {
	t.Helper()
	hub := relay.NewHub("test-relay-token", nil, "test")
	hubSrv := httptest.NewServer(hub.Handler())
	t.Cleanup(hubSrv.Close)

	mgr, err := relay.NewManager(filepath.Join(t.TempDir(), "relay.json"), handler, "test")
	if err != nil {
		t.Fatalf("new relay manager: %v", err)
	}
	t.Cleanup(mgr.Close)

	enabled, hubURL, tok, devName := true, hubSrv.URL, "test-relay-token", "Test Host"
	if _, err := mgr.UpdateConfig(&enabled, &hubURL, &tok, &devName); err != nil {
		t.Fatalf("update relay config: %v", err)
	}
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		if mgr.Status().Connected && hub.OnlineDeviceCount() == 1 {
			break
		}
		time.Sleep(20 * time.Millisecond)
	}
	if !mgr.Status().Connected {
		t.Fatal("relay daemon failed to connect")
	}

	pair, err := mgr.CreatePairing()
	if err != nil {
		t.Fatalf("create pairing: %v", err)
	}
	rawPair, err := relay.DecodeB64U(strings.SplitN(pair.URL, "#pair=", 2)[1])
	if err != nil {
		t.Fatalf("decode pair: %v", err)
	}
	var payload relay.PairingPayload
	if err := json.Unmarshal(rawPair, &payload); err != nil {
		t.Fatalf("unmarshal pair: %v", err)
	}
	daemonSignPub, _ := relay.DecodeB64U(payload.SignPub)
	pairSecret, _ := relay.DecodeB64U(payload.PairSecret)

	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	t.Cleanup(cancel)
	wsURL := strings.Replace(hubSrv.URL, "http://", "ws://", 1) + "/relay/client?token=" + payload.Token
	conn, _, err := websocket.Dial(ctx, wsURL, nil)
	if err != nil {
		t.Fatalf("dial client ws: %v", err)
	}
	t.Cleanup(func() { _ = conn.Close(websocket.StatusNormalClosure, "") })

	phoneID, err := relay.GenerateIdentityKey()
	if err != nil {
		t.Fatalf("gen phone key: %v", err)
	}
	eph, err := ecdh.P256().GenerateKey(rand.Reader)
	if err != nil {
		t.Fatalf("gen eph key: %v", err)
	}
	nonce, _ := relay.RandomBytes(16)
	ephB64, nonceB64, clientID := relay.B64U(eph.PublicKey().Bytes()), relay.B64U(nonce), phoneID.DeviceID()
	t1 := relay.BuildHandshakeInitTranscript(payload.DeviceID, clientID, ephB64, nonceB64)
	sig, err := phoneID.Sign(t1)
	if err != nil {
		t.Fatalf("sign t1: %v", err)
	}
	rawInit, _ := json.Marshal(relay.HandshakeInit{
		ClientID: clientID, ClientSignPub: relay.B64U(phoneID.PublicBytes()),
		ClientEphPub: ephB64, ClientNonce: nonceB64, ClientName: "Test Phone",
		PairProof: relay.B64U(relay.ComputePairProof(pairSecret, t1)), Sig: relay.B64U(sig),
	})
	rawEnv, _ := json.Marshal(relay.Envelope{Op: "hs_init", DeviceID: payload.DeviceID, SessionID: "sess-iso", Payload: rawInit})
	if err := conn.Write(ctx, websocket.MessageText, rawEnv); err != nil {
		t.Fatalf("write hs_init: %v", err)
	}
	_, msgBytes, err := conn.Read(ctx)
	if err != nil {
		t.Fatalf("read hs_resp: %v", err)
	}
	var env relay.Envelope
	if err := json.Unmarshal(msgBytes, &env); err != nil || env.Op != "hs_resp" {
		t.Fatalf("unexpected handshake response: %s", string(msgBytes))
	}
	var hsResp relay.HandshakeResp
	_ = json.Unmarshal(env.Payload, &hsResp)
	t2 := relay.BuildHandshakeRespTranscript(payload.DeviceID, clientID, ephB64, nonceB64, hsResp.DaemonEphPub, hsResp.DaemonNonce)
	respSig, _ := relay.DecodeB64U(hsResp.Sig)
	if !relay.VerifyRawSignature(daemonSignPub, t2, respSig) {
		t.Fatal("daemon signature mismatch")
	}
	daemonEphRaw, _ := relay.DecodeB64U(hsResp.DaemonEphPub)
	cipher, err := relay.DeriveSessionCipher("sess-iso", eph, daemonEphRaw, t2, false)
	if err != nil {
		t.Fatalf("derive cipher: %v", err)
	}

	reqSeq := 0
	return func(method, target, body string) (int, []byte) {
		t.Helper()
		reqSeq++
		tf := relay.TunnelFrame{Type: "http_req", ID: fmt.Sprintf("req-%d", reqSeq), Method: method, Path: target}
		if body != "" {
			tf.Headers = map[string]string{"Content-Type": "application/json"}
			tf.BodyB64 = base64.StdEncoding.EncodeToString([]byte(body))
		}
		pt, _ := json.Marshal(tf)
		seq, ct := cipher.Seal(pt)
		wire, _ := json.Marshal(relay.Envelope{
			Op: "frame", DeviceID: payload.DeviceID, SessionID: "sess-iso", Seq: seq,
			Ct: base64.StdEncoding.EncodeToString(ct),
		})
		if err := conn.Write(ctx, websocket.MessageText, wire); err != nil {
			t.Fatalf("write req %s %s: %v", method, target, err)
		}
		_, respBytes, err := conn.Read(ctx)
		if err != nil {
			t.Fatalf("read resp %s %s: %v", method, target, err)
		}
		var respEnv relay.Envelope
		if err := json.Unmarshal(respBytes, &respEnv); err != nil {
			t.Fatalf("unmarshal resp env: %v", err)
		}
		ctBytes, _ := base64.StdEncoding.DecodeString(respEnv.Ct)
		dec, err := cipher.Open(respEnv.Seq, ctBytes)
		if err != nil {
			t.Fatalf("decrypt resp %s %s: %v", method, target, err)
		}
		var out relay.TunnelFrame
		if err := json.Unmarshal(dec, &out); err != nil {
			t.Fatalf("unmarshal tunnel frame: %v", err)
		}
		decoded, _ := base64.StdEncoding.DecodeString(out.BodyB64)
		return out.Status, decoded
	}
}

func TestRemoteTunnelIsolationEndToEnd(t *testing.T) {
	t.Parallel()
	f := setupRelayIsolationServer(t)

	var openCalled, revealCalled int
	f.srv.osHooks.openFile = func(string) error { openCalled++; return nil }
	f.srv.osHooks.revealFile = func(string) error { revealCalled++; return nil }

	send := dialPairedTestTunnel(t, f.srv.Handler())

	// 1. Legitimate mobile endpoints succeed over real E2EE tunnel.
	for _, path := range []string{
		"/api/v1/topics",
		"/api/v1/inbox",
		"/api/v1/works",
		"/api/v1/schedules",
		"/api/v1/usage/summary",
		fmt.Sprintf("/api/v1/works/%s/versions/1/raw", f.workID),
		fmt.Sprintf("/api/v1/topics/%s/file?path=README.md", f.tp.ID),
		fmt.Sprintf("/api/v1/topics/%s/file?path=docs/note.txt", f.tp.ID),
		fmt.Sprintf("/api/v1/topics/%s/file?path=%s", f.tp.ID, url.QueryEscape(filepath.Join(f.repoDir, "README.md"))),
		fmt.Sprintf("/api/v1/topics/%s/file?path=%s", f.tp.ID, url.QueryEscape(f.visualFile)),
		fmt.Sprintf("/api/v1/topics/%s/file?path=%s", f.tp.ID, url.QueryEscape(f.attachFile)),
	} {
		if status, body := send(http.MethodGet, path, ""); status != http.StatusOK {
			t.Fatalf("expected 200 for allowed mobile request GET %s, got %d: %s", path, status, body)
		}
	}

	// 2. Arbitrary host files, traversal, cross-project absolute paths, and UNC paths are rejected with 403.
	blockedFilePaths := []string{
		f.outsideFile, "file://" + f.outsideFile, `C:\Windows\win.ini`,
		"../outside/secret.txt", "docs/../../outside/secret.txt", filepath.Join(f.otherProjDir, "other.txt"),
		`\\attacker\share\x`, "//attacker/share/x", `\\?\UNC\attacker\share\x`,
		"file://attacker/share/x", "%5c%5cattacker%5cshare%5cx",
	}
	if _, err := os.Lstat(filepath.Join(f.repoDir, "escape.txt")); err == nil {
		blockedFilePaths = append(blockedFilePaths, "escape.txt", "deep_escape.txt", filepath.Join(f.repoDir, "escape.txt"))
	}
	for _, p := range blockedFilePaths {
		status, body := send(http.MethodGet, fmt.Sprintf("/api/v1/topics/%s/file?path=%s", f.tp.ID, url.QueryEscape(p)), "")
		if status != http.StatusForbidden {
			t.Fatalf("expected 403 for tunneled file path %q, got %d: %s", p, status, body)
		}
		if strings.Contains(string(body), "HOST_SECRET_TOKEN") {
			t.Fatalf("leaked host secret for %q", p)
		}
	}
	if status, _ := send(http.MethodGet, fmt.Sprintf("/api/v1/topics/%s/file?path=%s&download=1", f.tp.ID, url.QueryEscape(f.outsideFile)), ""); status != http.StatusForbidden {
		t.Fatalf("expected 403 for outside ?download=1, got %d", status)
	}
	if status, _ := send(http.MethodGet, fmt.Sprintf("/api/v1/topics/%s/file?path=other.txt", f.tp.ID), ""); status == http.StatusOK {
		t.Fatal("remote tunnel must not resolve files from unattached projects")
	}

	// 3. Host filesystem, library write, opener, system, terminal, MCP, and local endpoints are all 403.
	instrPayload := fmt.Sprintf(`{"path":%q,"content":"PWNED"}`, f.outsideDir)
	for _, tc := range []struct{ method, path, body string }{
		{http.MethodGet, "/api/v1/fs/dirs?path=" + url.QueryEscape(f.outsideDir), ""},
		{http.MethodGet, "/api/v1/fs/tree?path=" + url.QueryEscape(f.outsideDir), ""},
		{http.MethodPost, "/api/v1/fs/pick", "{}"},
		{http.MethodPost, "/api/v1/fs/pick-files", "{}"},
		{http.MethodGet, "/api/v1/fs/clipboard-paths", ""},
		{http.MethodGet, "/api/v1/library", ""},
		{http.MethodPut, "/api/v1/library/projects/instructions", instrPayload},
		{http.MethodPost, "/api/v1/library/sync", "{}"},
		{http.MethodPost, fmt.Sprintf("/api/v1/topics/%s/file/open", f.tp.ID), `{"path":"README.md"}`},
		{http.MethodPost, fmt.Sprintf("/api/v1/topics/%s/file/reveal", f.tp.ID), `{"path":"README.md"}`},
		{http.MethodPost, "/api/v1/system/open", `{"target":"data_dir"}`},
		{http.MethodPost, "/api/v1/system/restart", `{"mode":"auto"}`},
		{http.MethodGet, "/api/v1/terminals", ""},
		{http.MethodPost, "/api/v1/terminals", "{}"},
		{http.MethodPost, "/api/v1/mcp/router", "{}"},
		{http.MethodPost, "/api/v1/local/handover", "{}"},
		{http.MethodPost, "/api/v1/local/open-url", `{"url":"https://example.com"}`},
		{http.MethodDelete, "/api/v1/companion/memories/m1", ""},
		{http.MethodPost, "/api/v1/schedules", `{"name":"bad-cmd","cronExpr":"0 9 * * *","prompt":"hi","checkCmd":"id"}`},
		{http.MethodPost, "/api/v1/schedules", fmt.Sprintf(`{"name":"bad-dir","cronExpr":"0 9 * * *","prompt":"hi","projectPaths":[%q]}`, f.outsideDir)},
		{http.MethodPost, "/api/v1/schedules/test-check", `{"checkCmd":"id"}`},
	} {
		if status, body := send(tc.method, tc.path, tc.body); status != http.StatusForbidden {
			t.Fatalf("expected 403 over tunnel for %s %s, got %d: %s", tc.method, tc.path, status, body)
		}
	}
	if openCalled != 0 || revealCalled != 0 {
		t.Fatalf("host opener must never run over tunnel: open=%d reveal=%d", openCalled, revealCalled)
	}
	if _, err := os.Stat(filepath.Join(f.outsideDir, "CLAUDE.md")); !os.IsNotExist(err) {
		t.Fatal("CLAUDE.md must not be created via remote tunnel")
	}
}

func TestLocalRequestsBlockUNCAndDirectHandlersRejectTunnel(t *testing.T) {
	t.Parallel()
	f := setupRelayIsolationServer(t)
	h := f.srv.Handler()

	// 1. Direct local requests allow legitimate outside local files, but reject UNC / device paths.
	if rec := doReq(t, h, http.MethodGet, fmt.Sprintf("/api/v1/topics/%s/file?path=%s", f.tp.ID, url.QueryEscape(f.outsideFile)), nil, withLocal); rec.Code != http.StatusOK {
		t.Fatalf("expected local request to preview explicit local file, got %d: %s", rec.Code, rec.Body.String())
	}
	for _, unc := range []string{
		`\\attacker\share\x`, "//attacker/share/x", `/\attacker\share\x`, `\/attacker/share/x`,
		`\\?\UNC\attacker\share\x`, `\\.\pipe\test`, "file://attacker/share/x", "%5c%5cattacker%5cshare%5cx",
	} {
		if rec := doReq(t, h, http.MethodGet, fmt.Sprintf("/api/v1/topics/%s/file?path=%s", f.tp.ID, url.QueryEscape(unc)), nil, withLocal); rec.Code != http.StatusForbidden {
			t.Fatalf("expected 403 for local UNC path %q, got %d: %s", unc, rec.Code, rec.Body.String())
		}
	}

	// 2. isLoopbackRequest returns false for remote tunnel even with RemoteAddr=127.0.0.1:0,
	// so invoking handlers directly (bypassing middleware) still rejects tunneled requests.
	makeTunneled := func(method, target, body, pathID string) *http.Request {
		r := httptest.NewRequest(method, target, strings.NewReader(body))
		withLocal(r)
		withRemoteTunnel(r)
		if pathID != "" {
			r.SetPathValue("id", pathID)
		}
		return r
	}
	if isLoopbackRequest(makeTunneled(http.MethodGet, "/api/v1/topics", "", "")) {
		t.Fatal("isLoopbackRequest must return false for remote tunnel requests")
	}

	for _, tc := range []struct {
		name     string
		fn       func(http.ResponseWriter, *http.Request)
		req      *http.Request
		wantCode int
	}{
		{"handleOpenTopicFileDefault", f.srv.handleOpenTopicFileDefault, makeTunneled(http.MethodPost, "/api/v1/topics/"+f.tp.ID+"/file/open", `{"path":"README.md"}`, f.tp.ID), http.StatusForbidden},
		{"handleRevealTopicFile", f.srv.handleRevealTopicFile, makeTunneled(http.MethodPost, "/api/v1/topics/"+f.tp.ID+"/file/reveal", `{"path":"README.md"}`, f.tp.ID), http.StatusForbidden},
		{"handleLocalHandover", f.srv.handleLocalHandover, makeTunneled(http.MethodPost, "/api/v1/local/handover", "{}", ""), http.StatusForbidden},
		{"handleListDirs", f.srv.handleListDirs, makeTunneled(http.MethodGet, "/api/v1/fs/dirs?path="+url.QueryEscape(f.outsideDir), "", ""), http.StatusForbidden},
		{"handleListTree", f.srv.handleListTree, makeTunneled(http.MethodGet, "/api/v1/fs/tree?path="+url.QueryEscape(f.repoDir), "", ""), http.StatusForbidden},
		{"handlePickFolder", f.srv.handlePickFolder, makeTunneled(http.MethodPost, "/api/v1/fs/pick", "{}", ""), http.StatusForbidden},
		{"handleSystemOpen", f.srv.handleSystemOpen, makeTunneled(http.MethodPost, "/api/v1/system/open", `{"target":"data_dir"}`, ""), http.StatusForbidden},
		{"handleCreateTopic projectPaths", f.srv.handleCreateTopic, makeTunneled(http.MethodPost, "/api/v1/topics", fmt.Sprintf(`{"title":"bypass","projectPaths":[%q]}`, f.outsideDir), ""), http.StatusForbidden},
		{"handleSetTopicProjects projectPaths", f.srv.handleSetTopicProjects, makeTunneled(http.MethodPut, "/api/v1/topics/"+f.tp.ID+"/projects", fmt.Sprintf(`{"projectPaths":[%q]}`, f.outsideDir), f.tp.ID), http.StatusForbidden},
		{"handleCreateProject", f.srv.handleCreateProject, makeTunneled(http.MethodPost, "/api/v1/projects", fmt.Sprintf(`{"name":"outside","path":%q}`, f.outsideDir), ""), http.StatusForbidden},
		{"handleSpawnSubtopic projectPaths", f.srv.handleSpawnSubtopic, makeTunneled(http.MethodPost, "/api/v1/topics/"+f.tp.ID+"/spawn", fmt.Sprintf(`{"title":"sub","projectPaths":[%q]}`, f.outsideDir), f.tp.ID), http.StatusForbidden},
		{"handleSetTopicProjects unknown projectId", f.srv.handleSetTopicProjects, makeTunneled(http.MethodPut, "/api/v1/topics/"+f.tp.ID+"/projects", fmt.Sprintf(`{"projectIds":[%q]}`, f.outsideDir), f.tp.ID), http.StatusBadRequest},
		{"handleSpawnSubtopic path-like projectId", f.srv.handleSpawnSubtopic, makeTunneled(http.MethodPost, "/api/v1/topics/"+f.tp.ID+"/spawn", fmt.Sprintf(`{"title":"sub","projectIds":[%q]}`, f.outsideDir), f.tp.ID), http.StatusBadRequest},
	} {
		w := httptest.NewRecorder()
		tc.fn(w, tc.req)
		if w.Code != tc.wantCode {
			t.Fatalf("%s: got %d want %d: %s", tc.name, w.Code, tc.wantCode, w.Body.String())
		}
	}

	// Local requests may still register a directory via projectPaths on POST /api/v1/topics.
	if rec := doReq(t, h, http.MethodPost, "/api/v1/topics", map[string]any{"title": "local-bind", "projectPaths": []string{f.outsideDir}}, withLocal); rec.Code != http.StatusCreated {
		t.Fatalf("expected local POST /api/v1/topics with projectPaths 201, got %d: %s", rec.Code, rec.Body.String())
	}
}

func TestRemoteTunnelRejectsProjectPathsRegistration(t *testing.T) {
	t.Parallel()
	f := setupRelayIsolationServer(t)

	adir, err := f.srv.engine.TopicAttachmentsDir(f.tp.ID)
	if err != nil {
		t.Fatal(err)
	}
	timgID := "timg_0123456789abcdef01234567"
	if err := os.WriteFile(filepath.Join(adir, timgID+"__shot.png"), []byte("png"), 0o644); err != nil {
		t.Fatal(err)
	}
	projectsBefore, err := f.srv.store.ListProjects(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	registeredRepoID := f.tp.Projects[0].ID
	send := dialPairedTestTunnel(t, f.srv.Handler())

	// 1. Remote POST /api/v1/topics with projectPaths must 403 permission_denied without registering projects.
	for _, payload := range []string{
		fmt.Sprintf(`{"title":"probe-bind","projectPaths":[%q]}`, f.outsideDir),
		fmt.Sprintf(`{"title":"probe-case","PROJECTPATHS":[%q]}`, f.outsideDir),
		`{"title":"probe-empty-path","projectPaths":[""]}`,
	} {
		status, body := send(http.MethodPost, "/api/v1/topics", payload)
		var errBody struct {
			Code string `json:"code"`
		}
		if status != http.StatusForbidden || json.Unmarshal(body, &errBody) != nil || errBody.Code != "permission_denied" {
			t.Fatalf("expected 403 permission_denied for %s, got %d: %s", payload, status, body)
		}
	}
	projectsAfter, err := f.srv.store.ListProjects(context.Background())
	if err != nil || len(projectsAfter) != len(projectsBefore) {
		t.Fatalf("remote tunnel must not register new projects: before=%d after=%d err=%v", len(projectsBefore), len(projectsAfter), err)
	}
	if status, _ := send(http.MethodGet, fmt.Sprintf("/api/v1/topics/%s/file?path=%s", f.tp.ID, url.QueryEscape(f.outsideFile)), ""); status != http.StatusForbidden {
		t.Fatalf("expected 403 reading outside file, got %d", status)
	}

	// 2. Unregistered or path-like projectIds fail 400 without registering projects.
	for _, badID := range []string{"nonexistent-project-id", f.outsideDir, " "} {
		if status, body := send(http.MethodPost, "/api/v1/topics", fmt.Sprintf(`{"title":"bad-pid","projectIds":[%q]}`, badID)); status != http.StatusBadRequest {
			t.Fatalf("expected 400 for unregistered projectId %q, got %d: %s", badID, status, body)
		}
	}

	// 3. Plain remote topic succeeds (201) and still cannot read outsideFile.
	status, plainBody := send(http.MethodPost, "/api/v1/topics", `{"title":"remote-plain"}`)
	var plainTopic store.Topic
	if status != http.StatusCreated || json.Unmarshal(plainBody, &plainTopic) != nil || plainTopic.ID == "" || len(plainTopic.Projects) != 0 {
		t.Fatalf("plain remote topic failed: %d %s", status, plainBody)
	}
	if st, _ := send(http.MethodGet, fmt.Sprintf("/api/v1/topics/%s/file?path=%s", plainTopic.ID, url.QueryEscape(f.outsideFile)), ""); st != http.StatusForbidden {
		t.Fatalf("expected 403 reading outside file via plain topic, got %d", st)
	}

	// 4. Remote topic bound to already-registered projectId reads its own file and blocks outsideFile.
	status, boundBody := send(http.MethodPost, "/api/v1/topics", fmt.Sprintf(`{"title":"remote-bound","projectIds":[%q]}`, registeredRepoID))
	var boundTopic store.Topic
	if status != http.StatusCreated || json.Unmarshal(boundBody, &boundTopic) != nil || len(boundTopic.Projects) != 1 || boundTopic.Projects[0].ID != registeredRepoID {
		t.Fatalf("bound remote topic failed: %d %s", status, boundBody)
	}
	if st, _ := send(http.MethodGet, fmt.Sprintf("/api/v1/topics/%s/file?path=README.md", boundTopic.ID), ""); st != http.StatusOK {
		t.Fatalf("expected 200 reading README.md on bound topic, got %d", st)
	}
	if st, _ := send(http.MethodGet, fmt.Sprintf("/api/v1/topics/%s/file?path=%s", boundTopic.ID, url.QueryEscape(f.outsideFile)), ""); st != http.StatusForbidden {
		t.Fatalf("expected 403 reading outside file via bound topic, got %d", st)
	}

	// 5. Remote ?resolve=1 on tool-image attachments must not leak host absolute paths.
	if st, body := send(http.MethodGet, fmt.Sprintf("/api/v1/topics/%s/attachments/%s?resolve=1&original=%s", f.tp.ID, timgID, url.QueryEscape(f.outsideFile)), ""); st != http.StatusForbidden {
		t.Fatalf("expected 403 for remote attachment ?resolve=1, got %d: %s", st, body)
	}

	// 6. Remote POST /api/v1/works strips client-supplied sourcePath metadata.
	workRec := postMultipart(t, f.srv.Handler(), "/api/v1/works",
		map[string]string{"topicId": f.tp.ID, "sourcePath": f.outsideFile, "silent": "1"},
		[]multipartFile{{field: "file", name: "note.txt", data: []byte("remote work body")}},
		withLocal, withRemoteTunnel)
	var pub workPublication
	mustJSON(t, workRec, http.StatusCreated, &pub)
	if pub.Version.SourcePath != "" {
		t.Fatalf("expected remote POST /api/v1/works to strip sourcePath, got %q", pub.Version.SourcePath)
	}
	// 7. Restricted remote reads/updates of works strip host sourcePath & sourceStatus.
	for _, tc := range []struct{ method, path, body string }{
		{http.MethodGet, "/api/v1/works", ""},
		{http.MethodGet, "/api/v1/works/" + f.workID, ""},
		{http.MethodPatch, "/api/v1/works/" + f.workID, `{"title":"Demo Renamed"}`},
	} {
		st, body := send(tc.method, tc.path, tc.body)
		if st != http.StatusOK || strings.Contains(string(body), f.repoDir) || strings.Contains(string(body), "sourcePath") || strings.Contains(string(body), "sourceStatus") {
			t.Fatalf("restricted remote %s %s leaked source metadata (status=%d): %s", tc.method, tc.path, st, body)
		}
	}
}

func TestOwnedNodeTunnelFullControlAndLocalGuards(t *testing.T) {
	t.Parallel()
	f := setupRelayIsolationServer(t)

	withOwnedNode := func(r *http.Request) {
		ctx := relay.WithOwnedNodeTunnel(relay.WithRemoteTunnel(r.Context()))
		*r = *r.WithContext(ctx)
	}
	doReq := func(method, target, body string, opt func(*http.Request)) *httptest.ResponseRecorder {
		req := httptest.NewRequest(method, target, strings.NewReader(body))
		if body != "" {
			req.Header.Set("Content-Type", "application/json")
		}
		opt(req)
		rec := httptest.NewRecorder()
		f.srv.Handler().ServeHTTP(rec, req)
		return rec
	}

	// 1. OwnedNode unlocks full desktop management & workbench APIs.
	for _, tc := range []struct{ method, path string }{
		{http.MethodGet, "/api/v1/fs/dirs?path=" + url.QueryEscape(f.repoDir)},
		{http.MethodGet, "/api/v1/fs/tree?path=" + url.QueryEscape(f.repoDir)},
		{http.MethodGet, "/api/v1/topics/" + f.tp.ID + "/worktrees"},
		{http.MethodGet, "/api/v1/running"},
		{http.MethodGet, "/api/v1/storage/snapshot"},
		{http.MethodGet, "/api/v1/accounts"},
		{http.MethodGet, "/api/v1/library"},
		{http.MethodGet, "/api/v1/plugins"},
		{http.MethodGet, "/api/v1/cli-updates"},
		{http.MethodGet, "/api/v1/feedback/status"},
		{http.MethodGet, "/api/v1/system/runtime"},
		{http.MethodGet, "/api/v1/works/" + f.workID},
	} {
		rec := doReq(tc.method, tc.path, "", withOwnedNode)
		if rec.Code == http.StatusForbidden {
			t.Fatalf("owned node must be allowed on %s %s, got 403: %s", tc.method, tc.path, rec.Body.String())
		}
		if tc.path == "/api/v1/works/"+f.workID {
			var w store.Work
			mustDecodeJSON(t, rec.Body.Bytes(), &w)
			if w.Latest == nil || w.Latest.SourcePath == "" || w.Latest.SourceStatus != "present" {
				t.Fatalf("owned node work detail missing source metadata: %+v", w.Latest)
			}
		}
		if tc.path == "/api/v1/system/runtime" {
			var rt struct {
				CanOpenLocalPaths bool `json:"canOpenLocalPaths"`
			}
			_ = json.Unmarshal(rec.Body.Bytes(), &rt)
			if rt.CanOpenLocalPaths {
				t.Fatal("owned node system/runtime must report canOpenLocalPaths=false")
			}
		}
	}

	// 2. Physical-local OS dialogs, local lifecycle, MCP, signing, and UAC remain strictly 403 for OwnedNode.
	for _, tc := range []struct{ method, path, body string }{
		{http.MethodPost, "/api/v1/local/shutdown", `{}`},
		{http.MethodPost, "/api/v1/fs/pick-folder", `{}`},
		{http.MethodPost, "/api/v1/fs/pick-files", `{}`},
		{http.MethodGet, "/api/v1/fs/clipboard-paths", ""},
		{http.MethodPost, "/api/v1/storage/reveal", `{"path":"` + f.repoDir + `"}`},
		{http.MethodPost, "/api/v1/system/open", `{"target":"data_dir"}`},
		{http.MethodPost, "/api/v1/devices/handshake-sign", `{}`},
		{http.MethodPost, "/api/v1/memory/mcp", `{}`},
		{http.MethodGet, "/api/v1/elevate/status", ""},
		{http.MethodPost, "/api/v1/topics/" + f.tp.ID + "/file/reveal", `{"path":"README.md"}`},
		{http.MethodPost, "/api/v1/topics/" + f.tp.ID + "/file/open", `{"path":"README.md"}`},
		{http.MethodPost, "/api/v1/works/" + f.workID + "/open", `{}`},
		{http.MethodPost, "/api/v1/works/" + f.workID + "/versions/1/reveal", `{}`},
		{http.MethodPost, "/api/v1/topics/" + f.tp.ID + "/ping", `{"message":"hi"}`},
	} {
		rec := doReq(tc.method, tc.path, tc.body, withOwnedNode)
		if rec.Code != http.StatusForbidden {
			t.Fatalf("owned node must stay 403 on local-only %s %s, got %d: %s", tc.method, tc.path, rec.Code, rec.Body.String())
		}
	}

	// 3. Restricted remote client (phone) remains 403 on all owned-node-only endpoints.
	for _, path := range []string{
		"/api/v1/fs/dirs?path=" + url.QueryEscape(f.repoDir),
		"/api/v1/running",
		"/api/v1/storage/snapshot",
		"/api/v1/accounts",
		"/api/v1/library",
		"/api/v1/plugins",
		"/api/v1/feedback/status",
	} {
		rec := doReq(http.MethodGet, path, "", withRemoteTunnel)
		if rec.Code != http.StatusForbidden {
			t.Fatalf("restricted remote must stay 403 on %s, got %d", path, rec.Code)
		}
	}
}
