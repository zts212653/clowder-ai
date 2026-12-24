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
	"github.com/meow-club/clowder-ai-air/internal/relay"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func TestArtifactsMCP(t *testing.T) {
	t.Parallel()
	home := t.TempDir()
	db := filepath.Join(home, "test.db")
	st, err := store.Open(db)
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	reg := runtime.NewDefaultRegistry()
	eng := engine.New(st, reg)
	eng.SetCLIEnv("http://127.0.0.1:3030", "clowder", db)
	srv := New(st, eng, reg)
	defer srv.Close()
	srv.SetLibraryManager(library.NewManager(filepath.Join(home, "library"), library.Options{HomeDir: home, DisablePATH: true}))
	h := srv.Handler()
	const endpoint = "/api/v1/artifacts/mcp"
	for _, method := range []string{"POST", "PUT"} {
		for _, source := range []string{"remote", "tunnel", "origin"} {
			if method == "PUT" && source == "origin" {
				continue
			}
			req := httptest.NewRequest(method, endpoint, nil)
			req.RemoteAddr = "127.0.0.1:1234"
			switch source {
			case "remote":
				req.RemoteAddr = "192.0.2.1:1234"
			case "tunnel":
				req = req.WithContext(relay.WithRemoteTunnel(req.Context()))
			case "origin":
				req.Header.Set("Origin", "http://127.0.0.1:3030")
			}
			rec := httptest.NewRecorder()
			srv.handleArtifactsMCP(rec, req)
			if rec.Code != 403 {
				t.Errorf("%s %s: %d", method, source, rec.Code)
			}
		}
	}
	topic := "missing"
	do := func(method string, body any) *httptest.ResponseRecorder {
		t.Helper()
		b, err := json.Marshal(body)
		if err != nil {
			t.Fatal(err)
		}
		req := httptest.NewRequest(method, endpoint, bytes.NewReader(b))
		req.Host = "127.0.0.1:3030"
		req.RemoteAddr = "127.0.0.1:1234"
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("X-Clowder-Topic-Id", topic)
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		if rec.Code >= 400 {
			t.Fatal(rec.Code, rec.Body.String())
		}
		return rec
	}
	type obj = map[string]any
	for _, method := range []string{"initialize", "ping", "tools/list", "notifications/initialized"} {
		rec := do("POST", obj{"jsonrpc": "2.0", "method": method, "id": 1})
		if method == "notifications/initialized" {
			if rec.Code != 202 {
				t.Fatal(rec.Code)
			}
		} else if !strings.Contains(rec.Body.String(), `"result"`) {
			t.Fatal(rec.Body.String())
		}
	}
	call := func(name string, args obj, wantError bool) obj {
		t.Helper()
		rec := do("POST", obj{"jsonrpc": "2.0", "method": "tools/call", "id": 1, "params": obj{"name": name, "arguments": args}})
		var rpc struct {
			Result struct {
				IsError bool
				Content []struct{ Text string }
			}
		}
		if err := json.Unmarshal(rec.Body.Bytes(), &rpc); err != nil || len(rpc.Result.Content) != 1 || rpc.Result.IsError != wantError {
			t.Fatalf("%s: %.500s", name, rec.Body.String())
		}
		var out obj
		if !wantError {
			if err := json.Unmarshal([]byte(rpc.Result.Content[0].Text), &out); err != nil {
				t.Fatal(err)
			}
		}
		return out
	}
	for _, a := range []obj{{}, {"html": "a", "file_path": db}, {"file_path": home}, {"file_path": "relative"}, {"html": strings.Repeat("x", maxInlineArtifactHTMLBytes+1)}} {
		call("publish_artifact", a, true)
	}
	// JSON escaping expands this nearly 2 MiB page beyond 6 MiB on the wire.
	page := strings.Repeat("<p>x</p>", (maxInlineArtifactHTMLBytes-1)/8)
	call("publish_artifact", obj{"html": page}, false)
	large := do("POST", obj{"jsonrpc": "2.0", "id": 2, "method": "tools/call", "params": obj{"name": "publish_artifact", "arguments": obj{"html": strings.Repeat("<", maxInlineArtifactHTMLBytes)}}})
	var rejected struct {
		JSONRPC string
		Error   *struct{ Code int }
	}
	if err := json.Unmarshal(large.Body.Bytes(), &rejected); err != nil || rejected.JSONRPC != "2.0" || rejected.Error == nil {
		t.Fatal("expected JSON-RPC error", err)
	}
	publishFile := func(name, content string, fail bool) obj {
		t.Helper()
		path := filepath.Join(t.TempDir(), name)
		if err := os.WriteFile(path, []byte(content), 0600); err != nil {
			t.Fatal(err)
		}
		return call("publish_artifact", obj{"file_path": path}, fail)
	}
	snapshot := publishFile("preview", "<!doctype html><p>preview</p>", false)
	raw := httptest.NewRecorder()
	h.ServeHTTP(raw, httptest.NewRequest("GET", snapshot["url"].(string), nil))
	if raw.Code != 200 || snapshot["kind"] != "html" {
		t.Fatal(raw.Code, snapshot)
	}
	assertWorksHTMLCSP(t, raw.Header().Get("Content-Security-Policy"))
	publishFile("preview", "<!doctype html>"+strings.Repeat("x", maxWorkHTMLBytes), true)
	doc := publishFile("report.json", "[42]", false)
	if call("read_artifact", obj{"id": doc["id"]}, false)["text"] != "[42]" {
		t.Fatal("missing JSON text")
	}
	one := publishFile("index.html", "one", false)
	two := publishFile("index.html", "two", false)
	if one["id"] == two["id"] {
		t.Fatal("implicit file slug collision")
	}
	first := call("publish_artifact", obj{"html": "first", "title": "样例", "name": "test.txt"}, false)
	if first["topicId"] != nil || first["messageId"] != nil {
		t.Fatal(first)
	}
	second := call("publish_artifact", obj{"html": "other", "title": "样例"}, false)
	if first["slug"] == second["slug"] {
		t.Fatal("default slug collision")
	}
	path := filepath.Join(home, "成品.html")
	if err := os.WriteFile(path, bytes.Repeat([]byte("a"), maxWorkHTMLBytes), 0600); err != nil {
		t.Fatal(err)
	}
	next := call("publish_artifact", obj{"file_path": path, "slug": first["slug"]}, false)
	if next["version"] != float64(2) || next["id"] != first["id"] {
		t.Fatal(next)
	}
	old := call("read_artifact", obj{"id": first["slug"], "version": 1}, false)
	if old["text"] != "first" || old["fileName"] != "test.html" {
		t.Fatal(old)
	}
	if call("read_artifact", obj{"id": first["id"]}, false)["truncated"] != true {
		t.Fatal("no truncation")
	}
	opened := ""
	srv.osHooks.openURL = func(target string) error { opened = target; return nil }
	call("open_artifact", obj{"id": first["id"], "version": 99}, true)
	if opened != "" {
		t.Fatal(opened)
	}
	call("open_artifact", obj{"id": first["id"], "version": 1}, false)
	if opened != first["localUrl"] {
		t.Fatal(opened)
	}
	project, err := st.EnsureProject(t.Context(), "demo", home)
	if err != nil {
		t.Fatal(err)
	}
	tp, err := st.CreateTopic(t.Context(), store.Topic{Title: "test"}, []string{project.ID})
	if err != nil {
		t.Fatal(err)
	}
	topic = tp.ID
	card := call("publish_artifact", obj{"html": "topic"}, false)
	msg, err := st.GetMessage(t.Context(), card["messageId"].(string))
	if err != nil || len(msg.WorkRefs) != 1 || msg.WorkRefs[0].WorkID != card["id"] {
		t.Fatal(err, msg)
	}
	if len(call("list_artifacts", obj{"current_topic": true}, false)["artifacts"].([]any)) != 1 {
		t.Fatal("topic filter")
	}
	if err := os.MkdirAll(filepath.Join(home, ".codex"), 0755); err != nil {
		t.Fatal(err)
	}
	for _, enabled := range []bool{true, false} {
		rec := do("PUT", obj{"enabled": enabled})
		var result struct {
			View library.View `json:"view"`
		}
		if err := json.Unmarshal(rec.Body.Bytes(), &result); err != nil {
			t.Fatal(err)
		}
		if enabled && (len(result.View.MCP) != 1 || !result.View.MCP[0].AllAgents || len(result.View.MCP[0].Agents) != 0) {
			t.Fatal(rec.Body.String())
		}
		config, err := os.ReadFile(filepath.Join(home, ".codex", "config.toml"))
		if err != nil && (enabled || !os.IsNotExist(err)) {
			t.Fatal(err)
		}
		if strings.Contains(string(config), "clowder-artifacts") != enabled {
			t.Fatalf("enabled=%v config=%s", enabled, config)
		}
		if strings.Contains(rec.Body.String(), "clowder-artifacts") != enabled {
			t.Fatal(rec.Body.String())
		}
	}
	root, err := eng.WorksRootDir()
	if err != nil {
		t.Fatal(err)
	}
	call("delete_artifact", obj{"id": first["slug"]}, false)
	call("read_artifact", obj{"id": first["id"]}, true)
	if _, err := os.Stat(filepath.Join(root, first["id"].(string))); !os.IsNotExist(err) {
		t.Fatal(err)
	}
}

// artifactsMCPSetup mirrors TestArtifactsMCP's isolated server + JSON-RPC harness for the
// gallery tool tests so each gallery scenario can run independently.
func artifactsMCPSetup(t *testing.T) (call func(string, map[string]any, bool) map[string]any, home string) {
	t.Helper()
	home = t.TempDir()
	db := filepath.Join(home, "test.db")
	st, err := store.Open(db)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = st.Close() })
	reg := runtime.NewDefaultRegistry()
	eng := engine.New(st, reg)
	eng.SetCLIEnv("http://127.0.0.1:3030", "clowder", db)
	srv := New(st, eng, reg)
	t.Cleanup(func() { _ = srv.Close() })
	h := srv.Handler()
	const endpoint = "/api/v1/artifacts/mcp"
	call = func(name string, args map[string]any, wantError bool) map[string]any {
		t.Helper()
		body, err := json.Marshal(map[string]any{
			"jsonrpc": "2.0", "method": "tools/call", "id": 1,
			"params": map[string]any{"name": name, "arguments": args},
		})
		if err != nil {
			t.Fatal(err)
		}
		req := httptest.NewRequest("POST", endpoint, bytes.NewReader(body))
		req.Host = "127.0.0.1:3030"
		req.RemoteAddr = "127.0.0.1:1234"
		req.Header.Set("Content-Type", "application/json")
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		var rpc struct {
			Result struct {
				IsError bool
				Content []struct{ Text string }
			}
		}
		if err := json.Unmarshal(rec.Body.Bytes(), &rpc); err != nil || len(rpc.Result.Content) != 1 || rpc.Result.IsError != wantError {
			t.Fatalf("%s: %.500s", name, rec.Body.String())
		}
		var out map[string]any
		if !wantError {
			if err := json.Unmarshal([]byte(rpc.Result.Content[0].Text), &out); err != nil {
				t.Fatal(err)
			}
		}
		return out
	}
	return call, home
}

func writeGalleryArtifactFixture(t *testing.T, dir string, files map[string][]byte) map[string]string {
	t.Helper()
	out := make(map[string]string, len(files))
	for name, content := range files {
		path := filepath.Join(dir, name)
		if err := os.WriteFile(path, content, 0o600); err != nil {
			t.Fatal(err)
		}
		out[name] = path
	}
	return out
}

func TestArtifactsMCPGalleryFilePaths(t *testing.T) {
	t.Parallel()
	call, home := artifactsMCPSetup(t)
	dir := t.TempDir()
	files := writeGalleryArtifactFixture(t, dir, map[string][]byte{
		"2.png": pngBytes("two"), "10.png": pngBytes("ten"), "1.gif": gifBytes("one"),
	})
	// Member count is validated before any path is touched.
	for _, args := range []map[string]any{
		{"file_paths": []string{files["2.png"]}},
		{"file_path": files["2.png"], "file_paths": []string{files["2.png"], files["10.png"]}},
		{"file_paths": []string{files["2.png"], files["10.png"]}, "html": "<p>x</p>"},
	} {
		call("publish_artifact", args, true)
	}
	// Relative paths, UNC/device paths, directories and non-regular targets are rejected.
	for _, bad := range []string{"2.png", `\\server\share\a.png`, `\\?\C:\evil\a.png`, dir} {
		call("publish_artifact", map[string]any{"file_paths": []string{files["2.png"], bad}}, true)
	}
	// Missing member file is rejected.
	call("publish_artifact", map[string]any{"file_paths": []string{files["2.png"], filepath.Join(dir, "missing.png")}}, true)

	// Explicit paths publish in the given order as one image gallery version.
	gallery := call("publish_artifact", map[string]any{
		"file_paths": []string{files["10.png"], files["2.png"], files["1.gif"]},
		"title":      "表情包图集", "slug": "mcp-gallery", "note": "3 张",
	}, false)
	if gallery["kind"] != "image" || gallery["version"] != float64(1) || gallery["itemCount"] != float64(3) {
		t.Fatalf("unexpected gallery metadata: %v", gallery)
	}
	items, ok := gallery["items"].([]any)
	if !ok || len(items) != 3 {
		t.Fatalf("publish result missing items: %v", gallery)
	}
	first := items[0].(map[string]any)
	if first["name"] != "10.png" || first["mime"] != "image/png" {
		t.Fatalf("gallery order not preserved: %v", items)
	}
	if _, leaked := gallery["text"]; leaked {
		t.Fatalf("gallery response should not expose text: %v", gallery)
	}

	// list_artifacts exposes itemCount for the gallery (and omits items from the list projection).
	listed := call("list_artifacts", map[string]any{"q": "mcp-gallery"}, false)
	arts, _ := listed["artifacts"].([]any)
	if len(arts) != 1 {
		t.Fatalf("list_artifacts returned %d artifacts", len(arts))
	}
	if got := arts[0].(map[string]any)["itemCount"]; got != float64(3) {
		t.Fatalf("list itemCount=%v want 3", got)
	}

	// read_artifact returns itemCount and the ordered items; a later single-file revision keeps
	// itemCount/items out of the single-file version while older gallery versions stay intact.
	read := call("read_artifact", map[string]any{"id": "mcp-gallery"}, false)
	if read["itemCount"] != float64(3) || len(read["items"].([]any)) != 3 {
		t.Fatalf("read_artifact gallery metadata: %v", read)
	}
	single := call("publish_artifact", map[string]any{
		"file_path": files["2.png"], "slug": "mcp-gallery", "title": "表情包图集",
	}, false)
	if single["version"] != float64(2) {
		t.Fatalf("expected v2 single revision, got %v", single["version"])
	}
	if _, ok := single["itemCount"]; ok {
		t.Fatalf("single-file revision should not carry itemCount: %v", single)
	}
	oldGallery := call("read_artifact", map[string]any{"id": "mcp-gallery", "version": 1}, false)
	if oldGallery["itemCount"] != float64(3) || len(oldGallery["items"].([]any)) != 3 {
		t.Fatalf("v1 gallery metadata lost after v2: %v", oldGallery)
	}
	_ = home
}

// TestArtifactsMCPToolsListSchema exercises the real JSON-RPC tools/list endpoint and checks
// publish_artifact advertises file_paths as a bounded array of strings alongside the existing
// exclusive-argument guard rails.
func TestArtifactsMCPToolsListSchema(t *testing.T) {
	t.Parallel()
	srv, _, _, _, _ := newAttachmentTestServer(t)
	reqBody, err := json.Marshal(map[string]any{"jsonrpc": "2.0", "method": "tools/list", "id": 1})
	if err != nil {
		t.Fatal(err)
	}
	req := httptest.NewRequest(http.MethodPost, "/api/v1/artifacts/mcp", bytes.NewReader(reqBody))
	req.Host = "127.0.0.1:3030"
	req.RemoteAddr = "127.0.0.1:1234"
	req.Header.Set("Content-Type", "application/json")
	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("tools/list status=%d body=%s", rec.Code, rec.Body.String())
	}
	var rpc struct {
		Result struct {
			Tools []struct {
				Name        string         `json:"name"`
				InputSchema map[string]any `json:"inputSchema"`
			} `json:"tools"`
		} `json:"result"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &rpc); err != nil {
		t.Fatalf("decode tools/list: %v body=%s", err, rec.Body.String())
	}
	var publish map[string]any
	for _, tool := range rpc.Result.Tools {
		if tool.Name == "publish_artifact" {
			publish = tool.InputSchema
		}
	}
	if publish == nil {
		t.Fatalf("publish_artifact missing from tools/list: %s", rec.Body.String())
	}
	if publish["additionalProperties"] != false {
		t.Fatalf("publish_artifact additionalProperties=%v want false", publish["additionalProperties"])
	}
	props, ok := publish["properties"].(map[string]any)
	if !ok {
		t.Fatalf("publish_artifact properties missing: %v", publish)
	}
	fp, ok := props["file_paths"].(map[string]any)
	if !ok {
		t.Fatalf("publish_artifact file_paths missing: %v", props)
	}
	if fp["type"] != "array" {
		t.Fatalf("file_paths type=%v want array", fp["type"])
	}
	if fp["minItems"] != float64(2) || fp["maxItems"] != float64(maxWorkGalleryItems) {
		t.Fatalf("file_paths bounds minItems=%v maxItems=%v", fp["minItems"], fp["maxItems"])
	}
	items, ok := fp["items"].(map[string]any)
	if !ok || items["type"] != "string" {
		t.Fatalf("file_paths items=%v want {type:string}", fp["items"])
	}
	// The single-file path property stays a plain string.
	if fpath, ok := props["file_path"].(map[string]any); !ok || fpath["type"] != "string" {
		t.Fatalf("publish_artifact file_path=%v want {type:string}", props["file_path"])
	}
}
