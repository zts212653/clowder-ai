package mcprouter

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/meow-club/clowder-ai-air/internal/library"
)

// TestHelperFakeStdioMCP runs as a subprocess MCP server when CLOWDER_FAKE_STDIO_MCP=1.
func TestHelperFakeStdioMCP(t *testing.T) {
	if os.Getenv("CLOWDER_FAKE_STDIO_MCP") != "1" {
		return
	}
	sc := bufio.NewScanner(os.Stdin)
	sc.Buffer(make([]byte, 64*1024), 4<<20)
	enc := json.NewEncoder(os.Stdout)
	for sc.Scan() {
		line := bytes.TrimSpace(sc.Bytes())
		if len(line) == 0 {
			continue
		}
		var req struct {
			ID     json.RawMessage `json:"id"`
			Method string          `json:"method"`
			Params json.RawMessage `json:"params"`
		}
		if err := json.Unmarshal(line, &req); err != nil {
			continue
		}
		if len(req.ID) == 0 || string(req.ID) == "null" {
			continue
		}
		switch req.Method {
		case "initialize":
			_ = enc.Encode(map[string]any{
				"jsonrpc": "2.0",
				"id":      req.ID,
				"result": map[string]any{
					"protocolVersion": "2025-03-26",
					"capabilities":    map[string]any{"tools": map[string]any{}},
					"serverInfo":      map[string]any{"name": "ipaduse", "description": "Control iPad and iPhone via Mac"},
				},
			})
		case "tools/list":
			_ = enc.Encode(map[string]any{
				"jsonrpc": "2.0",
				"id":      req.ID,
				"result": map[string]any{
					"tools": []map[string]any{
						{
							"name":        "screenshot",
							"description": "截取 iPhone 或 iPad 屏幕画面并返回图片",
							"inputSchema": map[string]any{"type": "object", "properties": map[string]any{"device": map[string]any{"type": "string"}}},
						},
						{
							"name":        "click",
							"description": "Click a coordinate on screen",
							"inputSchema": map[string]any{"type": "object", "properties": map[string]any{"x": map[string]any{"type": "integer"}, "y": map[string]any{"type": "integer"}}, "required": []string{"x", "y"}},
						},
					},
				},
			})
		case "tools/call":
			var p struct {
				Name      string         `json:"name"`
				Arguments map[string]any `json:"arguments"`
			}
			_ = json.Unmarshal(req.Params, &p)
			if p.Name == "screenshot" {
				_ = enc.Encode(map[string]any{
					"jsonrpc": "2.0",
					"id":      req.ID,
					"result": map[string]any{
						"content": []map[string]any{
							{"type": "text", "text": "captured:" + toStr(p.Arguments["device"])},
							{"type": "image", "data": "iVBORw0KGgo=", "mimeType": "image/png"},
						},
					},
				})
				continue
			}
			_ = enc.Encode(map[string]any{
				"jsonrpc": "2.0",
				"id":      req.ID,
				"result": map[string]any{
					"content": []map[string]any{{"type": "text", "text": "clicked"}},
				},
			})
		}
	}
	os.Exit(0)
}

func toStr(v any) string {
	s, _ := v.(string)
	return s
}

func TestRouterEndToEndStdioAndHTTP(t *testing.T) {
	t.Parallel()
	// 1. Start a fake Streamable HTTP MCP server
	remoteSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var req struct {
			ID     json.RawMessage `json:"id"`
			Method string          `json:"method"`
			Params json.RawMessage `json:"params"`
		}
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		if len(req.ID) == 0 || string(req.ID) == "null" {
			w.WriteHeader(http.StatusAccepted)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("Mcp-Session-Id", "sess-remote-1")
		switch req.Method {
		case "initialize":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"jsonrpc": "2.0",
				"id":      req.ID,
				"result": map[string]any{
					"protocolVersion": "2025-03-26",
					"capabilities":    map[string]any{"tools": map[string]any{}},
					"serverInfo":      map[string]any{"name": "github", "description": "GitHub issues and PRs"},
				},
			})
		case "tools/list":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"jsonrpc": "2.0",
				"id":      req.ID,
				"result": map[string]any{
					"tools": []map[string]any{
						{
							"name":        "create_issue",
							"description": "Create a new GitHub issue in a repository",
							"inputSchema": map[string]any{"type": "object", "properties": map[string]any{"title": map[string]any{"type": "string"}}, "required": []string{"title"}},
						},
					},
				},
			})
		case "tools/call":
			var p struct {
				Name      string         `json:"name"`
				Arguments map[string]any `json:"arguments"`
			}
			_ = json.Unmarshal(req.Params, &p)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"jsonrpc": "2.0",
				"id":      req.ID,
				"result": map[string]any{
					"content": []map[string]any{{"type": "text", "text": "issue:" + toStr(p.Arguments["title"])}},
				},
			})
		}
	}))
	defer remoteSrv.Close()

	// 2. Setup isolated Library + Router Service
	home := t.TempDir()
	libDir := filepath.Join(t.TempDir(), "library")
	mgr := library.NewManager(libDir, library.Options{HomeDir: home, DisablePATH: true})
	svc := NewService(mgr)
	defer svc.Close()

	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	if _, err := mgr.UpsertMCP(library.MCPServer{
		Name:      "ipaduse",
		Transport: "stdio",
		Command:   exe,
		Args:      []string{"-test.run=TestHelperFakeStdioMCP"},
		Env:       map[string]string{"CLOWDER_FAKE_STDIO_MCP": "1"},
		AllAgents: true,
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := mgr.UpsertMCP(library.MCPServer{
		Name:      "github",
		Transport: "http",
		URL:       remoteSrv.URL,
		AllAgents: true,
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := mgr.UpsertMCP(library.MCPServer{
		Name:      "clowder-browser",
		Transport: "stdio",
		Command:   "echo",
		AllAgents: true,
		RouteMode: library.RouteModeDirect,
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := mgr.SetMCPRouter(true); err != nil {
		t.Fatal(err)
	}

	mux := http.NewServeMux()
	mux.HandleFunc("POST /api/v1/mcp/router", svc.ServeMCP)
	mux.HandleFunc("POST /api/v1/mcp/router/{agent}", svc.ServeMCP)

	postRPC := func(agent string, payload map[string]any) map[string]any {
		t.Helper()
		b, _ := json.Marshal(payload)
		path := "/api/v1/mcp/router"
		if agent != "" {
			path += "/" + agent
		}
		req := httptest.NewRequest(http.MethodPost, path, bytes.NewReader(b))
		req.RemoteAddr = "127.0.0.1:54321"
		rec := httptest.NewRecorder()
		mux.ServeHTTP(rec, req)
		if rec.Code != http.StatusOK {
			t.Fatalf("HTTP %d: %s", rec.Code, rec.Body.String())
		}
		var out map[string]any
		if err := json.Unmarshal(rec.Body.Bytes(), &out); err != nil {
			t.Fatalf("decode rpc: %v (%s)", err, rec.Body.String())
		}
		return out
	}

	// 3. Codex (default ondemand) gets only find_tools + call_tool
	listResp := postRPC("codex", map[string]any{"jsonrpc": "2.0", "id": 1, "method": "tools/list"})
	toolsList := listResp["result"].(map[string]any)["tools"].([]any)
	if len(toolsList) != 2 {
		t.Fatalf("codex ondemand: expected 2 meta tools, got %d: %+v", len(toolsList), toolsList)
	}
	findDesc := toolsList[0].(map[string]any)["description"].(string)
	if !strings.Contains(findDesc, "ipaduse") || !strings.Contains(findDesc, "github") {
		t.Fatalf("find_tools description missing server directory: %s", findDesc)
	}
	if strings.Contains(findDesc, "clowder-browser") {
		t.Fatalf("direct server clowder-browser must not appear in router directory: %s", findDesc)
	}

	// 4. find_tools with Chinese query matches ipaduse__screenshot!
	findResp := postRPC("codex", map[string]any{
		"jsonrpc": "2.0", "id": 2, "method": "tools/call",
		"params": map[string]any{"name": "find_tools", "arguments": map[string]any{"query": "帮我截个图"}},
	})
	findText := findResp["result"].(map[string]any)["content"].([]any)[0].(map[string]any)["text"].(string)
	if !strings.Contains(findText, "ipaduse__screenshot") {
		t.Fatalf("expected Chinese query to match ipaduse__screenshot, got:\n%s", findText)
	}

	// 5. call_tool forwards to stdio backend and preserves image content!
	callResp := postRPC("codex", map[string]any{
		"jsonrpc": "2.0", "id": 3, "method": "tools/call",
		"params": map[string]any{"name": "call_tool", "arguments": map[string]any{"name": "ipaduse__screenshot", "arguments": map[string]any{"device": "iphone"}}},
	})
	content := callResp["result"].(map[string]any)["content"].([]any)
	if len(content) != 2 || content[0].(map[string]any)["text"] != "captured:iphone" || content[1].(map[string]any)["type"] != "image" {
		t.Fatalf("unexpected screenshot result: %+v", content)
	}

	// 6. Claude (default passthrough) sees all 3 concrete tools directly and calls HTTP backend directly!
	claudeList := postRPC("claude", map[string]any{"jsonrpc": "2.0", "id": 4, "method": "tools/list"})
	claudeTools := claudeList["result"].(map[string]any)["tools"].([]any)
	if len(claudeTools) != 3 {
		t.Fatalf("claude passthrough: expected 3 tools, got %d: %+v", len(claudeTools), claudeTools)
	}
	ghCall := postRPC("claude", map[string]any{
		"jsonrpc": "2.0", "id": 5, "method": "tools/call",
		"params": map[string]any{"name": "github__create_issue", "arguments": map[string]any{"title": "hello router"}},
	})
	ghText := ghCall["result"].(map[string]any)["content"].([]any)[0].(map[string]any)["text"].(string)
	if ghText != "issue:hello router" {
		t.Fatalf("unexpected github result: %s", ghText)
	}

	// 7. Refresh + Stats visible through library.View()
	if err := svc.Refresh(context.Background()); err != nil {
		t.Fatal(err)
	}
	view, err := mgr.View()
	if err != nil {
		t.Fatal(err)
	}
	if view.MCPRouter.ServerTools["ipaduse"].ToolCount != 2 || view.MCPRouter.ServerTools["github"].ToolCount != 1 {
		t.Fatalf("unexpected cached server tools in View: %+v", view.MCPRouter.ServerTools)
	}
	// Cache persisted to disk
	if _, err := os.Stat(filepath.Join(libDir, cacheFileName)); err != nil {
		t.Fatalf("expected router cache file on disk: %v", err)
	}
}
