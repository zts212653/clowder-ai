package server

import (
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/procutil"
	"github.com/meow-club/clowder-ai-air/internal/relay"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/server/commons"
	"github.com/meow-club/clowder-ai-air/internal/storage"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func TestStorageEndpoints(t *testing.T) {
	st, err := store.OpenTest(filepath.Join(t.TempDir(), "clowder.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	s := &Server{mux: http.NewServeMux(), store: st, commonsH: commons.NewHandler(nil)}
	s.registerStorage()
	defer s.storage.Close()
	request := func(method, route, body, ip string) int {
		r := httptest.NewRequest(method, "/api/v1/storage/"+route, strings.NewReader(body))
		r.RemoteAddr = ip + ":1000"
		w := httptest.NewRecorder()
		s.mux.ServeHTTP(w, r)
		return w.Code
	}
	const local = "127.0.0.1"
	if request("POST", "clean-worktrees", "{}", "192.0.2.3") != 403 {
		t.Fatal("accepted remote batch")
	}
	if request("POST", "clean-worktrees", `{"targets":[{"kind":"force_worktree","path":"a","projectId":"p"}]}`, local) != 400 {
		t.Fatal("missing confirmation accepted")
	}
	const batchItem = `{"kind":"merged_worktree","path":"a","projectId":"p"}`
	if request("POST", "clean-worktrees", `{"targets":[`+batchItem+`]}`, local) != 409 {
		t.Fatal("stale cleanup accepted")
	}
	for _, body := range []string{"{}", `{"targets":[` + batchItem + "," + batchItem + `]}`, `{"targets":[` + batchItem + `,{"kind":"rotated_log"}]}`, `{"targets":[` + batchItem + `],"path":"outside"}`} {
		if request("POST", "clean-worktrees", body, local) != 400 {
			t.Fatal(body)
		}
	}
	for _, route := range []string{"snapshot", "scan", "scan/cancel", "clean/cancel", "clean-worktrees", "clean", "reveal"} {
		method := "POST"
		if route == "snapshot" {
			method = "GET"
		}
		r := httptest.NewRequest(method, "/api/v1/storage/"+route, nil)
		r.RemoteAddr = "127.0.0.1:0"
		w := httptest.NewRecorder()
		s.Handler().ServeHTTP(w, r.WithContext(relay.WithRemoteTunnel(r.Context())))
		if w.Code != 403 {
			t.Fatal(route, w.Code)
		}
	}
	if request("GET", "snapshot", "", local) != 200 || s.storage.Snapshot().Status != "idle" {
		t.Fatal()
	}
	for _, route := range []string{"clean", "reveal"} {
		if request("POST", route, "{}", "192.0.2.3") != 403 || request("POST", route, `{"path":"outside"}`, local) != 409 {
			t.Fatal(route)
		}
	}
	dir, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	db := filepath.Join(dir, "clowder.db")
	if err := os.WriteFile(db, []byte("data"), 0600); err != nil {
		t.Fatal(err)
	}
	logPath := filepath.Join(dir, "server.log.2")
	if err := os.WriteFile(logPath, []byte("old"), 0600); err != nil {
		t.Fatal(err)
	}
	s.SetCommonsDataPath(db)

	t.Setenv("USERPROFILE", filepath.Dir(db))
	t.Setenv("HOME", filepath.Dir(db))
	if request("POST", "scan", "", local) != 202 {
		t.Fatal()
	}
	deadline := time.Now().Add(35 * time.Second)
	for s.storage.Snapshot().Status == "scanning" && time.Now().Before(deadline) {
		time.Sleep(time.Millisecond)
	}
	called := false
	s.osHooks.revealFile = func(p string) error { called = p == db; return nil }
	body, _ := json.Marshal(map[string]string{"path": db})
	if request("POST", "reveal", string(body), local) != 200 || !called {
		t.Fatal(s.storage.Snapshot().Status)
	}
	s.osHooks.revealFile = func(string) error { return os.ErrPermission }
	if request("POST", "reveal", string(body), local) != 500 {
		t.Fatal("OS error")
	}
	var target storage.Target
	for _, entry := range s.storage.Snapshot().Entries {
		if entry.Path == logPath {
			target = storage.Target{Kind: entry.CleanKind, Path: entry.Path}
		}
	}
	payload, _ := json.Marshal(target)
	if request("POST", "clean", string(payload), local) != 200 || request("POST", "clean", string(payload), local) != 409 {
		t.Fatal("expected one-shot cleanup")
	}
	if _, err := os.Stat(logPath); !os.IsNotExist(err) {
		t.Fatal(err)
	}
	if _, err := os.Stat(db); err != nil {
		t.Fatal(err)
	}
}

func storageRepo(t *testing.T, repo string) *Server {
	t.Helper()
	st, err := store.OpenTest(filepath.Join(t.TempDir(), "clowder.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { st.Close() })
	if _, err := st.EnsureProject(t.Context(), "repo", repo); err != nil {
		t.Fatal(err)
	}
	return &Server{store: st, commonsH: commons.NewHandler(nil)}
}

func mergedTarget(t *testing.T, s *Server) storage.Entry {
	t.Helper()
	items, err := s.storageWorktrees(t.Context())
	if err != nil || len(items) != 2 {
		t.Fatal(items, err)
	}
	for _, e := range items {
		if e.CleanKind == "merged_worktree" && e.ProjectID != "" {
			return e
		}
	}
	t.Fatal(items)
	return storage.Entry{}
}

func seedStorageBatch(t *testing.T, s *Server) ([]storage.Target, func()) {
	t.Helper()
	parent, err := procutil.EvalPath(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	repo := filepath.Join(parent, "project")
	if err := os.Mkdir(repo, 0700); err != nil {
		t.Fatal(err)
	}
	mustRunGit(t, repo, "init", "-b", "main")
	mustRunGit(t, repo, "commit", "--allow-empty", "-m", "initial")
	s.SetCommonsDataPath(filepath.Join(t.TempDir(), "clowder.db"))
	if _, err := s.store.EnsureProject(t.Context(), "repo", repo); err != nil {
		t.Fatal(err)
	}
	var targets []storage.Target
	for _, name := range []string{"project-a", "project-b"} {
		p := filepath.Join(parent, name)
		if err := os.Mkdir(p, 0700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(p, "sample"), []byte("work"), 0600); err != nil {
			t.Fatal(err)
		}
		targets = append(targets, storage.Target{Kind: storage.Directory, Path: p})
	}
	scan := func() {
		s.storage.StartScanWithOptions(storage.ScanOptions{Scope: storage.ScopeWorktrees}, true)
		for deadline := time.Now().Add(15 * time.Second); s.storage.Snapshot().Status == "scanning" && time.Now().Before(deadline); {
			time.Sleep(10 * time.Millisecond)
		}
	}
	scan()
	return targets, scan
}

func TestStorageDerivedBatch(t *testing.T) {
	t.Parallel()
	s, st, _, _ := newTestServer(t, store.Agent{ID: "mock-cat", Name: "mock-cat", Adapter: "mock", Model: "mock-v1", Available: true})
	tp, err := st.CreateTopic(t.Context(), store.Topic{Title: "storage"}, nil)
	if err != nil {
		t.Fatal(err)
	}

	targets, scan := seedStorageBatch(t, s)
	parent := filepath.Dir(targets[0].Path)
	h := s.Handler()
	submit := func(items []storage.Target, want int) string {
		var card store.Approval
		postJSON(t, h, "/api/v1/approvals", map[string]any{"topicId": tp.ID, "fromAgentId": "mock-cat", "kind": store.ApprovalKindAction, "actionType": "storage.clean", "title": "fake", "payload": map[string]any{"targets": items, "snapshotScannedAt": s.storage.Snapshot().ScannedAt}}, want, &card, withLocal)
		if want == 201 && (card.Title == "fake" || len(card.Preview) != len(items) || !strings.Contains(card.Preview[0].Value, items[0].Path)) {
			t.Fatal(card)
		}
		return "/api/v1/approvals/" + card.ID + "/resolve"
	}
	submit(make([]storage.Target, 101), 400)
	submit([]storage.Target{targets[0], targets[0]}, 400)
	resolve := submit(targets, 201)
	approve := map[string]string{"decision": "approve"}
	for _, path := range []string{resolve, "/api/v1/storage/clean", "/api/v1/storage/clean-worktrees"} {
		postJSON(t, h, path, approve, 403, nil, withLocal, withActor("agent"))
	}
	scan()
	var stale store.Approval
	postJSON(t, h, resolve, approve, 200, &stale, withLocal)
	if stale.ExecStatus != store.ApprovalExecFailed {
		t.Fatal(stale)
	}
	resolve = submit(targets, 201)
	if _, err := s.storage.CleanWorktrees(t.Context(), s.storageSources(), targets, false); !errors.Is(err, storage.ErrInvalidTargets) {
		t.Fatal(err)
	}
	if err := os.Rename(targets[1].Path, filepath.Join(parent, "saved")); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(targets[1].Path, 0700); err != nil {
		t.Fatal(err)
	}
	var done store.Approval
	postJSON(t, h, resolve, approve, 200, &done, withLocal)
	var result storage.BatchResult
	if err := json.Unmarshal([]byte(done.ExecResultJSON), &result); err != nil || len(result.Results) != 2 || !result.Results[0].Removed || result.Results[1].Removed || result.FreedBytes != 4 {
		t.Fatal(done, err)
	}
	if _, err := os.Stat(targets[0].Path); !os.IsNotExist(err) {
		t.Fatal(err)
	}
	if _, err := os.Stat(targets[1].Path); err != nil {
		t.Fatal(err)
	}
}

func TestStorageRechecksGitBeforeRemoval(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	repo, tree := t.TempDir(), filepath.Join(t.TempDir(), "merged")
	mustRunGit(t, repo, "init", "-b", "main")
	mustRunGit(t, repo, "commit", "--allow-empty", "-m", "initial")
	mustRunGit(t, repo, "worktree", "add", "-b", "feature", tree)
	s := storageRepo(t, repo)
	if _, err := s.store.EnsureProject(ctx, "duplicate", tree); err != nil {
		t.Fatal(err)
	}
	target := mergedTarget(t, s)
	exclude := filepath.Join(repo, ".git", "info", "exclude")
	if err := os.WriteFile(exclude, []byte("*.local\n"), 0600); err != nil {
		t.Fatal(err)
	}
	ignored := filepath.Join(tree, "new.local")
	if err := os.WriteFile(ignored, []byte("private"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := s.storageRemover()(ctx, target, &storage.BranchResult{}); !errors.Is(err, storage.ErrUnsafe) {
		t.Fatal(err)
	}
	scanned := mergedTarget(t, s)
	if err := os.Remove(ignored); err != nil {
		t.Fatal(err)
	}
	if err := s.storageRemover()(ctx, scanned, &storage.BranchResult{}); !errors.Is(err, storage.ErrUnsafe) {
		t.Fatal("missing ignored item accepted", err)
	}
	broken, err := store.OpenTest(filepath.Join(t.TempDir(), "broken.db"))
	if err != nil {
		t.Fatal(err)
	}
	s.engine = engine.New(broken, runtime.NewDefaultRegistry())
	broken.Close()
	var failure *storage.WorktreeError
	if err := s.storageRemover()(ctx, target, &storage.BranchResult{}); !errors.As(err, &failure) || failure.Reason != "check_failed" {
		t.Fatalf("signal failure: %v", err)
	}
	s.engine = nil
	remove := s.storageRemover()
	mustRunGit(t, tree, "switch", "-c", "other")
	if err := remove(ctx, target, &storage.BranchResult{}); err != storage.ErrUnsafe {
		t.Fatalf("stale target: %v", err)
	}
	if got, err := runGit(ctx, tree, "branch", "--show-current"); err != nil || strings.TrimSpace(string(got)) != "other" {
		t.Fatal(string(got), err)
	}
	mustRunGit(t, tree, "switch", "feature")
	mustRunGit(t, repo, "worktree", "lock", "--reason", "testing", tree)
	if err := remove(ctx, target, &storage.BranchResult{}); !errors.As(err, &failure) || failure.Reason != "locked" {
		t.Fatalf("locked: %v", err)
	}
	mustRunGit(t, repo, "worktree", "unlock", tree)
	mustRunGit(t, repo, "config", "status.showUntrackedFiles", "no")
	draft := filepath.Join(tree, "draft")
	if err := os.WriteFile(draft, []byte("draft"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := remove(ctx, target, &storage.BranchResult{}); !errors.As(err, &failure) || failure.Reason != "dirty" {
		t.Fatal("removed dirty worktree")
	}
	if err := os.Remove(draft); err != nil {
		t.Fatal(err)
	}
	if err := remove(ctx, target, &storage.BranchResult{}); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(tree); !os.IsNotExist(err) {
		t.Fatal(err)
	}
}

func TestStorageConflictCodes(t *testing.T) {
	t.Parallel()
	for code, err := range map[string]error{"cleaning_busy": storage.ErrBusy, "scanning_busy": storage.ErrScanning, "stale_target": storage.ErrUnsafe} {
		w := httptest.NewRecorder()
		storageConflict(w, err)
		var body map[string]string
		if w.Code != 409 || json.Unmarshal(w.Body.Bytes(), &body) != nil || body["code"] != code {
			t.Fatal(w.Code, w.Body)
		}
	}
}

func TestStorageTierRemoval(t *testing.T) {
	t.Parallel()
	for _, mode := range []string{"keep", "dirty", "detached"} {
		t.Run(mode, func(t *testing.T) {
			t.Parallel()
			ctx := t.Context()
			repo := t.TempDir()
			tree := filepath.Join(t.TempDir(), "feature")
			mustRunGit(t, repo, "init", "-b", "main")
			mustRunGit(t, repo, "commit", "--allow-empty", "-m", "base")
			mustRunGit(t, repo, "worktree", "add", "-b", "feature", tree)
			if mode == "detached" {
				mustRunGit(t, tree, "switch", "--detach")
			}
			mustRunGit(t, tree, "commit", "--allow-empty", "-m", "unique")
			s := storageRepo(t, repo)
			write := func(name string) {
				if err := os.WriteFile(filepath.Join(tree, name), []byte("local"), 0600); err != nil {
					t.Fatal(err)
				}
			}
			if mode == "dirty" {
				if err := os.Mkdir(filepath.Join(tree, "drafts"), 0700); err != nil {
					t.Fatal(err)
				}
				write("drafts/one.md")
				for _, n := range []string{"a", "b", "c", "d", "e", "f", "g", "h", "i"} {
					write(n)
				}
			}
			src := storage.Sources{Scope: storage.ScopeWorktrees, Worktrees: s.storageWorktrees, DataPath: filepath.Join(t.TempDir(), "db")}
			snap, err := src.Scan(ctx, nil)
			if err != nil {
				t.Fatal(err)
			}
			var target storage.Entry
			for _, e := range snap.Entries {
				if e.CleanKind != "" {
					target = e
				}
			}
			want := storage.ForceWorktree
			if mode == "keep" {
				want = storage.KeepBranchWorktree
			}
			if target.CleanKind != want || snap.CleanBytes != target.Bytes || target.Detached != (mode == "detached") {
				t.Fatal(snap)
			}
			remove := s.storageRemover()
			if mode == "dirty" {
				write("drafts/two.md")
				if err := remove(ctx, target, &storage.BranchResult{}); !errors.Is(err, storage.ErrUnsafe) {
					t.Fatal(err)
				}
				if err := os.Remove(filepath.Join(tree, "drafts/two.md")); err != nil {
					t.Fatal(err)
				}
			}
			var branch storage.BranchResult
			if err := remove(ctx, target, &branch); err != nil {
				t.Fatal(err)
			}
			if _, err := os.Stat(tree); !os.IsNotExist(err) {
				t.Fatal(err)
			}
			if mode != "detached" && branch.BranchStatus != "kept" || mode == "detached" && branch.BranchStatus != "" {
				t.Fatal(branch)
			}
			mustRunGit(t, repo, "show-ref", "--verify", "refs/heads/feature")
		})
	}
}

func TestStorageLinkedParentScratchParity(t *testing.T) {
	ctx := t.Context()
	st, err := store.OpenTest(filepath.Join(t.TempDir(), "clowder.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	base := t.TempDir()
	for _, key := range []string{"HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "XDG_CACHE_HOME"} {
		t.Setenv(key, base)
	}
	realDir, outside := filepath.Join(base, "real"), filepath.Join(base, "outside")
	for _, d := range []string{realDir, outside} {
		if err := os.Mkdir(d, 0o700); err != nil {
			t.Fatal(err)
		}
	}
	aliasDir := filepath.Join(base, "alias")
	if err := procutil.LinkDir(realDir, aliasDir); err != nil {
		t.Fatal(err)
	}
	realDB, aliasDB := filepath.Join(realDir, "clowder.db"), filepath.Join(aliasDir, "clowder.db")
	for p, body := range map[string]string{
		realDB: "db",
		filepath.Join(realDB+".scratch", "t", "log"): "payload",
		filepath.Join(outside, "secret"):             "keep",
	} {
		if err := os.MkdirAll(filepath.Dir(p), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(p, []byte(body), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	s := &Server{store: st, commonsH: commons.NewHandler(nil)}
	s.SetCommonsDataPath(aliasDB)
	src := s.storageSources()
	src.Scope = storage.ScopeClowder
	snap, err := src.Scan(ctx, nil)
	if err != nil {
		t.Fatal(err)
	}
	wantScratch := procutil.ResolveParent(realDB + ".scratch")
	matches := 0
	for _, e := range snap.Entries {
		if procutil.SamePath(e.Path, wantScratch) || strings.HasSuffix(e.Name, "clowder.db.scratch") {
			matches++
			if e.Name != "clowder.db.scratch" || !procutil.SamePath(e.Path, wantScratch) || e.Bytes != 7 {
				t.Fatalf("unexpected scratch entry: %+v", e)
			}
		}
	}
	if matches != 1 {
		t.Fatalf("expected 1 deduplicated instance scratch entry, got %d (%+v)", matches, snap.Entries)
	}

	// Replacing .scratch itself with a link must still be rejected without dereferencing.
	if err := os.RemoveAll(realDB + ".scratch"); err != nil {
		t.Fatal(err)
	}
	if err := procutil.LinkDir(outside, realDB+".scratch"); err != nil {
		t.Fatal(err)
	}
	if roots := src.ScratchRoots(ctx); len(roots) != 0 {
		t.Fatalf("SafeScratchRoot accepted linked scratch root: %v", roots)
	}
	snap, err = src.Scan(ctx, nil)
	if err != nil {
		t.Fatal(err)
	}
	for _, e := range snap.Entries {
		if procutil.SamePath(e.Path, wantScratch) && (e.Bytes != 0 || e.SkippedCount == 0) {
			t.Fatalf("linked .scratch should be skipped without reading target: %+v", e)
		}
	}
}
