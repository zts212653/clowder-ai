package server

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/meow-club/clowder-ai-air/internal/library"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func TestGetLibraryMCPEndpointAndTakeoverCleanupHTTP(t *testing.T) {
	t.Parallel()
	st, err := store.Open(":memory:")
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()

	home := t.TempDir()
	libDir := filepath.Join(home, ".clowder-l", "library")
	mgr := library.NewManager(libDir, library.Options{HomeDir: home, DisablePATH: true})
	mgr.SetClowderBin(filepath.Join(home, "bin", "clowder.exe"))

	claudeCfg := `{
  "mcpServers": {
    "clowder-browser": {
      "type": "stdio",
      "command": "` + filepath.ToSlash(filepath.Join(home, "old", "clowder.exe")) + `",
      "args": ["mcp", "browser"]
    },
    "demo-ext": {
      "type": "stdio",
      "command": "npx",
      "args": ["-y", "demo-ext"],
      "env": { "API_KEY": "sk-real-secret-999" }
    }
  }
}`
	if err := os.WriteFile(filepath.Join(home, ".claude.json"), []byte(claudeCfg), 0o600); err != nil {
		t.Fatal(err)
	}

	srv := New(st, nil, runtime.NewDefaultRegistry())
	srv.SetLibraryManager(mgr)
	defer srv.Close()

	// 404 when missing
	req404 := httptest.NewRequest(http.MethodGet, "/api/v1/library/mcp/nope", nil)
	rec404 := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec404, req404)
	if rec404.Code != http.StatusNotFound {
		t.Fatalf("expected 404 for missing MCP, got %d: %s", rec404.Code, rec404.Body.String())
	}

	// Create an unmanaged MCP conflict problem via codex config + UpsertMCP so a real global problem exists.
	codexDir := filepath.Join(home, ".codex")
	if err := os.MkdirAll(codexDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(codexDir, "config.toml"), []byte("[mcp_servers.other-mcp]\ncommand = \"npx\"\nargs = [\"-y\", \"other\"]\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := mgr.UpsertMCP(library.MCPServer{
		Name:      "other-mcp",
		Transport: "stdio",
		Command:   "node",
		Args:      []string{"other.js"},
		Agents:    []string{"codex"},
	}); err != nil {
		t.Fatal(err)
	}
	viewBefore, err := mgr.View()
	if err != nil {
		t.Fatal(err)
	}
	if len(viewBefore.Problems) == 0 {
		t.Fatalf("expected preset unmanaged MCP problem before takeover/cleanup")
	}

	// Take over demo-ext via HTTP endpoint and verify unrelated problem survives in view.Problems.
	body := `{"sourceAgentId":"claude","agents":["claude"]}`
	reqTake := httptest.NewRequest(http.MethodPost, "/api/v1/library/mcp/discovered/demo-ext/takeover", strings.NewReader(body))
	reqTake.Header.Set("Content-Type", "application/json")
	recTake := httptest.NewRecorder()
	srv.Handler().ServeHTTP(recTake, reqTake)
	if recTake.Code != http.StatusOK {
		t.Fatalf("takeover failed: %d %s", recTake.Code, recTake.Body.String())
	}
	var takeResp struct {
		View library.View `json:"view"`
	}
	if err := json.Unmarshal(recTake.Body.Bytes(), &takeResp); err != nil {
		t.Fatalf("decode takeover response: %v", err)
	}
	if len(takeResp.View.Problems) != len(viewBefore.Problems) {
		t.Fatalf("HTTP takeover clobbered unrelated view.Problems: before=%+v after=%+v", viewBefore.Problems, takeResp.View.Problems)
	}

	// GET returns unredacted API_KEY.
	reqGet := httptest.NewRequest(http.MethodGet, "/api/v1/library/mcp/demo-ext", nil)
	recGet := httptest.NewRecorder()
	srv.Handler().ServeHTTP(recGet, reqGet)
	if recGet.Code != http.StatusOK {
		t.Fatalf("GET /api/v1/library/mcp/demo-ext failed: %d %s", recGet.Code, recGet.Body.String())
	}
	var got library.MCPServer
	if err := json.Unmarshal(recGet.Body.Bytes(), &got); err != nil {
		t.Fatalf("invalid JSON response: %v", err)
	}
	if got.Env["API_KEY"] != "sk-real-secret-999" {
		t.Fatalf("GET /api/v1/library/mcp/{name} should return unredacted secret, got %+v", got.Env)
	}

	// Cleanup built-in residual via HTTP endpoint and verify unrelated problem survives in view.Problems.
	reqClean := httptest.NewRequest(http.MethodPost, "/api/v1/library/mcp/residuals/clowder-browser/cleanup", nil)
	recClean := httptest.NewRecorder()
	srv.Handler().ServeHTTP(recClean, reqClean)
	if recClean.Code != http.StatusOK {
		t.Fatalf("cleanup failed: %d %s", recClean.Code, recClean.Body.String())
	}
	var cleanResp struct {
		View library.View `json:"view"`
	}
	if err := json.Unmarshal(recClean.Body.Bytes(), &cleanResp); err != nil {
		t.Fatalf("decode cleanup response: %v", err)
	}
	if len(cleanResp.View.Problems) != len(viewBefore.Problems) {
		t.Fatalf("HTTP cleanup clobbered unrelated view.Problems: before=%+v after=%+v", viewBefore.Problems, cleanResp.View.Problems)
	}
}
