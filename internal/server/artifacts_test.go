package server

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/library"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

type artifactsMCPHarness struct {
	t     *testing.T
	srv   *Server
	st    *store.Store
	eng   *engine.Engine
	home  string
	db    string
	topic string
}

func newArtifactsMCPHarness(t *testing.T) *artifactsMCPHarness {
	t.Helper()
	srv, st, eng, dbPath := newTestServer(t)
	home := filepath.Dir(dbPath)
	eng.SetCLIEnv("http://127.0.0.1:3030", "clowder", dbPath)
	srv.SetLibraryManager(library.NewManager(filepath.Join(home, "library"), library.Options{HomeDir: home, DisablePATH: true}))
	return &artifactsMCPHarness{t: t, srv: srv, st: st, eng: eng, home: home, db: dbPath, topic: "missing"}
}

func (a *artifactsMCPHarness) do(method string, body any) *httptest.ResponseRecorder {
	a.t.Helper()
	rec := doReq(a.t, a.srv.Handler(), method, "/api/v1/artifacts/mcp", body, withLocal, withHeader("X-Clowder-Topic-Id", a.topic))
	if rec.Code >= 400 {
		a.t.Fatal(rec.Code, rec.Body.String())
	}
	return rec
}

func (a *artifactsMCPHarness) call(name string, args map[string]any, wantError bool) map[string]any {
	a.t.Helper()
	rec := a.do(http.MethodPost, map[string]any{
		"jsonrpc": "2.0", "method": "tools/call", "id": 1,
		"params": map[string]any{"name": name, "arguments": args},
	})
	var rpc struct {
		Result struct {
			IsError bool
			Content []struct{ Text string }
		}
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &rpc); err != nil || len(rpc.Result.Content) != 1 || rpc.Result.IsError != wantError {
		a.t.Fatalf("%s: %.500s", name, rec.Body.String())
	}
	var out map[string]any
	if !wantError {
		mustDecodeJSON(a.t, []byte(rpc.Result.Content[0].Text), &out)
	}
	return out
}

func TestArtifactsMCP(t *testing.T) {
	t.Parallel()
	mcp := newArtifactsMCPHarness(t)
	h := mcp.srv.Handler()
	const endpoint = "/api/v1/artifacts/mcp"

	// 1. Remote IP, remote tunnel, and browser Origin are rejected with 403.
	for _, method := range []string{http.MethodPost, http.MethodPut} {
		for _, source := range []string{"remote", "tunnel", "origin"} {
			if method == http.MethodPut && source == "origin" {
				continue
			}
			opts := []func(*http.Request){withLocal}
			switch source {
			case "remote":
				opts = []func(*http.Request){withRemoteAddr("192.0.2.1:1234")}
			case "tunnel":
				opts = append(opts, withRemoteTunnel)
			case "origin":
				opts = append(opts, withHeader("Origin", "http://127.0.0.1:3030"))
			}
			doJSON(t, h, method, endpoint, nil, http.StatusForbidden, nil, opts...)
		}
	}

	// 2. JSON-RPC handshake & tools/list schema check (including file_paths bounds).
	type obj = map[string]any
	for _, method := range []string{"initialize", "ping", "notifications/initialized"} {
		rec := mcp.do(http.MethodPost, obj{"jsonrpc": "2.0", "method": method, "id": 1})
		if method == "notifications/initialized" {
			if rec.Code != http.StatusAccepted {
				t.Fatal(rec.Code)
			}
		} else if !strings.Contains(rec.Body.String(), `"result"`) {
			t.Fatal(rec.Body.String())
		}
	}
	listRec := mcp.do(http.MethodPost, obj{"jsonrpc": "2.0", "method": "tools/list", "id": 1})
	var toolsRPC struct {
		Result struct {
			Tools []struct {
				Name        string         `json:"name"`
				InputSchema map[string]any `json:"inputSchema"`
			} `json:"tools"`
		} `json:"result"`
	}
	mustDecodeJSON(t, listRec.Body.Bytes(), &toolsRPC)
	var publishSchema map[string]any
	for _, tool := range toolsRPC.Result.Tools {
		if tool.Name == "publish_artifact" {
			publishSchema = tool.InputSchema
		}
	}
	if publishSchema == nil || publishSchema["additionalProperties"] != false {
		t.Fatalf("unexpected publish_artifact schema: %v", publishSchema)
	}
	props, _ := publishSchema["properties"].(map[string]any)
	fp, _ := props["file_paths"].(map[string]any)
	fpItems, _ := fp["items"].(map[string]any)
	fpath, _ := props["file_path"].(map[string]any)
	if fp["type"] != "array" || fp["minItems"] != float64(2) || fp["maxItems"] != float64(maxWorkGalleryItems) || fpItems["type"] != "string" || fpath["type"] != "string" {
		t.Fatalf("unexpected publish_artifact properties: %v", props)
	}

	// 3. Invalid publish args & wire-size limit JSON-RPC error.
	for _, a := range []obj{{}, {"html": "a", "file_path": mcp.db}, {"file_path": mcp.home}, {"file_path": "relative"}, {"html": strings.Repeat("x", maxInlineArtifactHTMLBytes+1)}} {
		mcp.call("publish_artifact", a, true)
	}
	mcp.call("publish_artifact", obj{"html": strings.Repeat("<p>x</p>", (maxInlineArtifactHTMLBytes-1)/8)}, false)
	large := mcp.do(http.MethodPost, obj{"jsonrpc": "2.0", "id": 2, "method": "tools/call", "params": obj{"name": "publish_artifact", "arguments": obj{"html": strings.Repeat("<", maxInlineArtifactHTMLBytes)}}})
	var rejected struct {
		JSONRPC string
		Error   *struct{ Code int }
	}
	if err := json.Unmarshal(large.Body.Bytes(), &rejected); err != nil || rejected.JSONRPC != "2.0" || rejected.Error == nil {
		t.Fatal("expected JSON-RPC error", err)
	}

	// 4. File publish, CSP sandbox, slug collision safety, versioning, read truncation, open, topic filter, toggle & delete.
	publishFile := func(name, content string, fail bool) obj {
		t.Helper()
		p := filepath.Join(t.TempDir(), name)
		_ = os.WriteFile(p, []byte(content), 0o600)
		return mcp.call("publish_artifact", obj{"file_path": p}, fail)
	}
	snapshot := publishFile("preview", "<!doctype html><p>preview</p>", false)
	raw := doJSON(t, h, http.MethodGet, snapshot["url"].(string), nil, http.StatusOK, nil)
	if snapshot["kind"] != "html" {
		t.Fatal(snapshot)
	}
	assertWorksHTMLCSP(t, raw.Header().Get("Content-Security-Policy"))
	publishFile("preview", "<!doctype html>"+strings.Repeat("x", maxWorkHTMLBytes), true)
	doc := publishFile("report.json", "[42]", false)
	if mcp.call("read_artifact", obj{"id": doc["id"]}, false)["text"] != "[42]" {
		t.Fatal("missing JSON text")
	}
	if publishFile("index.html", "one", false)["id"] == publishFile("index.html", "two", false)["id"] {
		t.Fatal("implicit file slug collision")
	}

	first := mcp.call("publish_artifact", obj{"html": "first", "title": "样例", "name": "test.txt"}, false)
	if first["topicId"] != nil || first["messageId"] != nil {
		t.Fatal(first)
	}
	if second := mcp.call("publish_artifact", obj{"html": "other", "title": "样例"}, false); first["slug"] == second["slug"] {
		t.Fatal("default slug collision")
	}
	bigPath := filepath.Join(mcp.home, "成品.html")
	_ = os.WriteFile(bigPath, bytes.Repeat([]byte("a"), maxWorkHTMLBytes), 0o600)
	next := mcp.call("publish_artifact", obj{"file_path": bigPath, "slug": first["slug"]}, false)
	if next["version"] != float64(2) || next["id"] != first["id"] {
		t.Fatal(next)
	}
	if old := mcp.call("read_artifact", obj{"id": first["slug"], "version": 1}, false); old["text"] != "first" || old["fileName"] != "test.html" {
		t.Fatal(old)
	}
	if mcp.call("read_artifact", obj{"id": first["id"]}, false)["truncated"] != true {
		t.Fatal("no truncation")
	}

	opened := ""
	mcp.srv.osHooks.openURL = func(target string) error { opened = target; return nil }
	mcp.call("open_artifact", obj{"id": first["id"], "version": 99}, true)
	if opened != "" {
		t.Fatal(opened)
	}
	mcp.call("open_artifact", obj{"id": first["id"], "version": 1}, false)
	if opened != first["localUrl"] {
		t.Fatal(opened)
	}

	project, err := mcp.st.EnsureProject(t.Context(), "demo", mcp.home)
	if err != nil {
		t.Fatal(err)
	}
	tp, err := mcp.st.CreateTopic(t.Context(), store.Topic{Title: "test"}, []string{project.ID})
	if err != nil {
		t.Fatal(err)
	}
	mcp.topic = tp.ID
	card := mcp.call("publish_artifact", obj{"html": "topic"}, false)
	if msg, err := mcp.st.GetMessage(t.Context(), card["messageId"].(string)); err != nil || len(msg.WorkRefs) != 1 || msg.WorkRefs[0].WorkID != card["id"] {
		t.Fatal(err, msg)
	}
	if len(mcp.call("list_artifacts", obj{"current_topic": true}, false)["artifacts"].([]any)) != 1 {
		t.Fatal("topic filter")
	}

	_ = os.MkdirAll(filepath.Join(mcp.home, ".codex"), 0o755)
	for _, enabled := range []bool{true, false} {
		rec := mcp.do(http.MethodPut, obj{"enabled": enabled})
		var result struct {
			View library.View `json:"view"`
		}
		mustDecodeJSON(t, rec.Body.Bytes(), &result)
		if enabled && (len(result.View.MCP) != 1 || !result.View.MCP[0].AllAgents || len(result.View.MCP[0].Agents) != 0) {
			t.Fatal(rec.Body.String())
		}
		config, err := os.ReadFile(filepath.Join(mcp.home, ".codex", "config.toml"))
		if err != nil && (enabled || !os.IsNotExist(err)) {
			t.Fatal(err)
		}
		if strings.Contains(string(config), "clowder-artifacts") != enabled || strings.Contains(rec.Body.String(), "clowder-artifacts") != enabled {
			t.Fatalf("enabled=%v config=%s", enabled, config)
		}
	}

	root, _ := mcp.eng.WorksRootDir()
	mcp.call("delete_artifact", obj{"id": first["slug"]}, false)
	mcp.call("read_artifact", obj{"id": first["id"]}, true)
	if _, err := os.Stat(filepath.Join(root, first["id"].(string))); !os.IsNotExist(err) {
		t.Fatal(err)
	}
}

func TestArtifactsMCPGalleryFilePaths(t *testing.T) {
	t.Parallel()
	mcp := newArtifactsMCPHarness(t)
	dir := t.TempDir()
	files := map[string]string{}
	for name, content := range map[string][]byte{"2.png": pngBytes("two"), "10.png": pngBytes("ten"), "1.gif": gifBytes("one")} {
		p := filepath.Join(dir, name)
		_ = os.WriteFile(p, content, 0o600)
		files[name] = p
	}

	for _, args := range []map[string]any{
		{"file_paths": []string{files["2.png"]}},
		{"file_path": files["2.png"], "file_paths": []string{files["2.png"], files["10.png"]}},
		{"file_paths": []string{files["2.png"], files["10.png"]}, "html": "<p>x</p>"},
	} {
		mcp.call("publish_artifact", args, true)
	}
	for _, bad := range []string{"2.png", `\\server\share\a.png`, `\\?\C:\evil\a.png`, dir, filepath.Join(dir, "missing.png")} {
		mcp.call("publish_artifact", map[string]any{"file_paths": []string{files["2.png"], bad}}, true)
	}

	gallery := mcp.call("publish_artifact", map[string]any{
		"file_paths": []string{files["10.png"], files["2.png"], files["1.gif"]},
		"title":      "表情包图集", "slug": "mcp-gallery", "note": "3 张",
	}, false)
	items, _ := gallery["items"].([]any)
	first, _ := items[0].(map[string]any)
	if gallery["kind"] != "image" || gallery["version"] != float64(1) || gallery["itemCount"] != float64(3) ||
		len(items) != 3 || first["name"] != "10.png" || first["mime"] != "image/png" {
		t.Fatalf("unexpected gallery metadata: %v", gallery)
	}
	if _, leaked := gallery["text"]; leaked {
		t.Fatalf("gallery response exposed text: %v", gallery)
	}

	arts, _ := mcp.call("list_artifacts", map[string]any{"q": "mcp-gallery"}, false)["artifacts"].([]any)
	if len(arts) != 1 || arts[0].(map[string]any)["itemCount"] != float64(3) {
		t.Fatalf("unexpected list_artifacts: %v", arts)
	}
	if read := mcp.call("read_artifact", map[string]any{"id": "mcp-gallery"}, false); read["itemCount"] != float64(3) || len(read["items"].([]any)) != 3 {
		t.Fatalf("unexpected read_artifact: %v", read)
	}

	single := mcp.call("publish_artifact", map[string]any{"file_path": files["2.png"], "slug": "mcp-gallery", "title": "表情包图集"}, false)
	if _, hasCount := single["itemCount"]; single["version"] != float64(2) || hasCount {
		t.Fatalf("unexpected v2 single revision: %v", single)
	}
	if old := mcp.call("read_artifact", map[string]any{"id": "mcp-gallery", "version": 1}, false); old["itemCount"] != float64(3) || len(old["items"].([]any)) != 3 {
		t.Fatalf("v1 gallery metadata lost after v2: %v", old)
	}
}
