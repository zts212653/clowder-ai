//go:build !windows

package server

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"testing"
)

func TestHTTPTopicFSCreateBlocksSymlinkEscape(t *testing.T) {
	t.Parallel()

	proj := t.TempDir()
	outside := t.TempDir()
	insideTarget := filepath.Join(proj, "real_inside")
	if err := os.MkdirAll(insideTarget, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(outside, filepath.Join(proj, "sym_out")); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(insideTarget, filepath.Join(proj, "sym_in")); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(filepath.Join(outside, "missing_dir"), filepath.Join(proj, "sym_dangling")); err != nil {
		t.Fatal(err)
	}

	ts, tp, cleanup := setupTopicServerWithRepo(t, proj)
	defer cleanup()

	postCreate := func(parentPath, name string, isDir bool) *http.Response {
		t.Helper()
		b, _ := json.Marshal(map[string]any{
			"parentPath": parentPath,
			"name":       name,
			"isDir":      isDir,
		})
		resp, err := http.Post(ts.URL+"/api/v1/topics/"+tp.ID+"/fs/create", "application/json", bytes.NewReader(b))
		if err != nil {
			t.Fatalf("post fs/create: %v", err)
		}
		return resp
	}

	// Escape via parent symlink -> 403.
	r1 := postCreate(filepath.Join(proj, "sym_out"), "pwned1.txt", false)
	_ = r1.Body.Close()
	if r1.StatusCode != http.StatusForbidden {
		t.Fatalf("parentPath=sym_out: got %d, want 403", r1.StatusCode)
	}
	if _, err := os.Lstat(filepath.Join(outside, "pwned1.txt")); !os.IsNotExist(err) {
		t.Fatalf("pwned1.txt should not exist outside root")
	}

	// Escape via multi-segment relative path traversing symlink -> 403.
	r2 := postCreate(proj, "sym_out/sub/pwned2.txt", false)
	_ = r2.Body.Close()
	if r2.StatusCode != http.StatusForbidden {
		t.Fatalf("name=sym_out/sub/pwned2.txt: got %d, want 403", r2.StatusCode)
	}
	if _, err := os.Lstat(filepath.Join(outside, "sub")); !os.IsNotExist(err) {
		t.Fatalf("outside/sub should not be created")
	}

	// Escape via dangling symlink -> 403.
	r3 := postCreate(proj, "sym_dangling/pwned3.txt", false)
	_ = r3.Body.Close()
	if r3.StatusCode != http.StatusForbidden {
		t.Fatalf("name=sym_dangling/pwned3.txt: got %d, want 403", r3.StatusCode)
	}

	// Valid: symlink pointing inside workspace works for both parent and multi-segment relative name.
	r4 := postCreate(filepath.Join(proj, "sym_in"), "ok1.txt", false)
	_ = r4.Body.Close()
	if r4.StatusCode != http.StatusCreated {
		t.Fatalf("parentPath=sym_in: got %d, want 201", r4.StatusCode)
	}
	r5 := postCreate(proj, "sym_in/nested/ok2.txt", false)
	_ = r5.Body.Close()
	if r5.StatusCode != http.StatusCreated {
		t.Fatalf("name=sym_in/nested/ok2.txt: got %d, want 201", r5.StatusCode)
	}
	if _, err := os.Stat(filepath.Join(insideTarget, "nested", "ok2.txt")); err != nil {
		t.Fatalf("expected nested file inside workspace: %v", err)
	}
}

func TestHTTPTopicGitDiffBlocksSymlinkEscape(t *testing.T) {
	t.Parallel()
	if _, err := exec.LookPath("git"); err != nil {
		return
	}
	repo := t.TempDir()
	outside := t.TempDir()
	if err := os.WriteFile(filepath.Join(outside, "secret.txt"), []byte("top-secret\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	cmd := exec.Command("git", "-C", repo, "init", "-b", "main")
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("git init failed: %v\n%s", err, string(out))
	}
	if err := os.Symlink(outside, filepath.Join(repo, "sym_out")); err != nil {
		t.Fatal(err)
	}

	ts, tp, cleanup := setupTopicServerWithRepo(t, repo)
	defer cleanup()

	resp, err := http.Get(ts.URL + "/api/v1/topics/" + tp.ID + "/git/diff?repo=" + url.QueryEscape(repo) + "&path=sym_out/secret.txt")
	if err != nil {
		t.Fatalf("git diff request failed: %v", err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 for symlink escape in git/diff, got %d", resp.StatusCode)
	}
}
