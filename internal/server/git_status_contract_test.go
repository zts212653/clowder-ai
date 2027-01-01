package server

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func runTestGit(t *testing.T, dir string, args ...string) string {
	t.Helper()
	cmd := exec.Command("git", append([]string{"-C", dir}, args...)...)
	cmd.Env = append(os.Environ(),
		"GIT_AUTHOR_NAME=Test",
		"GIT_AUTHOR_EMAIL=test@example.com",
		"GIT_COMMITTER_NAME=Test",
		"GIT_COMMITTER_EMAIL=test@example.com",
		"LC_MESSAGES=C",
		"LANGUAGE=C",
	)
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("git %v failed: %v\n%s", args, err, string(out))
	}
	return string(out)
}

func TestInspectGitRepoStatusSubprocessBudgetAndNoCache(t *testing.T) {
	t.Parallel()
	ctx := context.Background()

	// 1. Non-git directory runs exactly 1 git command and reports IsGitRepo=false without error.
	nonGitDir := t.TempDir()
	// Prevent git from walking above the temp dir into a stray ancestor repo
	// (e.g. %USERPROFILE%\.git on Windows where %TEMP% lives under %USERPROFILE%).
	ceilingDir := filepath.Dir(nonGitDir)
	var calls [][]string
	countingRunner := func(ctx context.Context, dir string, args ...string) ([]byte, error) {
		calls = append(calls, append([]string(nil), args...))
		if dir == nonGitDir {
			fullArgs := append([]string{"-C", dir, "-c", "core.quotepath=false", "-c", "core.fsmonitor=false"}, args...)
			cmd := procutil.CommandContext(ctx, "git", fullArgs...)
			cmd.Env = append(gitCommandEnv(), "GIT_CEILING_DIRECTORIES="+ceilingDir)
			return cmd.Output()
		}
		return runGit(ctx, dir, args...)
	}
	nonGitStatus := inspectGitRepoStatusWithRunner(ctx, store.Project{ID: "p0", Name: "nogit", Path: nonGitDir}, countingRunner)
	if nonGitStatus.IsGitRepo || nonGitStatus.Error != "" || len(calls) != 1 {
		t.Fatalf("unexpected non-git status: %+v calls=%v", nonGitStatus, calls)
	}

	// 2. Clean git repository runs exactly 1 git command (porcelain v2) and skips both diff --numstat calls.
	repo := t.TempDir()
	runTestGit(t, repo, "init", "-b", "main")
	if err := os.WriteFile(filepath.Join(repo, "a.txt"), []byte("line1\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	runTestGit(t, repo, "add", ".")
	runTestGit(t, repo, "commit", "-m", "init")

	proj := store.Project{ID: "p1", Name: "repo", Path: repo}
	calls = nil
	clean := inspectGitRepoStatusWithRunner(ctx, proj, countingRunner)
	if !clean.IsGitRepo || clean.Branch != "main" || len(clean.Files) != 0 {
		t.Fatalf("unexpected clean status: %+v", clean)
	}
	if len(calls) != 1 || calls[0][0] != "status" {
		t.Fatalf("clean repo must invoke only 1 git status subprocess and skip diff --numstat, got calls=%v", calls)
	}

	// 3. Untracked-only workspace also skips diff --numstat (1 subprocess total) and still counts text lines.
	if err := os.WriteFile(filepath.Join(repo, "draft.txt"), []byte("one\ntwo\nthree\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	calls = nil
	untracked := inspectGitRepoStatusWithRunner(ctx, proj, countingRunner)
	if len(calls) != 1 {
		t.Fatalf("untracked-only repo must skip diff --numstat, got calls=%v", calls)
	}
	if len(untracked.Files) != 1 || untracked.Files[0].Status != "U" || untracked.Files[0].Additions != 3 {
		t.Fatalf("unexpected untracked status: %+v", untracked.Files)
	}
	_ = os.Remove(filepath.Join(repo, "draft.txt"))

	// 4. Unstaged-only tracked modification runs 2 subprocesses (status + unstaged diff --numstat -z, skipping --cached).
	if err := os.WriteFile(filepath.Join(repo, "a.txt"), []byte("line1\nline2\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	calls = nil
	unstaged := inspectGitRepoStatusWithRunner(ctx, proj, countingRunner)
	if len(calls) != 2 || calls[1][0] != "diff" || strings.Join(calls[1], " ") != "diff --numstat -z" {
		t.Fatalf("unstaged-only repo expected [status, diff --numstat -z], got calls=%v", calls)
	}
	if len(unstaged.Files) != 1 || unstaged.Files[0].Additions != 1 || unstaged.Files[0].Deletions != 0 {
		t.Fatalf("unexpected unstaged diff stats: %+v", unstaged.Files)
	}

	// 5. Staged-only modification runs 2 subprocesses (status + diff --cached --numstat -z, skipping unstaged diff).
	runTestGit(t, repo, "add", "a.txt")
	calls = nil
	staged := inspectGitRepoStatusWithRunner(ctx, proj, countingRunner)
	if len(calls) != 2 || strings.Join(calls[1], " ") != "diff --cached --numstat -z" {
		t.Fatalf("staged-only repo expected [status, diff --cached --numstat -z], got calls=%v", calls)
	}
	if len(staged.Files) != 1 || !staged.Files[0].Staged || staged.Files[0].Unstaged || staged.Files[0].Additions != 1 {
		t.Fatalf("unexpected staged status: %+v", staged.Files)
	}

	// 6. HTTP endpoint must NOT cache status across consecutive refreshes.
	runTestGit(t, repo, "commit", "-m", "clean again")
	ts, tp, cleanup := setupTopicServerWithRepo(t, repo)
	defer cleanup()

	fetchStatus := func() gitRepoStatus {
		resp, err := http.Get(ts.URL + "/api/v1/topics/" + tp.ID + "/git/status")
		if err != nil || resp.StatusCode != http.StatusOK {
			t.Fatalf("GET git/status failed: err=%v resp=%v", err, resp)
		}
		defer resp.Body.Close()
		var out struct {
			Repos []gitRepoStatus `json:"repos"`
		}
		if err := json.NewDecoder(resp.Body).Decode(&out); err != nil {
			t.Fatalf("decode git/status: %v", err)
		}
		if len(out.Repos) != 1 {
			t.Fatalf("expected 1 repo, got %d", len(out.Repos))
		}
		return out.Repos[0]
	}

	s1 := fetchStatus()
	if len(s1.Files) != 0 {
		t.Fatalf("expected clean repo on first fetch, got %+v", s1.Files)
	}
	if err := os.WriteFile(filepath.Join(repo, "fresh.txt"), []byte("hello\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	s2 := fetchStatus()
	if len(s2.Files) != 1 || s2.Files[0].RelPath != "fresh.txt" {
		t.Fatalf("git/status must not return cached stale state, got %+v", s2.Files)
	}
}

func TestInspectGitRepoStatusRealGitEdgeCases(t *testing.T) {
	t.Parallel()
	ctx := context.Background()

	// A. Unborn branch (initial repository with zero commits).
	unbornDir := t.TempDir()
	runTestGit(t, unbornDir, "init", "-b", "main")
	stUnborn := inspectGitRepoStatus(ctx, store.Project{ID: "u", Name: "unborn", Path: unbornDir})
	if !stUnborn.IsGitRepo || stUnborn.Branch != "main" || len(stUnborn.Files) != 0 {
		t.Fatalf("unexpected unborn repo status: %+v", stUnborn)
	}
	if err := os.MkdirAll(filepath.Join(unbornDir, "目录 空格"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(unbornDir, "目录 空格", "初始 文档.md"), []byte("第一行\n第二行\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	runTestGit(t, unbornDir, "add", ".")
	stUnbornStaged := inspectGitRepoStatus(ctx, store.Project{ID: "u", Name: "unborn", Path: unbornDir})
	if len(stUnbornStaged.Files) != 1 ||
		stUnbornStaged.Files[0].RelPath != "目录 空格/初始 文档.md" ||
		stUnbornStaged.Files[0].Status != "A" ||
		!stUnbornStaged.Files[0].Staged ||
		stUnbornStaged.Files[0].Additions != 2 {
		t.Fatalf("unexpected unborn staged UTF-8/space status: %+v", stUnbornStaged.Files)
	}

	// B. Upstream ahead/behind + UTF-8/spaces + rename (-z double NUL) + detached HEAD + merge conflict (u record).
	bare := t.TempDir()
	runTestGit(t, bare, "init", "--bare", "-b", "main")

	repo := t.TempDir()
	runTestGit(t, repo, "init", "-b", "main")
	runTestGit(t, repo, "remote", "add", "origin", bare)
	if err := os.MkdirAll(filepath.Join(repo, "中文 目录"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(repo, "中文 目录", "旧 名字.txt"), []byte("line1\nline2\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(repo, "conflict 冲突.txt"), []byte("base\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	runTestGit(t, repo, "add", ".")
	runTestGit(t, repo, "commit", "-m", "initial")
	runTestGit(t, repo, "push", "-u", "origin", "main")

	// Clone to create 1 commit on origin/main (so local will be behind=1).
	cloneDir := t.TempDir()
	cmd := exec.Command("git", "clone", bare, cloneDir)
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("git clone failed: %v\n%s", err, string(out))
	}
	if err := os.WriteFile(filepath.Join(cloneDir, "remote.txt"), []byte("r\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	runTestGit(t, cloneDir, "add", ".")
	runTestGit(t, cloneDir, "commit", "-m", "remote commit")
	runTestGit(t, cloneDir, "push", "origin", "main")

	// Create 2 local commits on main (ahead=2, behind=1).
	if err := os.WriteFile(filepath.Join(repo, "local1.txt"), []byte("l1\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	runTestGit(t, repo, "add", "local1.txt")
	runTestGit(t, repo, "commit", "-m", "local 1")
	if err := os.WriteFile(filepath.Join(repo, "local2.txt"), []byte("l2\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	runTestGit(t, repo, "add", "local2.txt")
	runTestGit(t, repo, "commit", "-m", "local 2")
	runTestGit(t, repo, "fetch", "origin")

	// Rename UTF-8+space file and edit 1 line, plus add an untracked UTF-8+space file.
	if err := os.MkdirAll(filepath.Join(repo, "新 目录 空格"), 0o755); err != nil {
		t.Fatal(err)
	}
	runTestGit(t, repo, "mv", "中文 目录/旧 名字.txt", "新 目录 空格/新 名字.txt")
	if err := os.WriteFile(filepath.Join(repo, "新 目录 空格", "新 名字.txt"), []byte("line1\nline2\nline3\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	runTestGit(t, repo, "add", "新 目录 空格/新 名字.txt")
	if err := os.WriteFile(filepath.Join(repo, "未跟踪 笔记.md"), []byte("笔记内容\n"), 0o644); err != nil {
		t.Fatal(err)
	}

	proj := store.Project{ID: "r1", Name: "edge", Path: repo}
	stAB := inspectGitRepoStatus(ctx, proj)
	if !stAB.IsGitRepo || stAB.Branch != "main" || stAB.Upstream != "origin/main" || stAB.Ahead != 2 || stAB.Behind != 1 {
		t.Fatalf("unexpected ahead/behind status: %+v", stAB)
	}
	byRel := map[string]gitChangeFile{}
	for _, f := range stAB.Files {
		byRel[f.RelPath] = f
	}
	renamed, ok := byRel["新 目录 空格/新 名字.txt"]
	if !ok || renamed.Status != "R" || renamed.OrigPath != "中文 目录/旧 名字.txt" || !renamed.Staged || renamed.Additions != 1 {
		t.Fatalf("unexpected renamed UTF-8/space entry: %+v (all=%+v)", renamed, stAB.Files)
	}
	untracked, ok := byRel["未跟踪 笔记.md"]
	if !ok || untracked.Status != "U" || untracked.Additions != 1 {
		t.Fatalf("unexpected untracked UTF-8/space entry: %+v", untracked)
	}

	// B2. Rename-then-delete (`2 RD ...`): must report Status="D" while keeping OrigPath and both staged/unstaged flags.
	if err := os.Remove(filepath.Join(repo, "新 目录 空格", "新 名字.txt")); err != nil {
		t.Fatal(err)
	}
	stRD := inspectGitRepoStatus(ctx, proj)
	var foundRD *gitChangeFile
	for i := range stRD.Files {
		if stRD.Files[i].RelPath == "新 目录 空格/新 名字.txt" {
			foundRD = &stRD.Files[i]
			break
		}
	}
	if foundRD == nil || foundRD.Status != "D" || foundRD.OrigPath != "中文 目录/旧 名字.txt" || !foundRD.Staged || !foundRD.Unstaged {
		t.Fatalf("rename-then-delete (RD) must report Status=D with OrigPath and staged+unstaged=true, got %+v (all=%+v)", foundRD, stRD.Files)
	}

	// Clean working tree before detached HEAD & merge conflict checks.
	runTestGit(t, repo, "reset", "--hard", "HEAD")
	_ = os.Remove(filepath.Join(repo, "未跟踪 笔记.md"))

	// C. Detached HEAD: Branch resolves to 7-char short OID (not "(detached)").
	shortHead := strings.TrimSpace(runTestGit(t, repo, "rev-parse", "--short=7", "HEAD"))
	runTestGit(t, repo, "checkout", "--detach", "HEAD")
	stDetached := inspectGitRepoStatus(ctx, proj)
	if !stDetached.IsGitRepo || stDetached.Branch != shortHead || stDetached.Branch == "(detached)" {
		t.Fatalf("expected detached branch=%q, got %+v", shortHead, stDetached)
	}

	// D. Merge conflict (`u` record).
	runTestGit(t, repo, "checkout", "main")
	runTestGit(t, repo, "checkout", "-b", "feature-conflict")
	if err := os.WriteFile(filepath.Join(repo, "conflict 冲突.txt"), []byte("feature side\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	runTestGit(t, repo, "add", "conflict 冲突.txt")
	runTestGit(t, repo, "commit", "-m", "feature edit")

	runTestGit(t, repo, "checkout", "main")
	if err := os.WriteFile(filepath.Join(repo, "conflict 冲突.txt"), []byte("main side\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	runTestGit(t, repo, "add", "conflict 冲突.txt")
	runTestGit(t, repo, "commit", "-m", "main edit")

	mergeCmd := exec.Command("git", "-C", repo, "merge", "feature-conflict")
	mergeCmd.Env = append(os.Environ(), "GIT_AUTHOR_NAME=Test", "GIT_AUTHOR_EMAIL=test@example.com", "GIT_COMMITTER_NAME=Test", "GIT_COMMITTER_EMAIL=test@example.com")
	if err := mergeCmd.Run(); err == nil {
		t.Fatalf("expected merge conflict error")
	}

	stConflict := inspectGitRepoStatus(ctx, proj)
	if len(stConflict.Files) != 1 {
		t.Fatalf("expected 1 conflicted file, got %+v", stConflict.Files)
	}
	cf := stConflict.Files[0]
	if cf.RelPath != "conflict 冲突.txt" || !cf.Conflicted || !cf.Staged || !cf.Unstaged {
		t.Fatalf("unexpected conflict file: %+v", cf)
	}
}

func TestParseGitPorcelainV2ZCopyAndDoubleNULConsumption(t *testing.T) {
	t.Parallel()
	// Verify copy (`2 C. ...`) double-NUL parsing even when the original path starts with
	// a record-type prefix like "1 " or "? " (would corrupt parsing if origPath token is not consumed).
	var buf bytes.Buffer
	records := []string{
		"# branch.oid 0123456789abcdef0123456789abcdef01234567",
		"# branch.head (detached)",
		"# branch.upstream origin/main",
		"# branch.ab +4 -2",
		"2 C. N... 100644 100644 100644 1111111 2222222 C100 复制 目录/目标 文件.txt",
		"? 伪装原路径.txt", // origPath for the `2` entry above; MUST be consumed, NOT treated as untracked!
		"2 CD N... 100644 100644 000000 1111111 2222222 C100 复制后删/目标.txt",
		"源 文件.txt",
		"1 .M N... 100644 100644 100644 1111111 2222222 普通 空格.go",
		"u UU N... 100644 100644 100644 100644 111 222 333 冲突 文件.go",
	}
	for _, r := range records {
		buf.WriteString(r)
		buf.WriteByte(0)
	}

	parsed := parseGitPorcelainV2Z("/repo", buf.Bytes())
	if parsed.branch != "0123456" || parsed.upstream != "origin/main" || parsed.ahead != 4 || parsed.behind != 2 {
		t.Fatalf("unexpected branch header parse: %+v", parsed)
	}
	if len(parsed.files) != 4 {
		t.Fatalf("expected exactly 4 files (origPath must be consumed), got %d: %+v", len(parsed.files), parsed.files)
	}
	byRel := map[string]gitChangeFile{}
	for _, f := range parsed.files {
		byRel[f.RelPath] = f
	}
	cp, ok := byRel["复制 目录/目标 文件.txt"]
	if !ok || cp.Status != "C" || cp.OrigPath != "? 伪装原路径.txt" || !cp.Staged || cp.Unstaged {
		t.Fatalf("unexpected copy entry: %+v", cp)
	}
	cd, ok := byRel["复制后删/目标.txt"]
	if !ok || cd.Status != "D" || cd.OrigPath != "源 文件.txt" || !cd.Staged || !cd.Unstaged {
		t.Fatalf("unexpected copy-then-delete (CD) entry: %+v", cd)
	}
	if _, leaked := byRel["伪装原路径.txt"]; leaked {
		t.Fatalf("origPath leaked as standalone untracked entry: %+v", parsed.files)
	}
	if mod, ok := byRel["普通 空格.go"]; !ok || mod.Status != "M" || mod.Staged || !mod.Unstaged {
		t.Fatalf("unexpected modified entry: %+v", mod)
	}
	if conf, ok := byRel["冲突 文件.go"]; !ok || !conf.Conflicted || !conf.Staged || !conf.Unstaged {
		t.Fatalf("unexpected conflict entry: %+v", conf)
	}
}

func TestTopicGitStatusAndDiffWorktrees(t *testing.T) {
	t.Parallel()

	base := t.TempDir()
	mainRepo := filepath.Join(base, "repo-main")
	if err := os.MkdirAll(mainRepo, 0o755); err != nil {
		t.Fatal(err)
	}
	runTestGit(t, mainRepo, "init", "-b", "main")
	for name, content := range map[string]string{
		"keep.txt":   "line1\n",
		"delete.txt": "bye\n",
		"old.txt":    "rename me\n",
	} {
		if err := os.WriteFile(filepath.Join(mainRepo, name), []byte(content), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	runTestGit(t, mainRepo, "add", ".")
	runTestGit(t, mainRepo, "commit", "-m", "initial")

	// Linked worktree 1: uncommitted tracked modification + untracked UTF-8/space file.
	wipTree := filepath.Join(base, "repo-wip")
	runTestGit(t, mainRepo, "worktree", "add", "-b", "feat/wip", wipTree)
	if err := os.WriteFile(filepath.Join(wipTree, "keep.txt"), []byte("line1\nwip edit\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(wipTree, "草稿 note.md"), []byte("a\nb\n"), 0o644); err != nil {
		t.Fatal(err)
	}

	// Linked worktree 2: clean working tree with 1 committed change ahead of main (A/M/D/R).
	committedTree := filepath.Join(base, "repo-committed")
	runTestGit(t, mainRepo, "worktree", "add", "-b", "fix/committed", committedTree)
	if err := os.WriteFile(filepath.Join(committedTree, "keep.txt"), []byte("line1\ncommitted edit\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(committedTree, "added.go"), []byte("package p\nvar X = 1\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.Remove(filepath.Join(committedTree, "delete.txt")); err != nil {
		t.Fatal(err)
	}
	runTestGit(t, committedTree, "mv", "old.txt", "renamed.txt")
	runTestGit(t, committedTree, "add", "-A")
	runTestGit(t, committedTree, "commit", "-m", "committed work")

	// Unrelated external git repo (must remain forbidden for git/diff).
	otherRepo := filepath.Join(base, "external-repo")
	if err := os.MkdirAll(otherRepo, 0o755); err != nil {
		t.Fatal(err)
	}
	runTestGit(t, otherRepo, "init", "-b", "main")
	if err := os.WriteFile(filepath.Join(otherRepo, "secret.txt"), []byte("nope\n"), 0o644); err != nil {
		t.Fatal(err)
	}

	ts, tp, cleanup := setupTopicServerWithRepo(t, mainRepo)
	defer cleanup()

	fetchStatus := func(scope string) map[string]gitRepoStatus {
		endpoint := ts.URL + "/api/v1/topics/" + tp.ID + "/git/status"
		if scope != "" {
			endpoint += "?scope=" + url.QueryEscape(scope)
		}
		resp, err := http.Get(endpoint)
		if err != nil || resp.StatusCode != http.StatusOK {
			t.Fatalf("GET git/status(%s) failed: err=%v resp=%v", scope, err, resp)
		}
		defer resp.Body.Close()
		var out struct {
			Repos []gitRepoStatus `json:"repos"`
		}
		if err := json.NewDecoder(resp.Body).Decode(&out); err != nil {
			t.Fatalf("decode git/status(%s): %v", scope, err)
		}
		byBranch := make(map[string]gitRepoStatus, len(out.Repos))
		for _, r := range out.Repos {
			byBranch[r.Branch] = r
		}
		return byBranch
	}

	// 1. Default working scope returns main + both linked worktrees.
	working := fetchStatus("")
	if len(working) != 3 {
		t.Fatalf("expected 3 worktrees in git/status, got %d: %+v", len(working), working)
	}
	if m := working["main"]; !m.IsMain || m.IsWorktree || len(m.Files) != 0 {
		t.Fatalf("unexpected main worktree status: %+v", m)
	}
	wip := working["feat/wip"]
	if !wip.IsWorktree || wip.IsMain || wip.DirName != "repo-wip" || wip.MainBranch != "main" || wip.AheadMain != 0 || len(wip.Files) != 2 {
		t.Fatalf("unexpected wip worktree status: %+v", wip)
	}
	com := working["fix/committed"]
	if !com.IsWorktree || com.AheadMain != 1 || len(com.Files) != 0 {
		t.Fatalf("expected clean committed worktree with AheadMain=1, got %+v", com)
	}

	// 2. Branch scope exposes committed A/M/D/R changes + merges untracked files.
	if err := os.WriteFile(filepath.Join(committedTree, "extra.txt"), []byte("untracked\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	branchView := fetchStatus("branch")
	comBranch := branchView["fix/committed"]
	byRel := make(map[string]gitChangeFile, len(comBranch.Files))
	for _, f := range comBranch.Files {
		byRel[f.RelPath] = f
	}
	if f, ok := byRel["added.go"]; !ok || f.Status != "A" || f.Additions != 2 {
		t.Fatalf("expected committed added.go in branch scope, got %+v (all=%+v)", f, comBranch.Files)
	}
	if f, ok := byRel["keep.txt"]; !ok || f.Status != "M" || f.Additions != 1 {
		t.Fatalf("expected committed keep.txt in branch scope, got %+v", f)
	}
	if f, ok := byRel["delete.txt"]; !ok || f.Status != "D" || f.Deletions != 1 {
		t.Fatalf("expected committed delete.txt in branch scope, got %+v", f)
	}
	if f, ok := byRel["renamed.txt"]; !ok || f.Status != "R" || f.OrigPath != "old.txt" {
		t.Fatalf("expected committed renamed.txt in branch scope, got %+v", f)
	}
	if f, ok := byRel["extra.txt"]; !ok || f.Status != "U" || f.Additions != 1 {
		t.Fatalf("expected untracked extra.txt preserved in branch scope, got %+v", f)
	}

	// 3. git/diff authorizes linked worktrees for working + untracked + branch-scope diffs (including deleted file).
	fetchDiff := func(repoPath, relPath, scope string) (int, map[string]any) {
		qs := url.Values{"repo": {repoPath}, "path": {relPath}}
		if scope != "" {
			qs.Set("scope", scope)
		}
		resp, err := http.Get(ts.URL + "/api/v1/topics/" + tp.ID + "/git/diff?" + qs.Encode())
		if err != nil {
			t.Fatalf("GET git/diff failed: %v", err)
		}
		defer resp.Body.Close()
		var out map[string]any
		_ = json.NewDecoder(resp.Body).Decode(&out)
		return resp.StatusCode, out
	}

	if code, body := fetchDiff(wipTree, "keep.txt", "working"); code != http.StatusOK || !strings.Contains(body["diff"].(string), "+wip edit") {
		t.Fatalf("expected 200 working diff on linked worktree, got code=%d body=%+v", code, body)
	}
	if code, body := fetchDiff(wipTree, "草稿 note.md", "working"); code != http.StatusOK || body["untracked"] != true {
		t.Fatalf("expected 200 untracked diff on linked worktree, got code=%d body=%+v", code, body)
	}
	if code, body := fetchDiff(committedTree, "added.go", "branch"); code != http.StatusOK || !strings.Contains(body["diff"].(string), "+var X = 1") {
		t.Fatalf("expected 200 branch diff for committed added file, got code=%d body=%+v", code, body)
	}
	if code, body := fetchDiff(committedTree, "delete.txt", "branch"); code != http.StatusOK || !strings.Contains(body["diff"].(string), "-bye") {
		t.Fatalf("expected 200 branch diff for committed deleted file, got code=%d body=%+v", code, body)
	}
	if code, _ := fetchDiff(otherRepo, "secret.txt", "working"); code != http.StatusForbidden {
		t.Fatalf("expected 403 for unrelated repo outside topic worktrees, got %d", code)
	}
}

func TestInspectGitBranchStatusCapsLargeDiffsAndSkipsNumstat(t *testing.T) {
	t.Parallel()
	var nsBuf bytes.Buffer
	for i := 0; i < maxGitBranchDiffFiles+100; i++ {
		nsBuf.WriteString("M\x00dir/file_")
		nsBuf.WriteString(strings.Repeat("0", 4))
		nsBuf.WriteString(string(rune('a' + i%26)))
		nsBuf.WriteString("_")
		nsBuf.WriteString(string(rune('0' + (i/100)%10)))
		nsBuf.WriteString(string(rune('0' + (i/10)%10)))
		nsBuf.WriteString(string(rune('0' + i%10)))
		nsBuf.WriteString(".go\x00")
	}
	var calls [][]string
	runner := func(_ context.Context, _ string, args ...string) ([]byte, error) {
		calls = append(calls, append([]string(nil), args...))
		switch {
		case len(args) > 0 && args[0] == "status":
			return []byte("# branch.head upstream-next\x00"), nil
		case len(args) > 0 && args[0] == "merge-base":
			return []byte("abc1234\n"), nil
		case len(args) >= 2 && args[0] == "diff" && args[1] == "--name-status":
			return nsBuf.Bytes(), nil
		default:
			t.Fatalf("unexpected git call when branch diff exceeds cap: %v", args)
			return nil, nil
		}
	}
	st := inspectGitBranchStatusWithRunner(context.Background(), store.Project{ID: "p1", Name: "repo", Path: "/repo"}, "mainhead", runner)
	if !st.FilesTruncated || st.TotalFiles != maxGitBranchDiffFiles+100 || len(st.Files) != maxGitBranchDiffFiles {
		t.Fatalf("expected capped branch diff (%d/%d truncated=true), got len=%d total=%d truncated=%v",
			maxGitBranchDiffFiles, maxGitBranchDiffFiles+100, len(st.Files), st.TotalFiles, st.FilesTruncated)
	}
	if len(calls) != 3 {
		t.Fatalf("expected exactly 3 git calls (status, merge-base, diff --name-status) skipping numstat, got %d: %v", len(calls), calls)
	}
}

func TestClassifyGitStatusError(t *testing.T) {
	t.Parallel()
	cases := []struct {
		name     string
		err      error
		wantCode string
		wantSub  string
	}{
		{"timeout", context.DeadlineExceeded, "timeout", "超时"},
		{"canceled", context.Canceled, "canceled", "取消"},
		{"lock", &exec.ExitError{Stderr: []byte("fatal: Unable to create '/repo/.git/index.lock': File exists.\n")}, "locked", "index.lock"},
		{"unsafe", &exec.ExitError{Stderr: []byte("fatal: detected dubious ownership in repository at '/repo'\n")}, "unsafe", "safe.directory"},
		{"perm", os.ErrPermission, "permission", "权限"},
		{"detail", &exec.ExitError{Stderr: []byte("fatal: bad index file sha1 signature\n")}, "unknown", "bad index file sha1 signature"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			st := inspectGitRepoStatusWithRunner(context.Background(), store.Project{ID: "p1", Name: "r", Path: "/repo"}, func(context.Context, string, ...string) ([]byte, error) {
				return nil, tc.err
			})
			if !st.IsGitRepo || st.ErrorCode != tc.wantCode || !strings.Contains(st.Error, tc.wantSub) {
				t.Fatalf("got code=%q err=%q, want code=%q containing %q", st.ErrorCode, st.Error, tc.wantCode, tc.wantSub)
			}
		})
	}
}

func TestTopicGitStatusAndDiffSubmodulesAndContainer(t *testing.T) {
	t.Parallel()

	initRepo := func(dir, file, content string) {
		if err := os.MkdirAll(dir, 0o755); err != nil {
			t.Fatal(err)
		}
		runTestGit(t, dir, "init", "-b", "main")
		if err := os.WriteFile(filepath.Join(dir, file), []byte(content), 0o644); err != nil {
			t.Fatal(err)
		}
		runTestGit(t, dir, "add", ".")
		runTestGit(t, dir, "commit", "-m", "init")
	}

	base := t.TempDir()
	mainRepo := filepath.Join(base, "super")
	initRepo(mainRepo, "root.txt", "root\n")

	// Create two initialized nested submodule repos + .gitmodules (plus uninitialized & escaping entries).
	alphaPath := filepath.Join(mainRepo, "libs", "alpha")
	betaPath := filepath.Join(mainRepo, "libs", "beta")
	initRepo(alphaPath, "a.go", "package alpha\n")
	initRepo(betaPath, "b.go", "package beta\n")
	if err := os.MkdirAll(filepath.Join(mainRepo, "libs", "uninit"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(mainRepo, "plain-dir"), 0o755); err != nil {
		t.Fatal(err)
	}
	outsideRepo := filepath.Join(base, "outside")
	initRepo(outsideRepo, "secret.txt", "nope\n")

	gitmodules := strings.Join([]string{
		`[submodule "libs/alpha"]`,
		`	path = libs/alpha`,
		`	url = https://example.com/alpha.git`,
		`[submodule "libs/beta"]`,
		`	path = libs/beta`,
		`	url = https://example.com/beta.git`,
		`[submodule "libs/uninit"]`,
		`	path = libs/uninit`,
		`	url = https://example.com/uninit.git`,
		`[submodule "escape"]`,
		`	path = ../outside`,
		`	url = https://example.com/outside.git`,
	}, "\n")
	if err := os.WriteFile(filepath.Join(mainRepo, ".gitmodules"), []byte(gitmodules), 0o644); err != nil {
		t.Fatal(err)
	}
	runTestGit(t, mainRepo, "add", ".gitmodules")
	runTestGit(t, mainRepo, "commit", "-m", "add gitmodules")

	// Modify tracked + add untracked file inside alpha submodule only.
	if err := os.WriteFile(filepath.Join(alphaPath, "a.go"), []byte("package alpha\nvar V = 1\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(alphaPath, "new.txt"), []byte("hello\n"), 0o644); err != nil {
		t.Fatal(err)
	}

	ts, tp, cleanup := setupTopicServerWithRepo(t, mainRepo)
	defer cleanup()

	resp, err := http.Get(ts.URL + "/api/v1/topics/" + tp.ID + "/git/status")
	if err != nil || resp.StatusCode != http.StatusOK {
		t.Fatalf("GET git/status failed: err=%v resp=%v", err, resp)
	}
	var statusOut struct {
		Repos []gitRepoStatus `json:"repos"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&statusOut); err != nil {
		t.Fatal(err)
	}
	_ = resp.Body.Close()

	byDir := make(map[string]gitRepoStatus, len(statusOut.Repos))
	for _, r := range statusOut.Repos {
		byDir[r.DirName] = r
	}
	if len(statusOut.Repos) != 3 {
		t.Fatalf("expected 3 repos (super + 2 initialized submodules), got %d: %+v", len(statusOut.Repos), statusOut.Repos)
	}
	alpha, ok := byDir["libs/alpha"]
	if !ok || !alpha.IsSubmodule || len(alpha.Files) != 2 {
		t.Fatalf("unexpected alpha submodule status: %+v", alpha)
	}
	beta, ok := byDir["libs/beta"]
	if !ok || !beta.IsSubmodule || len(beta.Files) != 0 {
		t.Fatalf("unexpected beta submodule status: %+v", beta)
	}
	if _, escaped := byDir["../outside"]; escaped {
		t.Fatalf("escaping submodule path must never be included")
	}

	// git/diff must authorize submodule files and reject external or non-git dirs.
	fetchDiff := func(repoPath, relPath string) (int, map[string]any) {
		qs := url.Values{"repo": {repoPath}, "path": {relPath}}
		r, err := http.Get(ts.URL + "/api/v1/topics/" + tp.ID + "/git/diff?" + qs.Encode())
		if err != nil {
			t.Fatal(err)
		}
		defer r.Body.Close()
		var body map[string]any
		_ = json.NewDecoder(r.Body).Decode(&body)
		return r.StatusCode, body
	}
	if code, body := fetchDiff(alphaPath, "a.go"); code != http.StatusOK || !strings.Contains(body["diff"].(string), "+var V = 1") {
		t.Fatalf("expected 200 diff for submodule file, got code=%d body=%+v", code, body)
	}
	if code, body := fetchDiff(alphaPath, "new.txt"); code != http.StatusOK || body["untracked"] != true {
		t.Fatalf("expected 200 untracked diff for submodule file, got code=%d body=%+v", code, body)
	}
	if code, _ := fetchDiff(outsideRepo, "secret.txt"); code != http.StatusForbidden {
		t.Fatalf("expected 403 for outside repo, got %d", code)
	}
	if code, _ := fetchDiff(filepath.Join(mainRepo, "plain-dir"), "x.txt"); code != http.StatusForbidden {
		t.Fatalf("expected 403 for non-git subdir, got %d", code)
	}

	// Non-git container directory with 2 child git repos.
	container := filepath.Join(base, "workspace")
	child1 := filepath.Join(container, "svc-a")
	child2 := filepath.Join(container, "svc-b")
	initRepo(child1, "one.txt", "1\n")
	initRepo(child2, "two.txt", "2\n")
	if err := os.WriteFile(filepath.Join(child1, "one.txt"), []byte("1\n2\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	ts2, tp2, cleanup2 := setupTopicServerWithRepo(t, container)
	defer cleanup2()
	resp2, err := http.Get(ts2.URL + "/api/v1/topics/" + tp2.ID + "/git/status")
	if err != nil || resp2.StatusCode != http.StatusOK {
		t.Fatalf("GET container git/status failed: err=%v resp=%v", err, resp2)
	}
	var out2 struct {
		Repos []gitRepoStatus `json:"repos"`
	}
	if err := json.NewDecoder(resp2.Body).Decode(&out2); err != nil {
		t.Fatal(err)
	}
	_ = resp2.Body.Close()
	if len(out2.Repos) != 2 {
		t.Fatalf("expected 2 child repos inside container, got %d: %+v", len(out2.Repos), out2.Repos)
	}
}
