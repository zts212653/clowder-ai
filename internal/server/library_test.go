package server

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	goruntime "runtime"
	"strings"
	"sync"
	"testing"

	"github.com/meow-club/clowder-ai-air/internal/i18n"
	"github.com/meow-club/clowder-ai-air/internal/library"
	"github.com/meow-club/clowder-ai-air/internal/procutil"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func TestLibraryHTTPWorkflow(t *testing.T) {
	t.Parallel()
	st, err := store.Open(":memory:")
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()

	home := t.TempDir()
	_ = os.MkdirAll(filepath.Join(home, ".codex"), 0o755)
	_ = os.MkdirAll(filepath.Join(home, ".claude"), 0o755)

	mgr := library.NewManager(filepath.Join(home, ".clowder-l", "library"), library.Options{
		HomeDir:     home,
		DisablePATH: true,
	})
	srv := New(st, nil, runtime.NewDefaultRegistry())
	srv.SetLibraryManager(mgr)
	defer srv.Close()

	doReq := func(method, path string, body any) *httptest.ResponseRecorder {
		var buf bytes.Buffer
		if body != nil {
			_ = json.NewEncoder(&buf).Encode(body)
		}
		req := httptest.NewRequest(method, path, &buf)
		if body != nil {
			req.Header.Set("Content-Type", "application/json")
		}
		rec := httptest.NewRecorder()
		srv.Handler().ServeHTTP(rec, req)
		return rec
	}

	// 1. GET /api/v1/library
	rec := doReq(http.MethodGet, "/api/v1/library", nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("GET library: %d %s", rec.Code, rec.Body.String())
	}

	// 2. Enable codex instructions + create second set
	rec = doReq(http.MethodPut, "/api/v1/library/instructions/agents", map[string]any{"agents": []string{"codex"}})
	if rec.Code != http.StatusOK {
		t.Fatalf("PUT instr agents: %d %s", rec.Code, rec.Body.String())
	}
	rec = doReq(http.MethodPost, "/api/v1/library/instructions/sets", map[string]any{
		"name": "测试集",
		"text": "Hello from HTTP test",
	})
	if rec.Code != http.StatusCreated {
		t.Fatalf("POST instr set: %d %s", rec.Code, rec.Body.String())
	}

	// 3. Upsert MCP server
	rec = doReq(http.MethodPost, "/api/v1/library/mcp", map[string]any{
		"name":      "demo-mcp",
		"transport": "stdio",
		"command":   "echo",
		"args":      []string{"ok"},
		"agents":    []string{"claude", "codex"},
	})
	if rec.Code != http.StatusOK {
		t.Fatalf("POST mcp: %d %s", rec.Code, rec.Body.String())
	}

	// 4. Import local skill
	skillSrc := filepath.Join(t.TempDir(), "http-skill")
	_ = os.MkdirAll(skillSrc, 0o755)
	_ = os.WriteFile(filepath.Join(skillSrc, "SKILL.md"), []byte("---\nname: http-skill\ndescription: hi\n---\nBody"), 0o644)
	rec = doReq(http.MethodPost, "/api/v1/library/skills/import", map[string]any{
		"source": skillSrc,
		"agents": []string{"claude"},
	})
	if rec.Code != http.StatusCreated {
		t.Fatalf("POST skills/import: %d %s", rec.Code, rec.Body.String())
	}

	// 5. Read skill content
	rec = doReq(http.MethodGet, "/api/v1/library/skills/http-skill/content", nil)
	if rec.Code != http.StatusOK || !bytes.Contains(rec.Body.Bytes(), []byte("Body")) {
		t.Fatalf("GET skill content: %d %s", rec.Code, rec.Body.String())
	}

	// 6. Sync explicitly
	rec = doReq(http.MethodPost, "/api/v1/library/sync", nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("POST sync: %d %s", rec.Code, rec.Body.String())
	}

	// 7. Delete a built-in instruction set and restore it via preset endpoint
	rec = doReq(http.MethodDelete, "/api/v1/library/instructions/sets/"+library.UserProfileSetID, nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("DELETE user-profile: %d %s", rec.Code, rec.Body.String())
	}
	rec = doReq(http.MethodPost, "/api/v1/library/instructions/presets/"+library.UserProfileSetID+"/restore", nil)
	if rec.Code != http.StatusOK || !bytes.Contains(rec.Body.Bytes(), []byte("用户画像")) {
		t.Fatalf("POST restore user-profile: %d %s", rec.Code, rec.Body.String())
	}
	rec = doReq(http.MethodPost, "/api/v1/library/instructions/presets/unknown-preset/restore", nil)
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 for unknown preset, got %d %s", rec.Code, rec.Body.String())
	}

	// 8. MCP Router HTTP endpoints: toggle on, switch per-server route, switch per-agent mode, reset, MCP initialize
	rec = doReq(http.MethodPut, "/api/v1/library/mcp/router", map[string]any{"enabled": true})
	if rec.Code != http.StatusOK || !bytes.Contains(rec.Body.Bytes(), []byte(`"enabled":true`)) {
		t.Fatalf("PUT library/mcp/router: %d %s", rec.Code, rec.Body.String())
	}
	rec = doReq(http.MethodPut, "/api/v1/library/mcp/demo-mcp/route", map[string]any{"routeMode": "direct"})
	if rec.Code != http.StatusOK || !bytes.Contains(rec.Body.Bytes(), []byte(`"routeMode":"direct"`)) {
		t.Fatalf("PUT library/mcp/demo-mcp/route: %d %s", rec.Code, rec.Body.String())
	}
	rec = doReq(http.MethodPut, "/api/v1/library/mcp/router/agents/claude", map[string]any{"mode": "direct"})
	if rec.Code != http.StatusOK || !bytes.Contains(rec.Body.Bytes(), []byte(`"claude":"direct"`)) {
		t.Fatalf("PUT library/mcp/router/agents/claude: %d %s", rec.Code, rec.Body.String())
	}
	rec = doReq(http.MethodPost, "/api/v1/library/mcp/router/agents/reset", nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("POST library/mcp/router/agents/reset: %d %s", rec.Code, rec.Body.String())
	}
	mcpReq := httptest.NewRequest(http.MethodPost, "http://127.0.0.1:3030/api/v1/mcp/router/codex", bytes.NewReader([]byte(`{"jsonrpc":"2.0","id":1,"method":"initialize"}`)))
	mcpReq.RemoteAddr = "127.0.0.1:43210"
	mcpRec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(mcpRec, mcpReq)
	if mcpRec.Code != http.StatusOK || !bytes.Contains(mcpRec.Body.Bytes(), []byte(`"clowder-router"`)) {
		t.Fatalf("POST /api/v1/mcp/router/codex initialize: %d %s", mcpRec.Code, mcpRec.Body.String())
	}
}

func TestLibraryDetectionBeforeInjection(t *testing.T) {
	t.Parallel()
	s := &Server{}
	s.syncNewLibraryTargets()
	if s.libraryState.mgr != nil {
		t.Fatal("detection created a default library")
	}
}

func TestLibraryBuiltinTemplatesFollowInstanceLocale(t *testing.T) {
	t.Parallel()
	st, err := store.Open(":memory:")
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	if err := st.SetLocalePref(context.Background(), i18n.PrefEn); err != nil {
		t.Fatal(err)
	}

	home := t.TempDir()
	mgr := library.NewManager(filepath.Join(home, ".clowder-l", "library"), library.Options{
		HomeDir:     home,
		DisablePATH: true,
	})
	srv := New(st, nil, runtime.NewDefaultRegistry())
	srv.SetLibraryManager(mgr)
	defer srv.Close()

	req := httptest.NewRequest(http.MethodGet, "/api/v1/library", nil)
	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("GET library: %d %s", rec.Code, rec.Body.String())
	}
	var view library.View
	if err := json.Unmarshal(rec.Body.Bytes(), &view); err != nil {
		t.Fatal(err)
	}
	sets := map[string]library.InstrSetView{}
	for _, s := range view.InstrSets {
		sets[s.ID] = s
	}
	if sets[library.UserProfileSetID].Name != "User Profile" || !strings.Contains(sets[library.UserProfileSetID].Text, "# User Profile") {
		t.Fatalf("fresh english library should expose english user-profile: %+v", sets[library.UserProfileSetID])
	}
}

func TestLibrarySkillConflictAndReplaceHTTP(t *testing.T) {
	t.Parallel()
	st, err := store.Open(":memory:")
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()

	home := t.TempDir()
	_ = os.MkdirAll(filepath.Join(home, ".claude"), 0o755)
	_ = os.MkdirAll(filepath.Join(home, ".codex"), 0o755)
	unmanaged := filepath.Join(home, ".claude", "skills", "dup-http")
	_ = os.MkdirAll(unmanaged, 0o755)
	_ = os.WriteFile(filepath.Join(unmanaged, "SKILL.md"), []byte("---\nname: dup-http\ndescription: user\n---\n"), 0o644)

	mgr := library.NewManager(filepath.Join(home, ".clowder-l", "library"), library.Options{
		HomeDir:     home,
		DisablePATH: true,
	})
	srv := New(st, nil, runtime.NewDefaultRegistry())
	srv.SetLibraryManager(mgr)
	defer srv.Close()

	doReq := func(method, path string, body any) *httptest.ResponseRecorder {
		var buf bytes.Buffer
		if body != nil {
			_ = json.NewEncoder(&buf).Encode(body)
		}
		req := httptest.NewRequest(method, path, &buf)
		if body != nil {
			req.Header.Set("Content-Type", "application/json")
		}
		rec := httptest.NewRecorder()
		srv.Handler().ServeHTTP(rec, req)
		return rec
	}

	src := filepath.Join(t.TempDir(), "dup-http")
	_ = os.MkdirAll(src, 0o755)
	_ = os.WriteFile(filepath.Join(src, "SKILL.md"), []byte("---\nname: dup-http\ndescription: v1\n---\n"), 0o644)

	// 1. Initial import hits unmanaged conflict in claude -> returns structured problem.
	rec := doReq(http.MethodPost, "/api/v1/library/skills/import", map[string]any{
		"source": src,
		"agents": []string{"claude"},
	})
	if rec.Code != http.StatusCreated {
		t.Fatalf("POST import: %d %s", rec.Code, rec.Body.String())
	}
	if !bytes.Contains(rec.Body.Bytes(), []byte(`"code":"skill_unmanaged"`)) {
		t.Fatalf("expected skill_unmanaged problem code, got %s", rec.Body.String())
	}

	// 2. Duplicate import returns 409 skill_exists with existing list.
	rec = doReq(http.MethodPost, "/api/v1/library/skills/import", map[string]any{
		"source":    src,
		"allAgents": true,
	})
	if rec.Code != http.StatusConflict {
		t.Fatalf("expected 409 for duplicate import, got %d %s", rec.Code, rec.Body.String())
	}
	if !bytes.Contains(rec.Body.Bytes(), []byte(`"code":"skill_exists"`)) || !bytes.Contains(rec.Body.Bytes(), []byte(`"dup-http"`)) {
		t.Fatalf("unexpected 409 payload: %s", rec.Body.String())
	}

	// 3. Authorized replace returns 201 and keeps claude-only scope.
	rec = doReq(http.MethodPost, "/api/v1/library/skills/import", map[string]any{
		"source":       src,
		"allAgents":    true,
		"replaceNames": []string{"dup-http"},
	})
	if rec.Code != http.StatusCreated {
		t.Fatalf("expected 201 for authorized replace, got %d %s", rec.Code, rec.Body.String())
	}

	// 4. Takeover resolves the claude unmanaged conflict and returns backups.
	rec = doReq(http.MethodPost, "/api/v1/library/skills/dup-http/takeover", map[string]any{
		"agents": []string{"claude"},
	})
	if rec.Code != http.StatusOK {
		t.Fatalf("POST takeover: %d %s", rec.Code, rec.Body.String())
	}
	var payload struct {
		Backups []library.SkillBackup `json:"backups"`
		View    library.View          `json:"view"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &payload); err != nil {
		t.Fatal(err)
	}
	if len(payload.Backups) != 1 || payload.Backups[0].Agent != "claude" {
		t.Fatalf("unexpected backups: %+v", payload.Backups)
	}
	if len(payload.View.Problems) != 0 {
		t.Fatalf("expected problems cleared after takeover, got %+v", payload.View.Problems)
	}
}

func TestLibraryMCPValidationHTTP(t *testing.T) {
	t.Parallel()
	st, err := store.Open(":memory:")
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()

	home := t.TempDir()
	mgr := library.NewManager(filepath.Join(home, ".clowder-l", "library"), library.Options{
		HomeDir:     home,
		DisablePATH: true,
	})
	srv := New(st, nil, runtime.NewDefaultRegistry())
	srv.SetLibraryManager(mgr)
	defer srv.Close()

	doReq := func(method, path string, body any) *httptest.ResponseRecorder {
		var buf bytes.Buffer
		if body != nil {
			_ = json.NewEncoder(&buf).Encode(body)
		}
		req := httptest.NewRequest(method, path, &buf)
		if body != nil {
			req.Header.Set("Content-Type", "application/json")
		}
		rec := httptest.NewRecorder()
		srv.Handler().ServeHTTP(rec, req)
		return rec
	}

	// 1. Invalid URL returns 400 and mentions url.
	rec := doReq(http.MethodPost, "/api/v1/library/mcp", map[string]any{
		"name":      "probe-mcp",
		"transport": "http",
		"url":       "not a url",
		"agents":    []string{},
		"allAgents": false,
	})
	if rec.Code != http.StatusBadRequest || !strings.Contains(strings.ToLower(rec.Body.String()), "url") {
		t.Fatalf("expected 400 mentioning url, got %d %s", rec.Code, rec.Body.String())
	}

	// 2. Unknown transport returns 400 and mentions transport (POST and PUT).
	for _, tc := range []struct {
		method string
		path   string
	}{
		{http.MethodPost, "/api/v1/library/mcp"},
		{http.MethodPut, "/api/v1/library/mcp/probe-mcp"},
	} {
		rec = doReq(tc.method, tc.path, map[string]any{
			"name":      "probe-mcp",
			"transport": "weird",
			"url":       "https://example.com/mcp",
		})
		if rec.Code != http.StatusBadRequest || !strings.Contains(strings.ToLower(rec.Body.String()), "transport") {
			t.Fatalf("%s %s expected 400 mentioning transport, got %d %s", tc.method, tc.path, rec.Code, rec.Body.String())
		}
	}

	// 3. Invalid requests must not persist into GET /api/v1/library.
	rec = doReq(http.MethodGet, "/api/v1/library", nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("GET library: %d %s", rec.Code, rec.Body.String())
	}
	var view library.View
	if err := json.Unmarshal(rec.Body.Bytes(), &view); err != nil {
		t.Fatal(err)
	}
	if len(view.MCP) != 0 {
		t.Fatalf("expected 0 persisted MCP servers after invalid requests, got %+v", view.MCP)
	}

	// 4. Empty transport retains inference compatibility for valid remote URL and stdio command.
	rec = doReq(http.MethodPost, "/api/v1/library/mcp", map[string]any{
		"name": "inferred-remote",
		"url":  "https://mcp.example.com/v1",
	})
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), `"transport":"http"`) {
		t.Fatalf("expected inferred http MCP to succeed, got %d %s", rec.Code, rec.Body.String())
	}
	rec = doReq(http.MethodPost, "/api/v1/library/mcp", map[string]any{
		"name":      "valid-sse",
		"transport": "sse",
		"url":       "http://127.0.0.1:8080/sse",
	})
	if rec.Code != http.StatusOK {
		t.Fatalf("expected valid sse MCP to succeed, got %d %s", rec.Code, rec.Body.String())
	}
}

func TestLibrarySkillImportInvalidNameHTTP(t *testing.T) {
	t.Parallel()
	st, err := store.Open(":memory:")
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()

	home := t.TempDir()
	mgr := library.NewManager(filepath.Join(home, ".clowder-l", "library"), library.Options{
		HomeDir:     home,
		DisablePATH: true,
	})
	srv := New(st, nil, runtime.NewDefaultRegistry())
	srv.SetLibraryManager(mgr)
	defer srv.Close()

	postImport := func(source string) (int, string) {
		var buf bytes.Buffer
		_ = json.NewEncoder(&buf).Encode(map[string]any{
			"source":    source,
			"agents":    []string{},
			"allAgents": false,
		})
		req := httptest.NewRequest(http.MethodPost, "/api/v1/library/skills/import", &buf)
		req.Header.Set("Content-Type", "application/json")
		rec := httptest.NewRecorder()
		srv.Handler().ServeHTTP(rec, req)
		var payload struct {
			Error string `json:"error"`
		}
		_ = json.Unmarshal(rec.Body.Bytes(), &payload)
		return rec.Code, payload.Error
	}

	// 1. Single skill with Chinese SKILL.md name -> 400 with field, original name, and allowed charset.
	chineseSrc := filepath.Join(t.TempDir(), "ascii-folder")
	if err := os.MkdirAll(chineseSrc, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(chineseSrc, "SKILL.md"), []byte("---\nname: 中文技能名\ndescription: ascii desc\n---\n# Body\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	code, errMsg := postImport(chineseSrc)
	if code != http.StatusBadRequest {
		t.Fatalf("expected 400 for Chinese SKILL.md name, got %d (%q)", code, errMsg)
	}
	for _, want := range []string{`SKILL.md "name"`, `"中文技能名"`, "ASCII letter or digit", "1-64 chars"} {
		if !strings.Contains(errMsg, want) {
			t.Errorf("400 error %q missing %q", errMsg, want)
		}
	}
	if strings.Contains(errMsg, "no valid skills could be imported") {
		t.Errorf("400 error %q should not be generic no valid skills message", errMsg)
	}

	// 2. Single skill with emoji SKILL.md name -> 400 with field and raw emoji name.
	emojiSrc := filepath.Join(t.TempDir(), "emoji-folder")
	if err := os.MkdirAll(emojiSrc, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(emojiSrc, "SKILL.md"), []byte("---\nname: 🚀🔥\ndescription: emoji desc\n---\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	code, errMsg = postImport(emojiSrc)
	if code != http.StatusBadRequest {
		t.Fatalf("expected 400 for emoji SKILL.md name, got %d (%q)", code, errMsg)
	}
	for _, want := range []string{`SKILL.md "name"`, `"🚀🔥"`, "ASCII letter or digit"} {
		if !strings.Contains(errMsg, want) {
			t.Errorf("400 error %q missing %q", errMsg, want)
		}
	}

	// 3. Single skill with symbol-only directory name and no frontmatter name -> 400 mentioning directory name.
	symSrc := filepath.Join(t.TempDir(), "---")
	if err := os.MkdirAll(symSrc, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(symSrc, "SKILL.md"), []byte("# No frontmatter\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	code, errMsg = postImport(symSrc)
	if code != http.StatusBadRequest {
		t.Fatalf("expected 400 for symbol-only dir name, got %d (%q)", code, errMsg)
	}
	for _, want := range []string{"directory name", `"---"`, "ASCII letter or digit"} {
		if !strings.Contains(errMsg, want) {
			t.Errorf("400 error %q missing %q", errMsg, want)
		}
	}

	// 4. Multi-skill directory where all subdirs are invalid -> 400 listing rejected names and rules.
	batchSrc := filepath.Join(t.TempDir(), "batch-invalid")
	for _, sub := range []string{"中文技能", "🎯"} {
		dir := filepath.Join(batchSrc, sub)
		if err := os.MkdirAll(dir, 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(dir, "SKILL.md"), []byte("# Body\n"), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	code, errMsg = postImport(batchSrc)
	if code != http.StatusBadRequest {
		t.Fatalf("expected 400 for all-invalid multi-skill dir, got %d (%q)", code, errMsg)
	}
	for _, want := range []string{"directory name", `"中文技能"`, `"🎯"`, "ASCII letter or digit", "1-64 chars"} {
		if !strings.Contains(errMsg, want) {
			t.Errorf("400 error %q missing %q", errMsg, want)
		}
	}

	// 5. Control: changing only SKILL.md name to valid ASCII imports cleanly (201).
	if err := os.WriteFile(filepath.Join(chineseSrc, "SKILL.md"), []byte("---\nname: ascii-name\ndescription: 中文描述 🚀\n---\n# Body\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	code, errMsg = postImport(chineseSrc)
	if code != http.StatusCreated {
		t.Fatalf("expected 201 for valid ASCII name, got %d (%q)", code, errMsg)
	}
}

func TestGetLibraryConcurrentHTTP(t *testing.T) {
	t.Parallel()
	st, err := store.Open(":memory:")
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()

	home := t.TempDir()
	if err := os.MkdirAll(filepath.Join(home, ".claude"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(home, ".claude.json"), []byte(`{"mcpServers":{"ext-demo":{"command":"demo"}}}`), 0o644); err != nil {
		t.Fatal(err)
	}
	mgr := library.NewManager(filepath.Join(home, ".clowder-l", "library"), library.Options{
		HomeDir:     home,
		DisablePATH: true,
	})
	srv := New(st, nil, runtime.NewDefaultRegistry())
	srv.SetLibraryManager(mgr)
	defer srv.Close()

	handler := srv.Handler()
	const workers = 16
	const rounds = 8
	var wg sync.WaitGroup
	errCh := make(chan error, workers)
	for i := 0; i < workers; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for j := 0; j < rounds; j++ {
				req := httptest.NewRequest(http.MethodGet, "/api/v1/library", nil)
				rec := httptest.NewRecorder()
				handler.ServeHTTP(rec, req)
				if rec.Code != http.StatusOK {
					errCh <- http.ErrHandlerTimeout
					return
				}
				var view library.View
				if err := json.Unmarshal(rec.Body.Bytes(), &view); err != nil {
					errCh <- err
					return
				}
				if len(view.Targets) == 0 || len(view.DiscoveredMCP) == 0 {
					errCh <- os.ErrNotExist
					return
				}
			}
		}()
	}
	wg.Wait()
	close(errCh)
	for err := range errCh {
		t.Fatalf("concurrent GET /api/v1/library failed: %v", err)
	}
}

func TestLibraryProjectsHTTPPathDedupAndDelete(t *testing.T) {
	t.Parallel()
	st, err := store.Open(":memory:")
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()

	home := t.TempDir()
	projDir := filepath.Join(home, "CaseProj")
	if err := os.MkdirAll(projDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(home, ".claude"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(home, ".codex"), 0o755); err != nil {
		t.Fatal(err)
	}

	mgr := library.NewManager(filepath.Join(home, ".clowder-l", "library"), library.Options{
		HomeDir:     home,
		DisablePATH: true,
	})
	srv := New(st, nil, runtime.NewDefaultRegistry())
	srv.SetLibraryManager(mgr)
	defer srv.Close()

	doReq := func(method, path string, body any) *httptest.ResponseRecorder {
		var buf bytes.Buffer
		if body != nil {
			_ = json.NewEncoder(&buf).Encode(body)
		}
		req := httptest.NewRequest(method, path, &buf)
		if body != nil {
			req.Header.Set("Content-Type", "application/json")
		}
		rec := httptest.NewRecorder()
		srv.Handler().ServeHTTP(rec, req)
		return rec
	}

	// Seed a skill & MCP server for project override calls.
	skillSrc := filepath.Join(t.TempDir(), "proj-http-skill")
	if err := os.MkdirAll(skillSrc, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(skillSrc, "SKILL.md"), []byte("---\nname: proj-http-skill\ndescription: hi\n---\nBody"), 0o644); err != nil {
		t.Fatal(err)
	}
	if rec := doReq(http.MethodPost, "/api/v1/library/skills/import", map[string]any{
		"source": skillSrc,
		"agents": []string{"claude"},
	}); rec.Code != http.StatusCreated {
		t.Fatalf("import skill: %d %s", rec.Code, rec.Body.String())
	}
	if rec := doReq(http.MethodPost, "/api/v1/library/mcp", map[string]any{
		"name":      "proj-http-mcp",
		"transport": "stdio",
		"command":   "echo",
		"agents":    []string{"claude"},
	}); rec.Code != http.StatusOK {
		t.Fatalf("upsert mcp: %d %s", rec.Code, rec.Body.String())
	}

	// On Windows test case + slash variants directly (issue #235); on POSIX test cleaned path variants.
	altDir := projDir + string(filepath.Separator)
	altDir2 := filepath.Join(projDir, "sub", "..")
	if goruntime.GOOS == "windows" {
		altDir = strings.ToLower(projDir)
		altDir2 = strings.ToUpper(filepath.ToSlash(projDir))
	}

	// Register twice with equivalent paths -> must keep a single project entry.
	if rec := doReq(http.MethodPost, "/api/v1/library/projects", map[string]any{"dir": projDir}); rec.Code != http.StatusOK {
		t.Fatalf("POST project primary: %d %s", rec.Code, rec.Body.String())
	}
	if rec := doReq(http.MethodPost, "/api/v1/library/projects", map[string]any{"dir": altDir}); rec.Code != http.StatusOK {
		t.Fatalf("POST project alt: %d %s", rec.Code, rec.Body.String())
	}

	// Project mutations using path variants must target the same entry.
	if rec := doReq(http.MethodPut, "/api/v1/library/projects/instructions", map[string]any{
		"dir":    altDir,
		"instr":  "HTTP rule",
		"agents": []string{"codex"},
	}); rec.Code != http.StatusOK {
		t.Fatalf("PUT project instr: %d %s", rec.Code, rec.Body.String())
	}
	if rec := doReq(http.MethodPut, "/api/v1/library/projects/skills", map[string]any{
		"dir":    altDir2,
		"skill":  "proj-http-skill",
		"agents": []string{"claude"},
	}); rec.Code != http.StatusOK {
		t.Fatalf("PUT project skill: %d %s", rec.Code, rec.Body.String())
	}
	if rec := doReq(http.MethodPut, "/api/v1/library/projects/mcp", map[string]any{
		"dir":    altDir,
		"server": "proj-http-mcp",
		"agents": []string{"claude"},
	}); rec.Code != http.StatusOK {
		t.Fatalf("PUT project mcp: %d %s", rec.Code, rec.Body.String())
	}

	rec := doReq(http.MethodGet, "/api/v1/library", nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("GET library: %d %s", rec.Code, rec.Body.String())
	}
	var view library.View
	if err := json.Unmarshal(rec.Body.Bytes(), &view); err != nil {
		t.Fatal(err)
	}
	if len(view.Projects) != 1 {
		t.Fatalf("expected 1 project in view, got %d: %+v", len(view.Projects), view.Projects)
	}
	wantDir := procutil.CanonicalPath(projDir)
	if view.Projects[0].Dir != wantDir {
		t.Fatalf("expected canonical dir %q, got %q", wantDir, view.Projects[0].Dir)
	}
	if view.Projects[0].Instr != "HTTP rule" || len(view.Projects[0].Skills["proj-http-skill"]) != 1 || len(view.Projects[0].Servers["proj-http-mcp"]) != 1 {
		t.Fatalf("unexpected merged project view: %+v", view.Projects[0])
	}

	// Delete using the alternate variant via query parameter -> must succeed (200) and leave 0 projects.
	delPath := "/api/v1/library/projects?dir=" + url.QueryEscape(altDir)
	if rec := doReq(http.MethodDelete, delPath, nil); rec.Code != http.StatusOK {
		t.Fatalf("DELETE project (%q): %d %s", altDir, rec.Code, rec.Body.String())
	}

	rec = doReq(http.MethodGet, "/api/v1/library", nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("GET library after delete: %d %s", rec.Code, rec.Body.String())
	}
	view = library.View{}
	if err := json.Unmarshal(rec.Body.Bytes(), &view); err != nil {
		t.Fatal(err)
	}
	if len(view.Projects) != 0 {
		t.Fatalf("expected 0 projects after delete, got %+v", view.Projects)
	}
}

func TestLibraryMCPUnmanagedConflictAndDeleteHTTP(t *testing.T) {
	t.Parallel()
	st, err := store.Open(":memory:")
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()

	home := t.TempDir()
	if err := os.MkdirAll(filepath.Join(home, ".claude"), 0o755); err != nil {
		t.Fatal(err)
	}
	claudePath := filepath.Join(home, ".claude.json")
	orig := `{"mcpServers":{"github":{"type":"stdio","command":"docker","args":["run","ghcr.io/github/github-mcp-server"],"env":{"GITHUB_PERSONAL_ACCESS_TOKEN":"ghp_my_real_token"}}}}` + "\n"
	if err := os.WriteFile(claudePath, []byte(orig), 0o600); err != nil {
		t.Fatal(err)
	}

	mgr := library.NewManager(filepath.Join(home, ".clowder-l", "library"), library.Options{
		HomeDir:     home,
		DisablePATH: true,
	})
	srv := New(st, nil, runtime.NewDefaultRegistry())
	srv.SetLibraryManager(mgr)
	defer srv.Close()

	doReq := func(method, path string, body any) *httptest.ResponseRecorder {
		var buf bytes.Buffer
		if body != nil {
			_ = json.NewEncoder(&buf).Encode(body)
		}
		req := httptest.NewRequest(method, path, &buf)
		if body != nil {
			req.Header.Set("Content-Type", "application/json")
		}
		rec := httptest.NewRecorder()
		srv.Handler().ServeHTTP(rec, req)
		return rec
	}

	// 1. GET /api/v1/library surfaces github as discovered (unmanaged).
	rec := doReq(http.MethodGet, "/api/v1/library", nil)
	if rec.Code != http.StatusOK || !bytes.Contains(rec.Body.Bytes(), []byte(`"name":"github"`)) {
		t.Fatalf("GET library expected discovered github: %d %s", rec.Code, rec.Body.String())
	}

	// 2. POST /api/v1/library/mcp with same name targeting claude -> reports mcp_unmanaged, leaves file untouched.
	rec = doReq(http.MethodPost, "/api/v1/library/mcp", map[string]any{
		"name":      "github",
		"transport": "stdio",
		"command":   "npx",
		"args":      []string{"-y", "other-server"},
		"agents":    []string{"claude"},
	})
	if rec.Code != http.StatusOK {
		t.Fatalf("POST mcp: %d %s", rec.Code, rec.Body.String())
	}
	if !bytes.Contains(rec.Body.Bytes(), []byte(`"code":"mcp_unmanaged"`)) {
		t.Fatalf("expected structured mcp_unmanaged problem in response: %s", rec.Body.String())
	}
	afterPost, err := os.ReadFile(claudePath)
	if err != nil {
		t.Fatal(err)
	}
	if string(afterPost) != orig {
		t.Fatalf("unmanaged ~/.claude.json was modified by POST /api/v1/library/mcp:\n%s", string(afterPost))
	}

	// 3. DELETE /api/v1/library/mcp/github -> removes library item without deleting user's unmanaged entry.
	rec = doReq(http.MethodDelete, "/api/v1/library/mcp/github", nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("DELETE mcp: %d %s", rec.Code, rec.Body.String())
	}
	afterDelete, err := os.ReadFile(claudePath)
	if err != nil {
		t.Fatal(err)
	}
	if string(afterDelete) != orig {
		t.Fatalf("unmanaged ~/.claude.json was deleted/modified by DELETE /api/v1/library/mcp/github:\n%s", string(afterDelete))
	}
}
