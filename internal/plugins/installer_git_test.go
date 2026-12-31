package plugins

import (
	"context"
	"os"
	"path/filepath"
	"slices"
	"testing"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
)

func TestInstallerNonInteractiveGitCommandAndEnv(t *testing.T) {
	t.Setenv("GIT_TERMINAL_PROMPT", "1")
	t.Setenv("GCM_INTERACTIVE", "always")

	repoURL := "https://example.invalid/org/repo.git"
	destDir := filepath.Join(t.TempDir(), "dest")

	shallowCmd := newNonInteractiveGitCmd(context.Background(), repoURL, gitCloneArgs(repoURL, "main", destDir, true)...)
	wantShallowArgs := []string{
		"git", "-c", "credential.interactive=false",
		"clone", "-c", "core.autocrlf=false", "-c", "core.eol=lf",
		"--depth", "1", "--branch", "main", repoURL, destDir,
	}
	if !slices.Equal(shallowCmd.Args, wantShallowArgs) {
		t.Fatalf("shallow clone args = %v, want %v", shallowCmd.Args, wantShallowArgs)
	}
	if shallowCmd.Cancel == nil {
		t.Fatal("expected CommandContextTree Cancel handler on shallow clone cmd")
	}
	if matches := envEntriesCaseInsensitive(shallowCmd.Env, "GIT_TERMINAL_PROMPT"); !slices.Equal(matches, []string{"GIT_TERMINAL_PROMPT=0"}) {
		t.Fatalf("GIT_TERMINAL_PROMPT = %v, want [GIT_TERMINAL_PROMPT=0]", matches)
	}
	if matches := envEntriesCaseInsensitive(shallowCmd.Env, "GCM_INTERACTIVE"); !slices.Equal(matches, []string{"GCM_INTERACTIVE=never"}) {
		t.Fatalf("GCM_INTERACTIVE = %v, want [GCM_INTERACTIVE=never]", matches)
	}

	fullCmd := newNonInteractiveGitCmd(context.Background(), repoURL, gitCloneArgs(repoURL, "", destDir, false)...)
	wantFullArgs := []string{
		"git", "-c", "credential.interactive=false",
		"clone", "-c", "core.autocrlf=false", "-c", "core.eol=lf",
		repoURL, destDir,
	}
	if !slices.Equal(fullCmd.Args, wantFullArgs) {
		t.Fatalf("full clone args = %v, want %v", fullCmd.Args, wantFullArgs)
	}

	lsCmd := newNonInteractiveGitCmd(context.Background(), repoURL, "ls-remote", repoURL, "HEAD")
	wantLSArgs := []string{"git", "-c", "credential.interactive=false", "ls-remote", repoURL, "HEAD"}
	if !slices.Equal(lsCmd.Args, wantLSArgs) {
		t.Fatalf("ls-remote args = %v, want %v", lsCmd.Args, wantLSArgs)
	}
	if lsCmd.Cancel == nil {
		t.Fatal("expected CommandContextTree Cancel handler on ls-remote cmd")
	}
	if matches := envEntriesCaseInsensitive(lsCmd.Env, "GCM_INTERACTIVE"); !slices.Equal(matches, []string{"GCM_INTERACTIVE=never"}) {
		t.Fatalf("ls-remote GCM_INTERACTIVE = %v, want [GCM_INTERACTIVE=never]", matches)
	}
}

func TestInstallerGitCloneAndLSRemoteLocalRepo(t *testing.T) {
	t.Parallel()
	tmp := t.TempDir()
	srcRepo := filepath.Join(tmp, "src")
	if err := os.MkdirAll(srcRepo, 0o755); err != nil {
		t.Fatal(err)
	}
	runGit := func(args ...string) {
		t.Helper()
		cmd := procutil.Command("git", args...)
		cmd.Dir = srcRepo
		cmd.Env = procutil.WithNonInteractiveGitEnv(os.Environ())
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("git %v failed: %v\n%s", args, err, string(out))
		}
	}
	runGit("init")
	runGit("config", "user.name", "Test")
	runGit("config", "user.email", "test@example.com")
	if err := os.WriteFile(filepath.Join(srcRepo, "README.md"), []byte("hello\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	runGit("add", "README.md")
	runGit("commit", "-m", "initial")

	head, err := gitLSRemoteHead(context.Background(), srcRepo, "HEAD")
	if err != nil {
		t.Fatalf("gitLSRemoteHead local repo failed: %v", err)
	}
	if len(head) < 7 {
		t.Fatalf("expected commit SHA from gitLSRemoteHead, got %q", head)
	}

	dest := filepath.Join(tmp, "cloned")
	clonedCommit, err := gitCloneShallow(context.Background(), srcRepo, "", dest)
	if err != nil {
		t.Fatalf("gitCloneShallow local repo failed: %v", err)
	}
	if clonedCommit != head {
		t.Fatalf("cloned commit = %q, want %q", clonedCommit, head)
	}

	destSHA := filepath.Join(tmp, "cloned-sha")
	shaCommit, err := gitCloneShallow(context.Background(), srcRepo, head, destSHA)
	if err != nil {
		t.Fatalf("gitCloneShallow by commit SHA failed: %v", err)
	}
	if shaCommit != head {
		t.Fatalf("cloned SHA commit = %q, want %q", shaCommit, head)
	}
}

func TestFetchPluginSourceDirRejectsUNCAndDeviceLocalPaths(t *testing.T) {
	t.Parallel()
	mgr := NewManager(t.TempDir(), nil)
	badPaths := []string{
		`\\192.0.2.1\share`,
		`//192.0.2.1/share`,
		`\\?\C:\Windows`,
		`\\.\pipe\demo`,
		`\??\C:\Windows`,
		`file://192.0.2.1/share`,
	}
	for _, raw := range badPaths {
		if _, _, err := mgr.fetchPluginSourceDir(context.Background(), "local", raw, "", "", t.TempDir()); err == nil {
			t.Errorf("fetchPluginSourceDir(local, %q) succeeded, want error", raw)
		}
	}
}

func TestDiscoverPluginsByConventionRejectsEscapingLink(t *testing.T) {
	t.Parallel()
	src := t.TempDir()
	other := t.TempDir()
	outsidePlugin := filepath.Join(other, "sample")
	if err := os.MkdirAll(outsidePlugin, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(outsidePlugin, ManifestFileName), []byte(`{"id":"demo","name":"demo","binary":{"name":"demo"}}`), 0o600); err != nil {
		t.Fatal(err)
	}

	linkPath := filepath.Join(src, "plugins")
	if err := procutil.LinkDir(other, linkPath); err != nil {
		t.Fatalf("LinkDir: %v", err)
	}

	if items, err := discoverPluginsInDir(src, ""); err != nil || len(items) != 0 {
		t.Fatalf("discoverPluginsInDir(src, '') = (%d items, %v), want 0 items", len(items), err)
	}
	if items, err := discoverPluginsInDir(src, "plugins/sample"); err == nil || len(items) != 0 {
		t.Fatalf("discoverPluginsInDir(src, 'plugins/sample') = (%d items, %v), want error", len(items), err)
	}
}
