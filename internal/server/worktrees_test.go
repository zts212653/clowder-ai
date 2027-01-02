package server

import (
	"bytes"
	"context"
	"encoding/json"
	"maps"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	goruntime "runtime"
	"strings"
	"testing"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/procutil"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/storage"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func mustRunGit(t *testing.T, dir string, args ...string) {
	t.Helper()
	cmd := exec.Command("git", append([]string{"-C", dir}, args...)...)
	cmd.Env = append(os.Environ(),
		"GIT_AUTHOR_NAME=Tester",
		"GIT_AUTHOR_EMAIL=tester@example.com",
		"GIT_COMMITTER_NAME=Tester",
		"GIT_COMMITTER_EMAIL=tester@example.com",
	)
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("git %v in %s failed: %v\n%s", args, dir, err, string(out))
	}
}

func mustRunGitOutput(t *testing.T, dir string, args ...string) string {
	t.Helper()
	out, err := runGit(t.Context(), dir, args...)
	if err != nil {
		t.Fatalf("git %v in %s failed: %v", args, dir, err)
	}
	return strings.TrimSpace(string(out))
}

func TestTopicWorktreesDiscoveryAttributionAndRemove(t *testing.T) {
	t.Parallel()
	base := t.TempDir()
	mainRepo := filepath.Join(base, "demo-repo")
	if err := os.MkdirAll(mainRepo, 0o755); err != nil {
		t.Fatal(err)
	}
	mustRunGit(t, mainRepo, "init", "-b", "main")
	if err := os.WriteFile(filepath.Join(mainRepo, "README.md"), []byte("hello\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	mustRunGit(t, mainRepo, "add", "README.md")
	mustRunGit(t, mainRepo, "commit", "-m", "initial")
	mustRunGit(t, mainRepo, "remote", "add", "origin", "https://github.com/acme/demo-repo.git")

	// 1. Clean merged worktree (its commit landed in main -> removable)
	wtMerged := filepath.Join(base, "demo-repo-merged")
	mustRunGit(t, mainRepo, "worktree", "add", wtMerged, "-b", "fix/already-merged", "main")
	mustRunGit(t, wtMerged, "commit", "--allow-empty", "-m", "done")
	mustRunGit(t, mainRepo, "merge", "--ff-only", "fix/already-merged")

	// 2. Unmerged worktree with a new commit (pending -> not removable)
	wtPending := filepath.Join(base, "demo-repo-pending")
	mustRunGit(t, mainRepo, "worktree", "add", wtPending, "-b", "feat/worktree-panel", "main")
	pendingFile := filepath.Join(wtPending, "panel.txt")
	if err := os.WriteFile(pendingFile, []byte("new feature\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	mustRunGit(t, wtPending, "add", "panel.txt")
	mustRunGit(t, wtPending, "commit", "-m", "add panel")

	// 3. Dirty worktree (same commit as main, uncommitted change -> pending, not removable)
	wtDirty := filepath.Join(base, "demo-repo-dirty")
	mustRunGit(t, mainRepo, "worktree", "add", wtDirty, "-b", "feat/dirty-wip", "main")
	if err := os.WriteFile(filepath.Join(wtDirty, "draft.txt"), []byte("wip\n"), 0o644); err != nil {
		t.Fatal(err)
	}

	st, err := store.OpenTest(filepath.Join(t.TempDir(), "clowder.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()

	ctx := context.Background()
	ag, err := st.CreateAgent(ctx, store.Agent{
		ID:          "claude",
		Name:        "claude",
		DisplayName: "Claude",
		Adapter:     "claude",
		Available:   true,
	})
	if err != nil {
		t.Fatal(err)
	}
	proj, err := st.EnsureProject(ctx, "demo-repo", mainRepo)
	if err != nil {
		t.Fatal(err)
	}
	tp, err := st.CreateTopic(ctx, store.Topic{Title: "Worktree 面板开发"}, []string{proj.ID})
	if err != nil {
		t.Fatal(err)
	}

	// Persist the tool_use that created the worktree to verify automatic attribution.
	toolInputJSON, _ := json.Marshal(map[string]string{"command": "git worktree add \"" + wtPending + "\" -b feat/worktree-panel main"})
	_, err = st.CreateMessage(ctx, store.Message{
		TopicID:    tp.ID,
		SenderType: store.SenderAgent,
		AgentID:    ag.ID,
		Content:    "已在 feat/worktree-panel 完成更新",
		Status:     store.StatusComplete,
		ToolEvents: []store.ToolEvent{{
			ID:       "tu-1",
			Type:     "tool_use",
			ToolName: "Bash",
			Input:    string(toolInputJSON),
			Status:   "ok",
		}},
	})
	if err != nil {
		t.Fatal(err)
	}

	reg := runtime.NewDefaultRegistry()
	eng := engine.New(st, reg)
	eng.SetCLIEnv("", "", filepath.Join(base, "db"))
	scratch, err := engine.TopicScratchDir(eng.DataPath(), mainRepo, tp.ID)
	if err != nil {
		t.Fatal(err)
	}
	srv := New(st, eng, reg)
	defer srv.Close()
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	// GET /api/v1/topics/{id}/worktrees (full) & ?summary=1 (skip per-worktree git status/merge-base/githubOrigin).
	var payload, sumPayload struct {
		Repos []projectWorktreesView `json:"repos"`
	}
	endpoint := "/api/v1/topics/" + tp.ID + "/worktrees"
	getJSON(t, srv.Handler(), endpoint, &payload, withLocal)
	if len(payload.Repos) != 1 || !payload.Repos[0].IsGitRepo || !payload.Repos[0].GitHub {
		t.Fatalf("unexpected repos payload: %+v", payload.Repos)
	}
	wts := payload.Repos[0].Worktrees
	if len(wts) != 4 {
		t.Fatalf("expected 4 worktrees (3 derived + 1 main), got %d: %+v", len(wts), wts)
	}

	byBranch := map[string]worktreeEntryView{}
	for _, w := range wts {
		byBranch[w.Branch] = w
	}

	if !byBranch["main"].IsMain || byBranch["main"].Lifecycle != "main" || byBranch["main"].Removable {
		t.Fatalf("unexpected main worktree: %+v", byBranch["main"])
	}
	if byBranch["fix/already-merged"].Lifecycle != "merged" || !byBranch["fix/already-merged"].Removable {
		t.Fatalf("expected merged worktree to be removable: %+v", byBranch["fix/already-merged"])
	}
	if byBranch["feat/dirty-wip"].Lifecycle != "dirty" || byBranch["feat/dirty-wip"].Removable {
		t.Fatalf("expected dirty worktree to be pending and non-removable: %+v", byBranch["feat/dirty-wip"])
	}
	pendingWT := byBranch["feat/worktree-panel"]
	if pendingWT.Lifecycle != "unmerged" || pendingWT.Removable {
		t.Fatalf("expected unmerged worktree pending: %+v", pendingWT)
	}
	if pendingWT.TopicID != tp.ID || !pendingWT.IsCurrentTopic || len(pendingWT.Agents) != 1 || pendingWT.Agents[0].AgentID != "claude" {
		t.Fatalf("expected automatic topic+agent attribution on feat/worktree-panel, got: %+v", pendingWT)
	}

	getJSON(t, srv.Handler(), endpoint+"?summary=1", &sumPayload, withLocal)
	if len(sumPayload.Repos) != 1 || sumPayload.Repos[0].GitHub || len(sumPayload.Repos[0].Worktrees) != 4 {
		t.Fatalf("unexpected summary payload: %+v", sumPayload.Repos)
	}
	for _, w := range sumPayload.Repos[0].Worktrees {
		wantLC := ""
		if w.IsMain {
			wantLC = "main"
		}
		if w.Lifecycle != wantLC || w.Removable {
			t.Fatalf("unexpected summary worktree state: %+v", w)
		}
		if w.Branch == "feat/worktree-panel" && (w.TopicID != tp.ID || !w.IsCurrentTopic || !w.Browsable || len(w.Agents) != 1) {
			t.Fatalf("summary lost attribution/browsable metadata: %+v", w)
		}
	}

	// Verify file preview inside linked worktree is permitted.
	fileResp, err := http.Get(ts.URL + "/api/v1/topics/" + tp.ID + "/file?path=" + url.QueryEscape(pendingFile))
	if err != nil {
		t.Fatal(err)
	}
	fileResp.Body.Close()
	if fileResp.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 previewing worktree file, got %d", fileResp.StatusCode)
	}

	alias := filepath.Join(t.TempDir(), "repo-alias")
	if err := os.Symlink(mainRepo, alias); err != nil {
		if goruntime.GOOS != "windows" {
			t.Fatal(err)
		}
		if out, err := procutil.Command("cmd", "/c", "mklink", "/J", alias, mainRepo).CombinedOutput(); err != nil {
			t.Fatal(string(out), err)
		}
	}
	// Attempt to remove main, dirty, and merged in one call: only merged should be removed!
	reqBody, _ := json.Marshal(map[string]any{
		"projectId": proj.ID,
		"paths":     []string{alias, wtDirty, wtMerged},
	})
	rmResp, err := http.Post(ts.URL+"/api/v1/topics/"+tp.ID+"/worktrees/remove", "application/json", bytes.NewReader(reqBody))
	if err != nil {
		t.Fatal(err)
	}
	defer rmResp.Body.Close()
	if rmResp.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 from remove, got %d", rmResp.StatusCode)
	}
	var rmPayload struct {
		Removed []string `json:"removed"`
		Failed  []struct {
			Path  string `json:"path"`
			Error string `json:"error"`
		} `json:"failed"`
		Repos []projectWorktreesView `json:"repos"`
	}
	if err := json.NewDecoder(rmResp.Body).Decode(&rmPayload); err != nil {
		t.Fatal(err)
	}
	if len(rmPayload.Removed) != 1 || canonicalPath(rmPayload.Removed[0]) != canonicalPath(wtMerged) {
		t.Fatalf("expected only merged worktree removed, got removed=%v failed=%+v", rmPayload.Removed, rmPayload.Failed)
	}
	if len(rmPayload.Failed) != 2 {
		t.Fatalf("expected 2 failures (main + dirty), got %+v", rmPayload.Failed)
	}
	if _, statErr := os.Stat(wtMerged); !os.IsNotExist(statErr) {
		t.Fatalf("expected removed worktree dir to be gone, stat err=%v", statErr)
	}
	if len(rmPayload.Repos) != 1 || len(rmPayload.Repos[0].Worktrees) != 3 {
		t.Fatalf("expected 3 remaining worktrees after removal, got %+v", rmPayload.Repos)
	}
	if _, err := os.Stat(scratch); err != nil {
		t.Fatal("partial removal deleted scratch", err)
	}
	mustRunGit(t, mainRepo, "worktree", "remove", wtPending)
	mustRunGit(t, wtDirty, "add", "draft.txt")
	mustRunGit(t, wtDirty, "commit", "-m", "finish")
	mustRunGit(t, mainRepo, "merge", "--ff-only", "feat/dirty-wip")
	reqBody, _ = json.Marshal(map[string]any{"projectId": proj.ID, "paths": []string{wtDirty}})
	last, err := http.Post(ts.URL+"/api/v1/topics/"+tp.ID+"/worktrees/remove", "application/json", bytes.NewReader(reqBody))
	if err != nil {
		t.Fatal(err)
	}
	defer last.Body.Close()
	if _, err := os.Stat(scratch); last.StatusCode != http.StatusOK || !os.IsNotExist(err) {
		t.Fatal("final removal left scratch", last.StatusCode, err)
	}
}

func TestWorktreeOwnershipNeedsRealWork(t *testing.T) {
	t.Parallel()
	base := canonicalPath(t.TempDir())
	repo, wt := filepath.Join(base, "repo"), filepath.Join(base, "wt")
	list := []parsedWorktree{{Path: repo, Branch: "main", IsMain: true}, {Path: wt, Branch: "fix/caret"}}
	canon := []string{repo, wt}
	touch := engine.WorktreeUse{Paths: []string{filepath.Join(wt, "a.go")}}
	created := []engine.WorktreeUse{{Paths: []string{wt}, Created: []string{wt}}}
	sig := func(topic string, working bool, uses ...engine.WorktreeUse) engine.WorktreeAgentSignal {
		s := engine.WorktreeAgentSignal{TopicID: topic, AgentID: topic, Working: working, Uses: uses}
		if working {
			s.Roots, s.Paths = []string{repo}, []string{wt}
		}
		return s
	}
	for _, tc := range []struct {
		name        string
		signals     []engine.WorktreeAgentSignal
		owner       string
		current     bool
		inUse       bool
		workingMain bool
	}{
		{name: "viewer only glanced", signals: []engine.WorktreeAgentSignal{sig("viewer", false, touch), sig("maker", false, created...)}, owner: "maker"},
		{name: "glance with no known owner", signals: []engine.WorktreeAgentSignal{sig("viewer", false, touch, touch)}},
		{name: "live glance blocks removal only", signals: []engine.WorktreeAgentSignal{sig("viewer", true, touch), sig("maker", false, created...)}, owner: "maker", inUse: true, workingMain: true},
		{name: "live topic mounted on it", signals: []engine.WorktreeAgentSignal{{TopicID: "viewer", AgentID: "a", Working: true, Roots: []string{repo, wt}}}, inUse: true, workingMain: true},
		{name: "teammates add up", signals: []engine.WorktreeAgentSignal{
			{TopicID: "viewer", AgentID: "a", Uses: []engine.WorktreeUse{touch, touch}}, {TopicID: "viewer", AgentID: "b", Uses: []engine.WorktreeUse{touch}},
		}, owner: "viewer", current: true},
		{name: "viewer took the work over", signals: []engine.WorktreeAgentSignal{sig("maker", false, created...), sig("viewer", false, touch, touch, touch)}, owner: "viewer", current: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			got := attributeWorktreeSignals(list, canon, tc.signals, "viewer", nil)
			if b := got[1]; b.topicID != tc.owner || b.isCurrent != tc.current || b.inUse != tc.inUse {
				t.Fatalf("worktree = owner %q current %v inUse %v", b.topicID, b.isCurrent, b.inUse)
			}
			if working := len(got[0].workingActs) > 0; working != tc.workingMain {
				t.Fatalf("main working = %v", working)
			}
		})
	}
}

func TestParentRepoDiscoveryAndAccess(t *testing.T) {
	t.Parallel()
	base := t.TempDir()
	for _, name := range []string{"one", "two"} {
		mustRunGit(t, base, "init", "-b", "main", name)
		mustRunGit(t, filepath.Join(base, name), "commit", "--allow-empty", "-m", "start")
	}
	one := filepath.Join(base, "one")
	outside := filepath.Join(t.TempDir(), "external")
	for _, path := range []string{outside, filepath.Join(base, "inside")} {
		mustRunGit(t, one, "worktree", "add", "--detach", path)
	}
	projects := []store.Project{{ID: "parent", Path: base}}
	s := new(Server)
	if roots := s.topicWorktreeRoots(t.Context(), store.Topic{Projects: projects}); len(roots) != 0 {
		t.Fatal(roots)
	}
	views := s.inspectRepos(t.Context(), projects, "topic")
	if len(views) != 2 || len(views[0].Worktrees) != 3 {
		t.Fatal(views)
	}
	for _, w := range views[0].Worktrees {
		if w.Browsable == (canonicalPath(w.Path) == canonicalPath(outside)) {
			t.Fatal(w)
		}
	}
	projects = append(projects, store.Project{ID: "exact", Path: one})
	if repos, err := discoverRepos(t.Context(), projects); err != nil || len(repos) != 2 || repos[0].project.ID != "exact" {
		t.Fatal(repos)
	}
}

func TestRepoDiscoveryIsolatesFailures(t *testing.T) {
	t.Parallel()
	base := t.TempDir()
	projects := []store.Project{{Path: base}}
	if repos, err := discoverRepos(t.Context(), projects); err != nil || len(repos) != 0 {
		t.Fatal(repos, err)
	}
	mustRunGit(t, base, "init", "-b", "main", "valid")
	broken := filepath.Join(base, "broken")
	if err := os.Mkdir(broken, 0755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(broken, ".git"), []byte("gitdir: missing"), 0600); err != nil {
		t.Fatal(err)
	}
	if repos, err := discoverRepos(t.Context(), projects); err == nil || len(repos) != 1 || filepath.Base(repos[0].path) != "valid" {
		t.Fatal(repos, err)
	}
}

func TestWorktreeContainerVisibility(t *testing.T) {
	t.Parallel()
	parent := t.TempDir()
	dir := filepath.Join(parent, "worktrees")
	if err := os.MkdirAll(filepath.Join(dir, "left"), 0755); err != nil {
		t.Fatal(err)
	}
	projects := []store.Project{{ID: "parent", Path: parent}}
	check := func(n int) {
		t.Helper()
		repos, err := discoverRepos(t.Context(), projects)
		if err != nil {
			t.Fatal(err)
		}
		items := untrackedEntries(repos, projects)
		if len(items) != n || n > 0 && items[0].Name != "left" {
			t.Fatal(items)
		}
	}
	check(0)
	repo := filepath.Join(parent, "repo")
	mustRunGit(t, parent, "init", "-b", "main", repo)
	mustRunGit(t, repo, "commit", "--allow-empty", "-m", "base")
	mustRunGit(t, repo, "worktree", "add", "-b", "feature", filepath.Join(dir, "registered"))
	projects = append(projects, store.Project{ID: "exact", Path: repo})
	check(1)
	projects = append(projects, store.Project{ID: "plain", Path: filepath.Join(dir, "left")})
	check(0)
	projects = projects[:len(projects)-1]
	mustRunGit(t, parent, "init", "-b", "main", dir)
	check(0)
}

func TestWorktreeWithoutCommitsIsNotMerged(t *testing.T) {
	t.Parallel()
	repo := filepath.Join(t.TempDir(), "repo")
	mustRunGit(t, filepath.Dir(repo), "init", "-b", "main", repo)
	mustRunGit(t, repo, "commit", "--allow-empty", "-m", "base")
	add := func(name string, args ...string) string {
		path := repo + "-" + name
		mustRunGit(t, repo, append([]string{"worktree", "add", path}, args...)...)
		return path
	}
	add("fresh", "-b", "fresh")
	synced := add("synced", "-b", "synced")
	add("detached", "--detach")
	renamed := add("renamed", "-b", "draft")
	expired := add("expired", "-b", "expired")
	merged := add("merged", "-b", "merged")
	mustRunGit(t, merged, "commit", "--allow-empty", "-m", "merge notes: Fast-forward")
	mustRunGit(t, repo, "merge", "--ff-only", "merged")
	mustRunGit(t, synced, "merge", "main")
	mustRunGit(t, renamed, "rebase", "main")
	mustRunGit(t, renamed, "branch", "-m", "renamed")
	mustRunGit(t, expired, "reflog", "expire", "--expire=all", "refs/heads/expired")

	views := new(Server).inspectRepos(t.Context(), []store.Project{{ID: "p", Path: repo}}, "tp")
	got := map[string]string{}
	for _, w := range views[0].Worktrees {
		if !w.IsMain && !w.Removable {
			t.Errorf("%s is not removable", w.DirName)
		}
		got[strings.TrimPrefix(w.DirName, "repo-")] = w.Lifecycle
	}
	want := map[string]string{"repo": "main", "fresh": "no_commits", "synced": "no_commits", "renamed": "no_commits", "detached": "no_commits", "expired": "merged", "merged": "merged"}
	if !maps.Equal(got, want) {
		t.Fatalf("lifecycles = %v, want %v", got, want)
	}
}

func TestCanonicalPathSkipsEvalSymlinksForUNC(t *testing.T) {
	t.Parallel()
	// On Windows, invoking filepath.EvalSymlinks on an unreachable UNC path blocks ~21s per call.
	for _, raw := range []string{
		`//192.0.2.1/nonexistent-share/repo`,
		`\\192.0.2.1\nonexistent-share\repo`,
	} {
		done := make(chan string, 1)
		go func(p string) {
			done <- canonicalPath(p)
		}(raw)
		select {
		case got := <-done:
			if got == "" {
				t.Fatalf("canonicalPath(%q) returned empty string", raw)
			}
		case <-time.After(1 * time.Second):
			t.Fatalf("canonicalPath(%q) blocked (likely called EvalSymlinks on UNC path)", raw)
		}
	}
}

func TestFinishBranchMergedIntoLocalMainDespiteUpstream(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	repo := t.TempDir()
	upstream := t.TempDir()
	mustRunGit(t, upstream, "init", "--bare", "-b", "main")
	mustRunGit(t, repo, "init", "-b", "main")
	mustRunGit(t, repo, "commit", "--allow-empty", "-m", "base")
	base := mustRunGitOutput(t, repo, "rev-parse", "HEAD")
	mustRunGit(t, repo, "remote", "add", "origin", upstream)
	mustRunGit(t, repo, "update-ref", "refs/remotes/origin/main", base)

	featurePath := filepath.Join(t.TempDir(), "feature")
	mustRunGit(t, repo, "worktree", "add", "-b", "feature", featurePath)
	mustRunGit(t, featurePath, "commit", "--allow-empty", "-m", "feature")
	head := mustRunGitOutput(t, featurePath, "rev-parse", "HEAD")
	mustRunGit(t, repo, "config", "branch.feature.remote", "origin")
	mustRunGit(t, repo, "config", "branch.feature.merge", "refs/heads/main")
	mustRunGit(t, repo, "merge", "--ff-only", "feature")
	// The branch tracks origin/main, which still lags behind the merged local main.
	mustRunGit(t, repo, "worktree", "remove", featurePath)

	var result storage.BranchResult
	finishBranch(ctx, repo, "main", worktreeEntryView{Head: head, Branch: "feature"}, &result)
	if result.BranchStatus != "deleted" || result.BranchReason != "" {
		t.Fatalf("expected merged branch deleted despite stale upstream, got %+v", result)
	}
	if _, err := runGit(ctx, repo, "show-ref", "--verify", "refs/heads/feature"); err == nil {
		t.Fatal("feature branch survived")
	}
}

func TestFinishBranchKeepsUnmergedBranch(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	repo := t.TempDir()
	mustRunGit(t, repo, "init", "-b", "main")
	mustRunGit(t, repo, "commit", "--allow-empty", "-m", "base")

	featurePath := filepath.Join(t.TempDir(), "feature")
	mustRunGit(t, repo, "worktree", "add", "-b", "feature", featurePath)
	mustRunGit(t, featurePath, "commit", "--allow-empty", "-m", "feature")
	head := mustRunGitOutput(t, featurePath, "rev-parse", "HEAD")
	mustRunGit(t, repo, "worktree", "remove", featurePath)

	var result storage.BranchResult
	finishBranch(ctx, repo, "main", worktreeEntryView{Head: head, Branch: "feature"}, &result)
	if result.BranchStatus != "kept" || result.BranchReason == "" {
		t.Fatalf("expected unmerged branch kept, got %+v", result)
	}
	if got := mustRunGitOutput(t, repo, "rev-parse", "--verify", "refs/heads/feature"); got != head {
		t.Fatalf("feature ref moved: got %s want %s", got, head)
	}
}

func TestFinishBranchRejectsMovedRef(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	repo := t.TempDir()
	mustRunGit(t, repo, "init", "-b", "main")
	mustRunGit(t, repo, "commit", "--allow-empty", "-m", "first")
	first := mustRunGitOutput(t, repo, "rev-parse", "HEAD")
	mustRunGit(t, repo, "commit", "--allow-empty", "-m", "second")
	mustRunGit(t, repo, "branch", "feature")
	featureHead := mustRunGitOutput(t, repo, "rev-parse", "refs/heads/feature")

	// wt.Head is still an ancestor of main, but the branch ref has moved past it.
	var result storage.BranchResult
	finishBranch(ctx, repo, "main", worktreeEntryView{Head: first, Branch: "feature"}, &result)
	if result.BranchStatus != "kept" || result.BranchReason == "" {
		t.Fatalf("expected moved branch ref kept, got %+v", result)
	}
	if got := mustRunGitOutput(t, repo, "rev-parse", "--verify", "refs/heads/feature"); got != featureHead {
		t.Fatalf("feature ref changed: got %s want %s", got, featureHead)
	}
}

func TestFinishBranchWithDetachedMain(t *testing.T) {
	t.Parallel()
	for _, tc := range []struct {
		name string
		// parsed mirrors production: parseGitWorktreePorcelain fills a detached
		// main worktree's Branch with the short SHA, which flows into finishBranch.
		parsed bool
	}{
		{name: "short_sha_from_parsed_worktree", parsed: true},
		{name: "empty_main_branch", parsed: false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			ctx := t.Context()
			repo := t.TempDir()
			mustRunGit(t, repo, "init", "-b", "main")
			mustRunGit(t, repo, "commit", "--allow-empty", "-m", "base")
			mustRunGit(t, repo, "checkout", "--detach", "HEAD")
			head := mustRunGitOutput(t, repo, "rev-parse", "HEAD")
			mustRunGit(t, repo, "branch", "feature", head)

			mainBranch := ""
			if tc.parsed {
				_, list, err := listProjectGitWorktrees(ctx, repo)
				if err != nil || len(list) == 0 || !list[0].Detached {
					t.Fatalf("expected detached main worktree in list, got %+v err=%v", list, err)
				}
				mainBranch = list[0].Branch
				if mainBranch == "" || mainBranch == "HEAD" || len(mainBranch) != 7 {
					t.Fatalf("expected 7-char short SHA placeholder for detached main, got %q", mainBranch)
				}
			}

			var result storage.BranchResult
			finishBranch(ctx, repo, mainBranch, worktreeEntryView{Head: head, Branch: "feature"}, &result)
			if result.BranchStatus != "deleted" || result.BranchReason != "" {
				t.Fatalf("expected branch merged into detached main HEAD deleted, got %+v", result)
			}
			if _, err := runGit(ctx, repo, "show-ref", "--verify", "refs/heads/feature"); err == nil {
				t.Fatal("feature branch survived")
			}
		})
	}
}

func TestFinishBranchProtectsMainAndInUseBranches(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	repo := t.TempDir()
	mustRunGit(t, repo, "init", "-b", "main")
	mustRunGit(t, repo, "commit", "--allow-empty", "-m", "base")
	head := mustRunGitOutput(t, repo, "rev-parse", "HEAD")

	var mainResult storage.BranchResult
	finishBranch(ctx, repo, "main", worktreeEntryView{Head: head, Branch: "main"}, &mainResult)
	if mainResult.BranchStatus != "kept" || mainResult.BranchReason != "protected" {
		t.Fatalf("expected main branch protected, got %+v", mainResult)
	}
	if _, err := runGit(ctx, repo, "show-ref", "--verify", "refs/heads/main"); err != nil {
		t.Fatal("main branch missing")
	}

	featurePath := filepath.Join(t.TempDir(), "feature")
	mustRunGit(t, repo, "worktree", "add", "-b", "feature", featurePath)
	var inUse storage.BranchResult
	finishBranch(ctx, repo, "main", worktreeEntryView{Head: head, Branch: "feature"}, &inUse)
	if inUse.BranchStatus != "kept" || inUse.BranchReason != "in_use" {
		t.Fatalf("expected in-use branch kept, got %+v", inUse)
	}
	if got := mustRunGitOutput(t, repo, "rev-parse", "--verify", "refs/heads/feature"); got != head {
		t.Fatalf("in-use feature ref changed: got %s want %s", got, head)
	}
}

func TestRepoWorktreeContainerScan(t *testing.T) {
	t.Parallel()
	parent := t.TempDir()
	repo := filepath.Join(parent, "demo")
	mustRunGit(t, parent, "init", "-b", "main", repo)
	mustRunGit(t, repo, "commit", "--allow-empty", "-m", "base")
	dir := repo + "-Worktrees"
	mustRunGit(t, repo, "worktree", "add", "-b", "feature", filepath.Join(dir, "registered"))
	if err := os.Mkdir(filepath.Join(dir, "left"), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "run.log"), []byte("log"), 0600); err != nil {
		t.Fatal(err)
	}
	p, r := store.Project{ID: "parent", Path: parent}, store.Project{ID: "repo", Path: repo}
	for _, projects := range [][]store.Project{{p}, {p, r}, {r, p}, {r}} {
		repos, err := discoverRepos(t.Context(), projects)
		if err != nil {
			t.Fatal(err)
		}
		items := untrackedEntries(repos, projects)
		if len(items) != 2 || !procutil.SamePath(items[0].Path, procutil.ResolveParent(filepath.Join(dir, "left"))) || !procutil.SamePath(items[1].Path, procutil.ResolveParent(filepath.Join(dir, "run.log"))) {
			t.Fatalf("%v: %+v", projects, items)
		}
	}
}

func TestWorktreeBareLayoutMixedParentAndCancellation(t *testing.T) {
	t.Parallel()
	ctx := t.Context()

	// 1. Bare repo with linked worktrees nested inside project.git (project.git/main & project.git/task).
	bare := filepath.Join(t.TempDir(), "project.git")
	mustRunGit(t, filepath.Dir(bare), "init", "--bare", "-b", "main", bare)
	mainWT, taskWT := filepath.Join(bare, "main"), filepath.Join(bare, "task")
	mustRunGit(t, bare, "worktree", "add", "--orphan", "-b", "main", mainWT)
	mustRunGit(t, mainWT, "commit", "--allow-empty", "-m", "base")
	mustRunGit(t, mainWT, "worktree", "add", "-b", "feat/task", taskWT)

	s := new(Server)
	mainProj := []store.Project{{ID: "p-main", Name: "main", Path: mainWT}}
	if views := s.inspectRepos(ctx, mainProj, "tp"); len(views) != 1 || len(views[0].Worktrees) != 2 {
		t.Fatalf("expected 2 worktrees for bare-nested worktree, got %+v", views)
	}
	if statuses := s.inspectTopicGitRepos(ctx, store.Topic{ID: "tp", Projects: mainProj}, "working"); len(statuses) != 2 {
		t.Fatalf("expected 2 git statuses for bare-nested worktree, got %+v", statuses)
	}
	if roots := s.topicWorktreeRoots(ctx, store.Topic{Projects: []store.Project{{ID: "bare", Path: bare}}}); len(roots) != 0 {
		t.Fatalf("bare repo root must not inherit sibling roots: %v", roots)
	}

	// 2. Mixed parent + child attachment keeps attribution parity between /worktrees and /git/status.
	parent := t.TempDir()
	child := filepath.Join(parent, "repo")
	mustRunGit(t, parent, "init", "-b", "main", child)
	mustRunGit(t, child, "commit", "--allow-empty", "-m", "base")
	wt := filepath.Join(parent, "repo-wt")
	mustRunGit(t, child, "worktree", "add", "-b", "feat/mixed", wt)

	st, err := store.OpenTest(filepath.Join(t.TempDir(), "clowder.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	if _, err := st.CreateAgent(ctx, store.Agent{ID: "claude", Name: "claude", DisplayName: "Claude", Adapter: "claude", Available: true}); err != nil {
		t.Fatal(err)
	}
	pParent, _ := st.EnsureProject(ctx, "parent", parent)
	pChild, _ := st.EnsureProject(ctx, "repo", child)
	tpParentOnly, _ := st.CreateTopic(ctx, store.Topic{Title: "parent-only"}, []string{pParent.ID})
	_, _ = st.CreateMessage(ctx, store.Message{
		TopicID: tpParentOnly.ID, SenderType: store.SenderAgent, AgentID: "claude",
		ToolEvents: []store.ToolEvent{{ID: "u", Type: "tool_use", ToolName: "Bash", Input: "git worktree add \"" + wt + "\" -b feat/mixed"}}, Status: store.StatusComplete,
	})
	srv := &Server{store: st, engine: engine.New(st, runtime.NewDefaultRegistry())}
	mixedProjects := []store.Project{pParent, pChild}
	wtViews := srv.inspectRepos(ctx, mixedProjects, "tp-mixed")
	gitStatuses := srv.inspectTopicGitRepos(ctx, store.Topic{ID: "tp-mixed", Projects: mixedProjects}, "working")
	var wtTopic, gitTopic string
	for _, w := range wtViews[0].Worktrees {
		if !w.IsMain {
			wtTopic = w.TopicID
		}
	}
	for _, gs := range gitStatuses {
		if gs.IsWorktree {
			gitTopic = gs.TopicID
		}
	}
	if wtTopic != tpParentOnly.ID || gitTopic != tpParentOnly.ID {
		t.Fatalf("attribution mismatch on mixed mount: worktrees=%q git/status=%q want=%q", wtTopic, gitTopic, tpParentOnly.ID)
	}

	// 3. Pre-canceled context aborts views cleanly.
	canceled, cancel := context.WithCancel(ctx)
	cancel()
	inspection, _ := srv.prepareRepos(ctx, []store.Project{pChild}, "tp")
	if views := inspection.views(canceled, "tp", nil); len(views) != 0 {
		t.Fatalf("expected canceled views to stop early, got %+v", views)
	}
}
