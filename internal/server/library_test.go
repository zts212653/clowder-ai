package server

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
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
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func newLibraryTestServer(t *testing.T, cliDirs ...string) (*Server, *store.Store, *library.Manager, string) {
	t.Helper()
	srv, st, _, _ := newTestServer(t)
	home := t.TempDir()
	for _, d := range cliDirs {
		if err := os.MkdirAll(filepath.Join(home, d), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	mgr := library.NewManager(filepath.Join(home, ".clowder-l", "library"), library.Options{
		HomeDir:     home,
		DisablePATH: true,
	})
	srv.SetLibraryManager(mgr)
	return srv, st, mgr, home
}

func TestLibraryHTTPWorkflow(t *testing.T) {
	t.Parallel()
	srv, _, _, _ := newLibraryTestServer(t, ".codex", ".claude")
	h := srv.Handler()

	// 1. GET /api/v1/library & enable codex instructions + create second set
	if rec := doReq(t, h, http.MethodGet, "/api/v1/library", nil); rec.Code != http.StatusOK {
		t.Fatalf("GET library: %d %s", rec.Code, rec.Body.String())
	}
	if rec := doReq(t, h, http.MethodPut, "/api/v1/library/instructions/agents", map[string]any{"agents": []string{"codex"}}); rec.Code != http.StatusOK {
		t.Fatalf("PUT instr agents: %d %s", rec.Code, rec.Body.String())
	}
	if rec := doReq(t, h, http.MethodPost, "/api/v1/library/instructions/sets", map[string]any{"name": "测试集", "text": "Hello from HTTP test"}); rec.Code != http.StatusCreated {
		t.Fatalf("POST instr set: %d %s", rec.Code, rec.Body.String())
	}

	// 2. Upsert MCP server, import local skill, read skill content, sync
	if rec := doReq(t, h, http.MethodPost, "/api/v1/library/mcp", map[string]any{
		"name": "demo-mcp", "transport": "stdio", "command": "echo", "args": []string{"ok"}, "agents": []string{"claude", "codex"},
	}); rec.Code != http.StatusOK {
		t.Fatalf("POST mcp: %d %s", rec.Code, rec.Body.String())
	}
	skillSrc := filepath.Join(t.TempDir(), "http-skill")
	_ = os.MkdirAll(skillSrc, 0o755)
	_ = os.WriteFile(filepath.Join(skillSrc, "SKILL.md"), []byte("---\nname: http-skill\ndescription: hi\n---\nBody"), 0o644)
	if rec := doReq(t, h, http.MethodPost, "/api/v1/library/skills/import", map[string]any{"source": skillSrc, "agents": []string{"claude"}}); rec.Code != http.StatusCreated {
		t.Fatalf("POST skills/import: %d %s", rec.Code, rec.Body.String())
	}
	if rec := doReq(t, h, http.MethodGet, "/api/v1/library/skills/http-skill/content", nil); rec.Code != http.StatusOK || !bytes.Contains(rec.Body.Bytes(), []byte("Body")) {
		t.Fatalf("GET skill content: %d %s", rec.Code, rec.Body.String())
	}
	if rec := doReq(t, h, http.MethodPost, "/api/v1/library/sync", nil); rec.Code != http.StatusOK {
		t.Fatalf("POST sync: %d %s", rec.Code, rec.Body.String())
	}

	// 3. Delete built-in instruction set and restore via preset endpoint
	if rec := doReq(t, h, http.MethodDelete, "/api/v1/library/instructions/sets/"+library.UserProfileSetID, nil); rec.Code != http.StatusOK {
		t.Fatalf("DELETE user-profile: %d %s", rec.Code, rec.Body.String())
	}
	if rec := doReq(t, h, http.MethodPost, "/api/v1/library/instructions/presets/"+library.UserProfileSetID+"/restore", nil); rec.Code != http.StatusOK || !bytes.Contains(rec.Body.Bytes(), []byte("用户画像")) {
		t.Fatalf("POST restore user-profile: %d %s", rec.Code, rec.Body.String())
	}
	if rec := doReq(t, h, http.MethodPost, "/api/v1/library/instructions/presets/unknown-preset/restore", nil); rec.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 for unknown preset, got %d %s", rec.Code, rec.Body.String())
	}

	// 4. MCP Router HTTP endpoints: toggle, route, agent mode, reset, MCP initialize
	for _, tc := range []struct {
		method, path string
		body         any
		wantSub      string
	}{
		{http.MethodPut, "/api/v1/library/mcp/router", map[string]any{"enabled": true}, `"enabled":true`},
		{http.MethodPut, "/api/v1/library/mcp/demo-mcp/route", map[string]any{"routeMode": "direct"}, `"routeMode":"direct"`},
		{http.MethodPut, "/api/v1/library/mcp/router/agents/claude", map[string]any{"mode": "direct"}, `"claude":"direct"`},
		{http.MethodPost, "/api/v1/library/mcp/router/agents/reset", nil, ""},
	} {
		rec := doReq(t, h, tc.method, tc.path, tc.body)
		if rec.Code != http.StatusOK || (tc.wantSub != "" && !strings.Contains(rec.Body.String(), tc.wantSub)) {
			t.Fatalf("%s %s: %d %s", tc.method, tc.path, rec.Code, rec.Body.String())
		}
	}
	mcpRec := doReq(t, h, http.MethodPost, "/api/v1/mcp/router/codex", `{"jsonrpc":"2.0","id":1,"method":"initialize"}`, withLocal)
	if mcpRec.Code != http.StatusOK || !strings.Contains(mcpRec.Body.String(), `"clowder-router"`) {
		t.Fatalf("POST /api/v1/mcp/router/codex initialize: %d %s", mcpRec.Code, mcpRec.Body.String())
	}
}

func TestLibraryBuiltinTemplatesFollowInstanceLocale(t *testing.T) {
	t.Parallel()
	srv, st, _, _ := newLibraryTestServer(t)
	if err := st.SetLocalePref(context.Background(), i18n.PrefEn); err != nil {
		t.Fatal(err)
	}
	var view library.View
	mustJSON(t, doReq(t, srv.Handler(), http.MethodGet, "/api/v1/library", nil), http.StatusOK, &view)
	for _, s := range view.InstrSets {
		if s.ID == library.UserProfileSetID {
			if s.Name != "User Profile" || !strings.Contains(s.Text, "# User Profile") {
				t.Fatalf("fresh english library should expose english user-profile: %+v", s)
			}
			return
		}
	}
	t.Fatalf("missing user-profile set in %+v", view.InstrSets)
}

func TestLibrarySkillConflictAndReplaceHTTP(t *testing.T) {
	t.Parallel()
	srv, _, _, home := newLibraryTestServer(t, ".claude", ".codex")
	h := srv.Handler()

	unmanaged := filepath.Join(home, ".claude", "skills", "dup-http")
	_ = os.MkdirAll(unmanaged, 0o755)
	_ = os.WriteFile(filepath.Join(unmanaged, "SKILL.md"), []byte("---\nname: dup-http\ndescription: user\n---\n"), 0o644)

	src := filepath.Join(t.TempDir(), "dup-http")
	_ = os.MkdirAll(src, 0o755)
	_ = os.WriteFile(filepath.Join(src, "SKILL.md"), []byte("---\nname: dup-http\ndescription: v1\n---\n"), 0o644)

	// 1. Initial import hits unmanaged conflict in claude -> returns structured problem.
	rec := doReq(t, h, http.MethodPost, "/api/v1/library/skills/import", map[string]any{"source": src, "agents": []string{"claude"}})
	if rec.Code != http.StatusCreated || !strings.Contains(rec.Body.String(), `"code":"skill_unmanaged"`) {
		t.Fatalf("expected 201 with skill_unmanaged, got %d %s", rec.Code, rec.Body.String())
	}

	// 2. Duplicate import returns 409 skill_exists with existing list.
	rec = doReq(t, h, http.MethodPost, "/api/v1/library/skills/import", map[string]any{"source": src, "allAgents": true})
	if rec.Code != http.StatusConflict || !strings.Contains(rec.Body.String(), `"code":"skill_exists"`) || !strings.Contains(rec.Body.String(), `"dup-http"`) {
		t.Fatalf("expected 409 skill_exists, got %d %s", rec.Code, rec.Body.String())
	}

	// 3. Authorized replace returns 201.
	rec = doReq(t, h, http.MethodPost, "/api/v1/library/skills/import", map[string]any{"source": src, "allAgents": true, "replaceNames": []string{"dup-http"}})
	if rec.Code != http.StatusCreated {
		t.Fatalf("expected 201 for authorized replace, got %d %s", rec.Code, rec.Body.String())
	}

	// 4. Takeover resolves the claude unmanaged conflict and returns backups.
	var payload struct {
		Backups []library.SkillBackup `json:"backups"`
		View    library.View          `json:"view"`
	}
	mustJSON(t, doReq(t, h, http.MethodPost, "/api/v1/library/skills/dup-http/takeover", map[string]any{"agents": []string{"claude"}}), http.StatusOK, &payload)
	if len(payload.Backups) != 1 || payload.Backups[0].Agent != "claude" || len(payload.View.Problems) != 0 {
		t.Fatalf("unexpected takeover result: %+v", payload)
	}
}

func TestLibraryMCPValidationHTTP(t *testing.T) {
	t.Parallel()
	srv, _, _, _ := newLibraryTestServer(t)
	h := srv.Handler()

	// Invalid URL & unknown transport return 400 without persisting.
	for _, tc := range []struct {
		method, path string
		body         map[string]any
		wantSub      string
	}{
		{http.MethodPost, "/api/v1/library/mcp", map[string]any{"name": "probe-mcp", "transport": "http", "url": "not a url", "agents": []string{}, "allAgents": false}, "url"},
		{http.MethodPost, "/api/v1/library/mcp", map[string]any{"name": "probe-mcp", "transport": "weird", "url": "https://example.com/mcp"}, "transport"},
		{http.MethodPut, "/api/v1/library/mcp/probe-mcp", map[string]any{"name": "probe-mcp", "transport": "weird", "url": "https://example.com/mcp"}, "transport"},
	} {
		rec := doReq(t, h, tc.method, tc.path, tc.body)
		if rec.Code != http.StatusBadRequest || !strings.Contains(strings.ToLower(rec.Body.String()), tc.wantSub) {
			t.Fatalf("%s %s expected 400 mentioning %q, got %d %s", tc.method, tc.path, tc.wantSub, rec.Code, rec.Body.String())
		}
	}
	var view library.View
	mustJSON(t, doReq(t, h, http.MethodGet, "/api/v1/library", nil), http.StatusOK, &view)
	if len(view.MCP) != 0 {
		t.Fatalf("expected 0 persisted MCP servers after invalid requests, got %+v", view.MCP)
	}

	// Empty transport infers http; explicit sse succeeds.
	if rec := doReq(t, h, http.MethodPost, "/api/v1/library/mcp", map[string]any{"name": "inferred-remote", "url": "https://mcp.example.com/v1"}); rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), `"transport":"http"`) {
		t.Fatalf("expected inferred http MCP to succeed, got %d %s", rec.Code, rec.Body.String())
	}
	if rec := doReq(t, h, http.MethodPost, "/api/v1/library/mcp", map[string]any{"name": "valid-sse", "transport": "sse", "url": "http://127.0.0.1:8080/sse"}); rec.Code != http.StatusOK {
		t.Fatalf("expected valid sse MCP to succeed, got %d %s", rec.Code, rec.Body.String())
	}
}

func TestLibrarySkillImportInvalidNameHTTP(t *testing.T) {
	t.Parallel()
	srv, _, _, _ := newLibraryTestServer(t)
	h := srv.Handler()

	postImport := func(source string) (int, string) {
		rec := doReq(t, h, http.MethodPost, "/api/v1/library/skills/import", map[string]any{"source": source, "agents": []string{}, "allAgents": false})
		var payload struct {
			Error string `json:"error"`
		}
		_ = json.Unmarshal(rec.Body.Bytes(), &payload)
		return rec.Code, payload.Error
	}

	mkSkill := func(dirName, content string) string {
		dir := filepath.Join(t.TempDir(), dirName)
		if err := os.MkdirAll(dir, 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(dir, "SKILL.md"), []byte(content), 0o644); err != nil {
			t.Fatal(err)
		}
		return dir
	}

	chineseSrc := mkSkill("ascii-folder", "---\nname: 中文技能名\ndescription: ascii desc\n---\n# Body\n")
	emojiSrc := mkSkill("emoji-folder", "---\nname: 🚀🔥\ndescription: emoji desc\n---\n")
	symSrc := mkSkill("---", "# No frontmatter\n")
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

	for _, tc := range []struct {
		name      string
		src       string
		wants     []string
		forbidSub string
	}{
		{"chinese name", chineseSrc, []string{`SKILL.md "name"`, `"中文技能名"`, "ASCII letter or digit", "1-64 chars"}, "no valid skills could be imported"},
		{"emoji name", emojiSrc, []string{`SKILL.md "name"`, `"🚀🔥"`, "ASCII letter or digit"}, ""},
		{"symbol dir", symSrc, []string{"directory name", `"---"`, "ASCII letter or digit"}, ""},
		{"batch invalid", batchSrc, []string{"directory name", `"中文技能"`, `"🎯"`, "ASCII letter or digit", "1-64 chars"}, ""},
	} {
		code, errMsg := postImport(tc.src)
		if code != http.StatusBadRequest {
			t.Fatalf("%s: expected 400, got %d (%q)", tc.name, code, errMsg)
		}
		for _, want := range tc.wants {
			if !strings.Contains(errMsg, want) {
				t.Errorf("%s: 400 error %q missing %q", tc.name, errMsg, want)
			}
		}
		if tc.forbidSub != "" && strings.Contains(errMsg, tc.forbidSub) {
			t.Errorf("%s: 400 error %q should not contain %q", tc.name, errMsg, tc.forbidSub)
		}
	}

	// Control: changing only SKILL.md name to valid ASCII imports cleanly (201).
	if err := os.WriteFile(filepath.Join(chineseSrc, "SKILL.md"), []byte("---\nname: ascii-name\ndescription: 中文描述 🚀\n---\n# Body\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if code, errMsg := postImport(chineseSrc); code != http.StatusCreated {
		t.Fatalf("expected 201 for valid ASCII name, got %d (%q)", code, errMsg)
	}
}

func TestGetLibraryConcurrentHTTP(t *testing.T) {
	t.Parallel()
	srv, _, _, home := newLibraryTestServer(t, ".claude")
	if err := os.WriteFile(filepath.Join(home, ".claude.json"), []byte(`{"mcpServers":{"ext-demo":{"command":"demo"}}}`), 0o644); err != nil {
		t.Fatal(err)
	}
	h := srv.Handler()
	const workers, rounds = 16, 8
	var wg sync.WaitGroup
	errCh := make(chan error, workers)
	for i := 0; i < workers; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for j := 0; j < rounds; j++ {
				rec := doReq(t, h, http.MethodGet, "/api/v1/library", nil)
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
	srv, _, _, home := newLibraryTestServer(t, ".claude", ".codex")
	h := srv.Handler()

	projDir := filepath.Join(home, "CaseProj")
	if err := os.MkdirAll(projDir, 0o755); err != nil {
		t.Fatal(err)
	}
	skillSrc := filepath.Join(t.TempDir(), "proj-http-skill")
	_ = os.MkdirAll(skillSrc, 0o755)
	_ = os.WriteFile(filepath.Join(skillSrc, "SKILL.md"), []byte("---\nname: proj-http-skill\ndescription: hi\n---\nBody"), 0o644)
	if rec := doReq(t, h, http.MethodPost, "/api/v1/library/skills/import", map[string]any{"source": skillSrc, "agents": []string{"claude"}}); rec.Code != http.StatusCreated {
		t.Fatalf("import skill: %d %s", rec.Code, rec.Body.String())
	}
	if rec := doReq(t, h, http.MethodPost, "/api/v1/library/mcp", map[string]any{"name": "proj-http-mcp", "transport": "stdio", "command": "echo", "agents": []string{"claude"}}); rec.Code != http.StatusOK {
		t.Fatalf("upsert mcp: %d %s", rec.Code, rec.Body.String())
	}

	// On Windows test case + slash variants (issue #235); on POSIX test cleaned path variants.
	altDir := projDir + string(filepath.Separator)
	altDir2 := filepath.Join(projDir, "sub", "..")
	if goruntime.GOOS == "windows" {
		altDir = strings.ToLower(projDir)
		altDir2 = strings.ToUpper(filepath.ToSlash(projDir))
	}

	for _, tc := range []struct {
		method, path string
		body         map[string]any
	}{
		{http.MethodPost, "/api/v1/library/projects", map[string]any{"dir": projDir}},
		{http.MethodPost, "/api/v1/library/projects", map[string]any{"dir": altDir}},
		{http.MethodPut, "/api/v1/library/projects/instructions", map[string]any{"dir": altDir, "instr": "HTTP rule", "agents": []string{"codex"}}},
		{http.MethodPut, "/api/v1/library/projects/skills", map[string]any{"dir": altDir2, "skill": "proj-http-skill", "agents": []string{"claude"}}},
		{http.MethodPut, "/api/v1/library/projects/mcp", map[string]any{"dir": altDir, "server": "proj-http-mcp", "agents": []string{"claude"}}},
	} {
		if rec := doReq(t, h, tc.method, tc.path, tc.body); rec.Code != http.StatusOK {
			t.Fatalf("%s %s: %d %s", tc.method, tc.path, rec.Code, rec.Body.String())
		}
	}

	var view library.View
	mustJSON(t, doReq(t, h, http.MethodGet, "/api/v1/library", nil), http.StatusOK, &view)
	if len(view.Projects) != 1 || view.Projects[0].Dir != procutil.CanonicalPath(projDir) ||
		view.Projects[0].Instr != "HTTP rule" || len(view.Projects[0].Skills["proj-http-skill"]) != 1 || len(view.Projects[0].Servers["proj-http-mcp"]) != 1 {
		t.Fatalf("unexpected merged project view: %+v", view.Projects)
	}

	if rec := doReq(t, h, http.MethodDelete, "/api/v1/library/projects?dir="+url.QueryEscape(altDir), nil); rec.Code != http.StatusOK {
		t.Fatalf("DELETE project (%q): %d %s", altDir, rec.Code, rec.Body.String())
	}
	view = library.View{}
	mustJSON(t, doReq(t, h, http.MethodGet, "/api/v1/library", nil), http.StatusOK, &view)
	if len(view.Projects) != 0 {
		t.Fatalf("expected 0 projects after delete, got %+v", view.Projects)
	}
}

func TestLibraryMCPUnmanagedConflictAndDeleteHTTP(t *testing.T) {
	t.Parallel()
	srv, _, _, home := newLibraryTestServer(t, ".claude")
	h := srv.Handler()

	claudePath := filepath.Join(home, ".claude.json")
	orig := `{"mcpServers":{"github":{"type":"stdio","command":"docker","args":["run","ghcr.io/github/github-mcp-server"],"env":{"GITHUB_PERSONAL_ACCESS_TOKEN":"ghp_my_real_token"}}}}` + "\n"
	if err := os.WriteFile(claudePath, []byte(orig), 0o600); err != nil {
		t.Fatal(err)
	}

	// 1. GET /api/v1/library surfaces github as discovered (unmanaged).
	if rec := doReq(t, h, http.MethodGet, "/api/v1/library", nil); rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), `"name":"github"`) {
		t.Fatalf("GET library expected discovered github: %d %s", rec.Code, rec.Body.String())
	}

	// 2. POST with same name targeting claude reports mcp_unmanaged and leaves file untouched.
	rec := doReq(t, h, http.MethodPost, "/api/v1/library/mcp", map[string]any{
		"name": "github", "transport": "stdio", "command": "npx", "args": []string{"-y", "other-server"}, "agents": []string{"claude"},
	})
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), `"code":"mcp_unmanaged"`) {
		t.Fatalf("expected mcp_unmanaged problem: %d %s", rec.Code, rec.Body.String())
	}
	if afterPost, err := os.ReadFile(claudePath); err != nil || string(afterPost) != orig {
		t.Fatalf("unmanaged ~/.claude.json was modified by POST: err=%v\n%s", err, afterPost)
	}

	// 3. DELETE removes library item without deleting user's unmanaged entry.
	if rec := doReq(t, h, http.MethodDelete, "/api/v1/library/mcp/github", nil); rec.Code != http.StatusOK {
		t.Fatalf("DELETE mcp: %d %s", rec.Code, rec.Body.String())
	}
	if afterDelete, err := os.ReadFile(claudePath); err != nil || string(afterDelete) != orig {
		t.Fatalf("unmanaged ~/.claude.json was modified by DELETE: err=%v\n%s", err, afterDelete)
	}
}

func TestGetLibraryMCPEndpointAndTakeoverCleanupHTTP(t *testing.T) {
	t.Parallel()
	srv, _, mgr, home := newLibraryTestServer(t, ".codex")
	mgr.SetClowderBin(filepath.Join(home, "bin", "clowder.exe"))
	h := srv.Handler()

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

	if rec := doReq(t, h, http.MethodGet, "/api/v1/library/mcp/nope", nil); rec.Code != http.StatusNotFound {
		t.Fatalf("expected 404 for missing MCP, got %d: %s", rec.Code, rec.Body.String())
	}

	// Seed an unrelated unmanaged MCP problem in codex to verify takeover/cleanup preserve it.
	if err := os.WriteFile(filepath.Join(home, ".codex", "config.toml"), []byte("[mcp_servers.other-mcp]\ncommand = \"npx\"\nargs = [\"-y\", \"other\"]\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := mgr.UpsertMCP(library.MCPServer{
		Name: "other-mcp", Transport: "stdio", Command: "node", Args: []string{"other.js"}, Agents: []string{"codex"},
	}); err != nil {
		t.Fatal(err)
	}
	viewBefore, err := mgr.View()
	if err != nil || len(viewBefore.Problems) == 0 {
		t.Fatalf("expected preset unmanaged MCP problem: err=%v problems=%+v", err, viewBefore.Problems)
	}

	// Takeover demo-ext and verify unrelated problem survives + GET returns unredacted API_KEY.
	var takeResp struct {
		View library.View `json:"view"`
	}
	mustJSON(t, doReq(t, h, http.MethodPost, "/api/v1/library/mcp/discovered/demo-ext/takeover", map[string]any{
		"sourceAgentId": "claude", "agents": []string{"claude"},
	}), http.StatusOK, &takeResp)
	if len(takeResp.View.Problems) != len(viewBefore.Problems) {
		t.Fatalf("HTTP takeover clobbered unrelated view.Problems: before=%+v after=%+v", viewBefore.Problems, takeResp.View.Problems)
	}

	var got library.MCPServer
	mustJSON(t, doReq(t, h, http.MethodGet, "/api/v1/library/mcp/demo-ext", nil), http.StatusOK, &got)
	if got.Env["API_KEY"] != "sk-real-secret-999" {
		t.Fatalf("GET /api/v1/library/mcp/{name} should return unredacted secret, got %+v", got.Env)
	}

	// Cleanup built-in residual and verify unrelated problem survives.
	var cleanResp struct {
		View library.View `json:"view"`
	}
	mustJSON(t, doReq(t, h, http.MethodPost, "/api/v1/library/mcp/residuals/clowder-browser/cleanup", nil), http.StatusOK, &cleanResp)
	if len(cleanResp.View.Problems) != len(viewBefore.Problems) {
		t.Fatalf("HTTP cleanup clobbered unrelated view.Problems: before=%+v after=%+v", viewBefore.Problems, cleanResp.View.Problems)
	}

	// Reused residual cleanup endpoint handles disabled library MCP entries; toggle/delete pass cleanupExternal.
	var toggleResp struct {
		Sync library.SyncResult `json:"sync"`
	}
	mustJSON(t, doReq(t, h, http.MethodPost, "/api/v1/library/mcp/demo-ext/toggle", map[string]any{
		"enabled": false, "cleanupExternal": true,
	}), http.StatusOK, &toggleResp)
	if toggleResp.Sync.Cleanup == nil {
		t.Fatalf("expected cleanup summary on toggle cleanupExternal=true, got %+v", toggleResp.Sync)
	}
	mustJSON(t, doReq(t, h, http.MethodPost, "/api/v1/library/mcp/residuals/demo-ext/cleanup", nil), http.StatusOK, &cleanResp)
	var delResp struct {
		Sync library.SyncResult `json:"sync"`
	}
	mustJSON(t, doReq(t, h, http.MethodDelete, "/api/v1/library/mcp/demo-ext?cleanupExternal=true", nil), http.StatusOK, &delResp)
	if delResp.Sync.Cleanup == nil {
		t.Fatalf("expected cleanup summary on delete cleanupExternal=true, got %+v", delResp.Sync)
	}
}
