package server

import (
	"bytes"
	"context"
	"database/sql"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/library"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func newUNCGuardTestServer(t *testing.T) (*Server, *store.Store, string, *httptest.Server) {
	t.Helper()
	tmpDir := t.TempDir()
	dbPath := filepath.Join(tmpDir, "clowder.db")
	st, err := store.OpenTest(dbPath)
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	t.Cleanup(func() { _ = st.Close() })

	if _, err := st.CreateAgent(context.Background(), store.Agent{
		ID:          "mock",
		Name:        "mock",
		DisplayName: "MockCat",
		Adapter:     "mock",
		Available:   true,
	}); err != nil {
		t.Fatalf("create agent: %v", err)
	}

	reg := runtime.NewDefaultRegistry()
	eng := engine.New(st, reg)
	srv := New(st, eng, reg)
	homeDir := filepath.Join(tmpDir, "home")
	_ = os.MkdirAll(homeDir, 0o755)
	srv.SetLibraryManager(library.NewManager(filepath.Join(tmpDir, "library"), library.Options{
		HomeDir:     homeDir,
		DisablePATH: true,
	}))
	t.Cleanup(func() { _ = srv.Close() })

	ts := httptest.NewServer(srv.Handler())
	t.Cleanup(ts.Close)
	return srv, st, dbPath, ts
}

func doJSONReq(t *testing.T, method, target string, payload any) *http.Response {
	t.Helper()
	var body *bytes.Reader
	if payload != nil {
		b, err := json.Marshal(payload)
		if err != nil {
			t.Fatalf("marshal payload: %v", err)
		}
		body = bytes.NewReader(b)
	} else {
		body = bytes.NewReader(nil)
	}
	req, err := http.NewRequest(method, target, body)
	if err != nil {
		t.Fatalf("new request: %v", err)
	}
	req.Header.Set("Content-Type", "application/json")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("do %s %s: %v", method, target, err)
	}
	return resp
}

func TestHTTPEndpointsRejectUNCDeviceAndRemoteFilePaths(t *testing.T) {
	t.Parallel()
	_, st, _, ts := newUNCGuardTestServer(t)
	ctx := context.Background()

	validDir := t.TempDir()
	tp, err := st.CreateTopic(ctx, store.Topic{Title: "guard-topic"}, nil)
	if err != nil {
		t.Fatalf("create topic: %v", err)
	}
	existingSched, err := st.CreateSchedule(ctx, store.Schedule{
		Name:         "existing",
		CronExpr:     "0 9 * * *",
		Timezone:     "UTC",
		Prompt:       "ping",
		TopicMode:    store.ScheduleTopicNew,
		ProjectPaths: []string{validDir},
		Enabled:      false,
	})
	if err != nil {
		t.Fatalf("create schedule: %v", err)
	}

	badPaths := []string{
		`\\192.0.2.1\share`,
		`//192.0.2.1/share`,
		`/\192.0.2.1/share`,
		`\/192.0.2.1\share`,
		`\\?\C:\Windows`,
		`\\.\pipe\foo`,
		`\??\C:\Windows`,
		`file://192.0.2.1/share`,
	}

	for _, bad := range badPaths {
		start := time.Now()

		// 1. POST /api/v1/schedules
		resp := doJSONReq(t, http.MethodPost, ts.URL+"/api/v1/schedules", map[string]any{
			"name":         "unc-sched",
			"cronExpr":     "0 9 * * *",
			"prompt":       "p",
			"enabled":      false,
			"topicMode":    "new",
			"projectPaths": []string{bad},
		})
		_ = resp.Body.Close()
		if resp.StatusCode != http.StatusBadRequest {
			t.Fatalf("POST /api/v1/schedules (%q) status=%d, want 400", bad, resp.StatusCode)
		}

		// 2. PATCH /api/v1/schedules/{id}
		resp = doJSONReq(t, http.MethodPatch, ts.URL+"/api/v1/schedules/"+existingSched.ID, map[string]any{
			"projectPaths": []string{bad},
		})
		_ = resp.Body.Close()
		if resp.StatusCode != http.StatusBadRequest {
			t.Fatalf("PATCH /api/v1/schedules (%q) status=%d, want 400", bad, resp.StatusCode)
		}

		// 3. POST /api/v1/approvals (schedule.create)
		resp = doJSONReq(t, http.MethodPost, ts.URL+"/api/v1/approvals", map[string]any{
			"topicId":     tp.ID,
			"fromAgentId": "mock",
			"kind":        "action",
			"actionType":  "schedule.create",
			"payload": map[string]any{
				"name":         "unc-prop",
				"cronExpr":     "0 9 * * *",
				"prompt":       "p",
				"topicMode":    "new",
				"projectPaths": []string{bad},
			},
		})
		_ = resp.Body.Close()
		if resp.StatusCode != http.StatusBadRequest {
			t.Fatalf("POST /api/v1/approvals schedule.create (%q) status=%d, want 400", bad, resp.StatusCode)
		}

		// 4. POST /api/v1/approvals (schedule.update)
		resp = doJSONReq(t, http.MethodPost, ts.URL+"/api/v1/approvals", map[string]any{
			"topicId":     tp.ID,
			"fromAgentId": "mock",
			"kind":        "action",
			"actionType":  "schedule.update",
			"payload": map[string]any{
				"scheduleId":   existingSched.ID,
				"projectPaths": []string{bad},
			},
		})
		_ = resp.Body.Close()
		if resp.StatusCode != http.StatusBadRequest {
			t.Fatalf("POST /api/v1/approvals schedule.update (%q) status=%d, want 400", bad, resp.StatusCode)
		}

		// 5. POST /api/v1/projects
		resp = doJSONReq(t, http.MethodPost, ts.URL+"/api/v1/projects", map[string]any{
			"name": "unc-proj",
			"path": bad,
		})
		_ = resp.Body.Close()
		if resp.StatusCode != http.StatusBadRequest {
			t.Fatalf("POST /api/v1/projects (%q) status=%d, want 400", bad, resp.StatusCode)
		}

		// 6. POST /api/v1/topics (projectPaths)
		resp = doJSONReq(t, http.MethodPost, ts.URL+"/api/v1/topics", map[string]any{
			"title":        "unc-topic",
			"projectPaths": []string{bad},
		})
		_ = resp.Body.Close()
		if resp.StatusCode != http.StatusBadRequest {
			t.Fatalf("POST /api/v1/topics (%q) status=%d, want 400", bad, resp.StatusCode)
		}

		// 7. PUT /api/v1/topics/{id}/projects
		resp = doJSONReq(t, http.MethodPut, fmt.Sprintf("%s/api/v1/topics/%s/projects", ts.URL, tp.ID), map[string]any{
			"projectPaths": []string{bad},
		})
		_ = resp.Body.Close()
		if resp.StatusCode != http.StatusBadRequest {
			t.Fatalf("PUT /api/v1/topics/{id}/projects (%q) status=%d, want 400", bad, resp.StatusCode)
		}

		// 8. POST /api/v1/library/projects
		resp = doJSONReq(t, http.MethodPost, ts.URL+"/api/v1/library/projects", map[string]any{
			"dir": bad,
		})
		_ = resp.Body.Close()
		if resp.StatusCode != http.StatusBadRequest {
			t.Fatalf("POST /api/v1/library/projects (%q) status=%d, want 400", bad, resp.StatusCode)
		}

		// 9. GET /api/v1/fs/dirs & /api/v1/fs/tree
		for _, ep := range []string{"/api/v1/fs/dirs?path=", "/api/v1/fs/tree?path="} {
			resp = doJSONReq(t, http.MethodGet, ts.URL+ep+url.QueryEscape(bad), nil)
			_ = resp.Body.Close()
			if resp.StatusCode != http.StatusBadRequest {
				t.Fatalf("GET %s%q status=%d, want 400", ep, bad, resp.StatusCode)
			}
		}

		// 10. POST /api/v1/terminals
		resp = doJSONReq(t, http.MethodPost, ts.URL+"/api/v1/terminals", map[string]any{
			"cwd": bad,
		})
		_ = resp.Body.Close()
		if resp.StatusCode != http.StatusBadRequest {
			t.Fatalf("POST /api/v1/terminals (%q) status=%d, want 400", bad, resp.StatusCode)
		}

		if elapsed := time.Since(start); elapsed > 2*time.Second {
			t.Fatalf("UNC rejection loop for %q took %s (expected fast fail without network I/O)", bad, elapsed)
		}
	}

	// Verify nothing was stored in projects table.
	projects, err := st.ListProjects(ctx)
	if err != nil {
		t.Fatalf("list projects: %v", err)
	}
	if len(projects) != 0 {
		t.Fatalf("expected 0 stored projects after UNC rejections, got %+v", projects)
	}
}

func TestWorktreeAndGitInspectionSkipsLegacyUNCWithoutFSOrGitIO(t *testing.T) {
	_, st, dbPath, ts := newUNCGuardTestServer(t)
	ctx := context.Background()

	// Hook all worktree FS/git primitives to fail if anything touches UNC/device paths.
	origGit := worktreeGitRunner
	origLstat := worktreeLstat
	origReadDir := worktreeReadDir
	var gitCalls, lstatCalls, readDirCalls int
	worktreeGitRunner = func(ctx context.Context, dir string, args ...string) ([]byte, error) {
		gitCalls++
		return origGit(ctx, dir, args...)
	}
	worktreeLstat = func(name string) (os.FileInfo, error) {
		lstatCalls++
		return origLstat(name)
	}
	worktreeReadDir = func(name string) ([]os.DirEntry, error) {
		readDirCalls++
		return origReadDir(name)
	}
	t.Cleanup(func() {
		worktreeGitRunner = origGit
		worktreeLstat = origLstat
		worktreeReadDir = origReadDir
	})

	// Simulate a legacy SQLite database that already stored a UNC project before this fix.
	rawDB, err := sql.Open("sqlite", dbPath)
	if err != nil {
		t.Fatalf("open raw sqlite: %v", err)
	}
	defer rawDB.Close()
	if _, err := rawDB.ExecContext(ctx,
		`INSERT INTO projects (id, name, path, created_at) VALUES ('legacy01', 'uncproj', ?, ?)`,
		`\\192.0.2.1\share`, time.Now().UTC().Format(time.RFC3339Nano),
	); err != nil {
		t.Fatalf("insert legacy UNC project: %v", err)
	}
	tp, err := st.CreateTopic(ctx, store.Topic{Title: "legacy-unc-topic"}, []string{"legacy01"})
	if err != nil {
		t.Fatalf("create topic with legacy project: %v", err)
	}

	// GET /api/v1/topics/{id}/worktrees must skip legacy UNC project with zero git/lstat/readdir calls.
	resp := doJSONReq(t, http.MethodGet, fmt.Sprintf("%s/api/v1/topics/%s/worktrees", ts.URL, tp.ID), nil)
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("GET worktrees status=%d, want 200", resp.StatusCode)
	}
	var wtBody struct {
		Repos []projectWorktreesView `json:"repos"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&wtBody); err != nil {
		t.Fatalf("decode worktrees: %v", err)
	}
	if len(wtBody.Repos) != 0 {
		t.Fatalf("expected empty repos for legacy UNC project, got %+v", wtBody.Repos)
	}
	if gitCalls != 0 || lstatCalls != 0 || readDirCalls != 0 {
		t.Fatalf("expected 0 git/lstat/readdir calls on legacy UNC project, got git=%d lstat=%d readdir=%d",
			gitCalls, lstatCalls, readDirCalls)
	}

	// inspectGitRepoStatusWithRunner must also skip legacy UNC/device paths without invoking git.
	statusGitCalls := 0
	for _, raw := range []string{`\\192.0.2.1\share`, `//192.0.2.1/share`, `\??\C:\Windows`, `file://192.0.2.1/share`} {
		got := inspectGitRepoStatusWithRunner(ctx, store.Project{ID: "p", Name: "p", Path: raw}, func(ctx context.Context, dir string, args ...string) ([]byte, error) {
			statusGitCalls++
			return nil, nil
		})
		if got.IsGitRepo {
			t.Fatalf("expected IsGitRepo=false for %q", raw)
		}
	}
	if statusGitCalls != 0 {
		t.Fatalf("inspectGitRepoStatusWithRunner called git %d times on UNC/device paths", statusGitCalls)
	}
}
