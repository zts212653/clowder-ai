package server

import (
	"context"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/storage"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func TestWorktreePRProofAndRemoval(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	repo := t.TempDir()
	mustRunGit(t, repo, "init", "-b", "main")
	mustRunGit(t, repo, "commit", "--allow-empty", "-m", "base")
	mustRunGit(t, repo, "remote", "add", "origin", "git@github.com:meow-club/clowder-ai-air.git")
	tree := filepath.Join(t.TempDir(), "squashed")
	mustRunGit(t, repo, "worktree", "add", "-b", "feat/storage-multirepo-scan", tree)
	mustRunGit(t, tree, "commit", "--allow-empty", "-m", "feature")
	mustRunGit(t, repo, "commit", "--allow-empty", "-m", "squash")
	s := new(Server)
	views := s.inspectRepos(ctx, []store.Project{{Path: repo, ID: "project"}}, "topic")
	if len(views) != 1 || !views[0].GitHub {
		t.Fatal(views)
	}
	v := views[0]
	wt := v.Worktrees[0]
	key := v.prKey(wt)
	if key.Head == "" || wt.Removable {
		t.Fatal(wt)
	}
	raw, err := os.ReadFile("testdata/worktree_pr.json")
	if err != nil {
		t.Fatal(err)
	}
	// Captured from GitHub for #129. Substitute only the isolated repository's OIDs.
	sample := strings.NewReplacer("ab6c32a30b1537a1b982d8bfe12970737d8935b4", key.Head, "06abeaf23d40e826f86a007d78f5e54a2b51a4bc", v.Worktrees[1].Head).Replace(string(raw))
	other := key
	other.Branch = "unrelated"
	if wrong, err := decodeProofs(ctx, []byte(sample), []storage.PRKey{other}); err != nil || len(wrong.Proofs) != 0 || len(wrong.Facts) != 0 {
		t.Fatal(wrong, err)
	}
	detached := wt
	detached.Detached = true
	detached.Branch = key.Head[:7]
	dk := v.prKey(detached)
	for _, partial := range []string{sample, strings.Replace(sample, "\"c0\":", "\"c1\":null,\"c0\":", 1)} {
		result, err := decodeProofs(ctx, []byte(partial), []storage.PRKey{dk, key})
		if err != nil || dk.Branch != "" || result.Proofs[dk].Number != 129 || len(result.Proofs) != 1 || result.PRUnverifiedCount != 1 || result.PRVerifyHint != "unavailable" {
			t.Fatal(result, err)
		}
	}
	dirty := key
	dirty.Dirty = true
	facts, err := decodeProofs(ctx, []byte(sample), []storage.PRKey{dirty})
	if err != nil || len(facts.Proofs) != 0 || facts.Facts[dirty] == nil || facts.Facts[dirty].State != "MERGED" {
		t.Fatal(facts, err)
	}
	head := `"headRepository":{"nameWithOwner":"meow-club/clowder-ai-air"}`
	fork := strings.Replace(sample, head, `"headRepository":{"nameWithOwner":"contributor/fork"}`, 1)
	for _, source := range []string{fork, strings.Replace(sample, head, `"headRepository":null`, 1)} {
		if source == sample {
			t.Fatal("fixture head repository not replaced")
		}
		if p, err := decodeProofs(ctx, []byte(source), []storage.PRKey{key}); err != nil || p.Proofs[key].Number != 129 {
			t.Fatal(p, err)
		}
	}
	// A fork's branch may share the name while pointing at someone else's commit.
	namesake := strings.Replace(fork, `"headRefOid":"`+key.Head, `"headRefOid":"`+v.Worktrees[1].Head, 1)
	if p, err := decodeProofs(ctx, []byte(namesake), []storage.PRKey{key}); namesake == fork || err != nil || len(p.Proofs) != 0 || len(p.Facts) != 0 {
		t.Fatal(p, err)
	}
	for _, bad := range []string{
		strings.Replace(sample, "meow-club/", "other/", 1),
		strings.Replace(sample, "main", "release", 1),
		strings.Replace(sample, "true", "false", 1),
		strings.Replace(sample, "headRefOid", "otherOid", 1),
		strings.Replace(sample, v.Worktrees[1].Head, key.Head, 1),
		strings.Replace(sample, "{\"data\"", "{\"errors\":[{}],\"data\"", 1),
	} {
		if p, _ := decodeProofs(ctx, []byte(bad), []storage.PRKey{key}); len(p.Proofs) != 0 {
			t.Fatal(p)
		}
	}
	unpublished := key
	unpublished.Branch = ""
	unpublished.Head = strings.Repeat("1", 40)
	batch := strings.Replace(sample, `"c0":`, `"c1":null,"c0":`, 1)
	result, err := decodeProofs(ctx, []byte(batch), []storage.PRKey{key, unpublished})
	proofs := result.Proofs
	if len(proofs) != 1 {
		t.Fatal(err, proofs)
	}
	if err != nil || proofs[key].Number != 129 || !applyProof(ctx, v, &wt, key, proofs[key]) || !wt.Removable {
		t.Fatal(err, wt)
	}
	changed := v.Worktrees[0]
	changed.Head = v.Worktrees[1].Head
	if applyProof(ctx, v, &changed, key, proofs[key]) {
		t.Fatal("changed HEAD allowed")
	}
	var branch storage.BranchResult
	s = storageRepo(t, repo)
	src := storage.Sources{Scope: storage.ScopeWorktrees, DataPath: filepath.Join(t.TempDir(), "db"), Worktrees: s.storageWorktrees, Verify: func(context.Context, []storage.PRKey) storage.Verification { return result }}
	snap, err := src.Scan(ctx, nil)
	if err != nil {
		t.Fatal(err)
	}
	var target storage.Entry
	for _, e := range snap.Entries {
		if e.CleanKind != "" && e.PRNumber == 129 {
			target = e
		}
	}
	if target.MergeOID != proofs[key].MergeOID {
		t.Fatal(snap.Entries)
	}
	if err := s.storageRemover()(ctx, target, &branch); err != nil || branch.BranchStatus != "deleted" {
		t.Fatal(err, branch)
	}
	if _, err := runGit(ctx, repo, "show-ref", "--verify", "refs/heads/feat/storage-multirepo-scan"); err == nil {
		t.Fatal("feature survived")
	}
}

func TestWorktreeVerifyRemoteForbidden(t *testing.T) {
	t.Parallel()
	r := httptest.NewRequest(http.MethodPost, "/api/v1/topics/t/worktrees/verify", nil)
	w := httptest.NewRecorder()
	new(Server).handleVerifyWorktrees(w, r)
	if w.Code != http.StatusForbidden {
		t.Fatal(w.Code)
	}
}

func TestWorktreeBranchMovedOrDetached(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	repo := t.TempDir()
	mustRunGit(t, repo, "init", "-b", "main")
	mustRunGit(t, repo, "commit", "--allow-empty", "-m", "first")
	old, err := runGit(ctx, repo, "rev-parse", "HEAD")
	if err != nil {
		t.Fatal(err)
	}
	mustRunGit(t, repo, "commit", "--allow-empty", "-m", "later")
	mustRunGit(t, repo, "branch", "feature")
	w := worktreeEntryView{Head: strings.TrimSpace(string(old)), Branch: "feature"}
	var result storage.BranchResult
	finishBranch(ctx, repo, "main", w, &result)
	if result.BranchStatus != "kept" || result.BranchReason == "" {
		t.Fatal(result)
	}
	newHead, err := runGit(ctx, repo, "rev-parse", "HEAD")
	if err != nil {
		t.Fatal(err)
	}
	w.Detached = true
	w.Head = strings.TrimSpace(string(newHead))
	finishBranch(ctx, repo, "main", w, &storage.BranchResult{})
	if ref, err := runGit(ctx, repo, "rev-parse", "refs/heads/feature"); err != nil || string(ref) != string(newHead) {
		t.Fatal(string(ref), err)
	}
}

func TestWorktreeMixedRemovalRechecksActivity(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	repo := t.TempDir()
	mustRunGit(t, repo, "init", "-b", "main")
	mustRunGit(t, repo, "commit", "--allow-empty", "-m", "base")
	mustRunGit(t, repo, "remote", "add", "origin", "git@github.com:meow-club/clowder-ai-air.git")
	paths := []string{}
	for _, name := range []string{"busy", "idle", "squash"} {
		path := filepath.Join(t.TempDir(), name)
		mustRunGit(t, repo, "worktree", "add", "-b", name, path)
		paths = append(paths, canonicalPath(path))
	}
	mustRunGit(t, paths[2], "commit", "--allow-empty", "-m", "feature")
	mustRunGit(t, repo, "config", "branch.idle.description", "cleanup")
	ins, err := new(Server).prepareRepos(ctx, []store.Project{{ID: "p", Path: repo}}, "")
	if err != nil {
		t.Fatal(err)
	}
	var live []engine.WorktreeAgentSignal
	ins.signals = func() ([]engine.WorktreeAgentSignal, error) { return live, nil }
	v := ins.repos[0]
	heads := map[string]string{}
	for _, w := range v.list {
		if w.Branch == "squash" {
			heads[w.Path] = w.Head
		}
	}
	removed, failed, results := ins.removeTopicWorktreeBatch(ctx, ctx, v, paths, heads, func(_ context.Context, keys []storage.PRKey) storage.Verification {
		if len(keys) == 0 {
			t.Fatal("missing PR candidate")
		}
		live = []engine.WorktreeAgentSignal{{TopicID: "t", AgentID: "a", Working: true, Activity: "editing", Paths: paths[:1]}}
		return storage.Verification{}
	})
	if len(removed) != 1 || len(failed) != 2 || results[0].BranchStatus != "deleted" {
		t.Fatal(removed, failed, results)
	}
	if _, err := os.Stat(paths[0]); err != nil {
		t.Fatal(err)
	}
	if _, err := runGit(ctx, repo, "config", "--get", "branch.idle.description"); err == nil {
		t.Fatal("branch config retained")
	}
}

func TestClosedWorktreeBranchFact(t *testing.T) {
	t.Parallel()
	raw, err := os.ReadFile("testdata/worktree_closed.json")
	if err != nil {
		t.Fatal(err)
	}
	key := storage.PRKey{Owner: "meow-club/clowder-ai-air", Base: "main", Branch: "feat/fix-quota-eof-retry", Head: "a6c6e14e36d04f645ced0e32ac13dedc350f9e34"}
	v, err := decodeProofs(t.Context(), raw, []storage.PRKey{key})
	if err != nil || len(v.Proofs) != 0 || v.Facts[key] == nil || v.Facts[key].State != "CLOSED" || v.Facts[key].Number != 14 {
		t.Fatal(v, err)
	}
}
func TestStorageRemoteAncestorAndIgnored(t *testing.T) {
	t.Parallel()
	repo := t.TempDir()
	mustRunGit(t, repo, "init", "-b", "main")
	mustRunGit(t, repo, "commit", "--allow-empty", "-m", "base")
	tree := filepath.Join(t.TempDir(), "linked")
	mustRunGit(t, repo, "worktree", "add", "-b", "feature", tree)
	if err := os.WriteFile(filepath.Join(tree, ".gitignore"), []byte("bin/\n"), 0600); err != nil {
		t.Fatal(err)
	}
	mustRunGit(t, tree, "add", ".gitignore")
	mustRunGit(t, tree, "commit", "-m", "feature")
	mustRunGit(t, repo, "update-ref", "refs/remotes/origin/main", "feature")
	if err := os.Mkdir(filepath.Join(tree, "bin"), 0700); err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"bin/body.md", "note.md"} {
		if err := os.WriteFile(filepath.Join(tree, name), []byte("draft"), 0600); err != nil {
			t.Fatal(err)
		}
	}
	ins, err := new(Server).prepareRepos(t.Context(), []store.Project{{Path: repo, ID: "project"}}, "")
	if err != nil {
		t.Fatal(err)
	}
	ins.storageScan = true
	w := ins.views(t.Context(), "", nil)[0].Worktrees[0]
	if w.Removable || w.Lifecycle != "dirty" || w.status.Count != 1 || w.status.Changes[0].Path != "note.md" || len(w.status.Ignored) != 1 || w.status.Ignored[0] != "bin/" {
		t.Fatal(w, w.status)
	}
	if err := os.Remove(filepath.Join(tree, "note.md")); err != nil {
		t.Fatal(err)
	}
	w = ins.views(t.Context(), "", nil)[0].Worktrees[0]
	if !w.Removable || w.Lifecycle != "merged" {
		t.Fatal(w)
	}
}
