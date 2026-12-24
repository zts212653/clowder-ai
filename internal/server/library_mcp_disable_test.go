package server

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"

	"github.com/meow-club/clowder-ai-air/internal/library"
)

func TestHandleDisableExternalMCPStatusCodes(t *testing.T) {
	home := t.TempDir()
	if err := os.MkdirAll(filepath.Join(home, ".claude"), 0o755); err != nil {
		t.Fatal(err)
	}
	libDir := filepath.Join(home, ".clowder-l", "library")
	mgr := library.NewManager(libDir, library.Options{HomeDir: home, DisablePATH: true})
	if _, err := mgr.UpsertMCP(library.MCPServer{
		Name:      "foo-memory",
		Disabled:  true,
		Transport: "stdio",
		Command:   "node",
	}); err != nil {
		t.Fatal(err)
	}
	claudePath := filepath.Join(home, ".claude.json")
	if err := os.WriteFile(claudePath, []byte(`{"mcpServers":{"foo-memory":{"command":"node"}}}`), 0o600); err != nil {
		t.Fatal(err)
	}

	srv := &Server{}
	srv.libraryState.mgr = mgr
	srv.mux = http.NewServeMux()
	srv.mux.HandleFunc("POST /api/v1/library/mcp/external/{name}/disable", srv.handleDisableExternalMCP)

	post := func(name, agentID, fp string) *httptest.ResponseRecorder {
		body, _ := json.Marshal(map[string]string{"agentId": agentID, "fingerprint": fp})
		req := httptest.NewRequest(http.MethodPost, "/api/v1/library/mcp/external/"+name+"/disable", bytes.NewReader(body))
		rec := httptest.NewRecorder()
		srv.mux.ServeHTTP(rec, req)
		return rec
	}

	// 400: built-in MCP rejected.
	if rec := post("clowder-memory", "claude", "s_0"); rec.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 for built-in MCP, got %d: %s", rec.Code, rec.Body.String())
	}

	// 409: fingerprint mismatch returns structured external_conflict code.
	rec409 := post("foo-memory", "claude", "s_0000000000000000")
	if rec409.Code != http.StatusConflict {
		t.Fatalf("expected 409 for conflict, got %d: %s", rec409.Code, rec409.Body.String())
	}
	var errPayload map[string]any
	if err := json.Unmarshal(rec409.Body.Bytes(), &errPayload); err != nil {
		t.Fatal(err)
	}
	if errPayload["code"] != "external_conflict" {
		t.Fatalf("expected code=external_conflict, got %+v", errPayload)
	}

	// 200: matching fingerprint removes entry and returns backupPaths + verifications.
	view, err := mgr.View()
	if err != nil {
		t.Fatal(err)
	}
	var fp string
	for _, o := range view.McpObservations {
		if o.Name == "foo-memory" && len(o.Sources) > 0 {
			fp = o.Sources[0].Fingerprint
		}
	}
	if fp == "" {
		t.Fatalf("missing source fingerprint in view: %+v", view.McpObservations)
	}
	rec200 := post("foo-memory", "claude", fp)
	if rec200.Code != http.StatusOK {
		t.Fatalf("expected 200 on success, got %d: %s", rec200.Code, rec200.Body.String())
	}
}
