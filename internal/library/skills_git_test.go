package library

import (
	"context"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
)

func envEntriesCaseInsensitive(env []string, key string) []string {
	var out []string
	for _, kv := range env {
		if k, _, ok := strings.Cut(kv, "="); ok && strings.EqualFold(k, key) {
			out = append(out, kv)
		}
	}
	return out
}

func TestNewSkillGitCloneCmdNonInteractiveAndProcessTree(t *testing.T) {
	t.Setenv("GIT_TERMINAL_PROMPT", "1")
	t.Setenv("GCM_INTERACTIVE", "always")

	repoURL := "https://example.invalid/org/skills.git"
	destDir := filepath.Join(t.TempDir(), "dest")
	cmd := newSkillGitCloneCmd(context.Background(), repoURL, destDir)

	wantArgs := []string{"git", "-c", "credential.interactive=false", "clone", "--depth", "1", repoURL, destDir}
	if !slices.Equal(cmd.Args, wantArgs) {
		t.Fatalf("cmd.Args = %v, want %v", cmd.Args, wantArgs)
	}
	if cmd.Cancel == nil {
		t.Fatal("expected CommandContextTree Cancel handler on skill git clone cmd")
	}
	if matches := envEntriesCaseInsensitive(cmd.Env, "GIT_TERMINAL_PROMPT"); !slices.Equal(matches, []string{"GIT_TERMINAL_PROMPT=0"}) {
		t.Fatalf("GIT_TERMINAL_PROMPT = %v, want [GIT_TERMINAL_PROMPT=0]", matches)
	}
	if matches := envEntriesCaseInsensitive(cmd.Env, "GCM_INTERACTIVE"); !slices.Equal(matches, []string{"GCM_INTERACTIVE=never"}) {
		t.Fatalf("GCM_INTERACTIVE = %v, want [GCM_INTERACTIVE=never]", matches)
	}
}

func TestGitCloneSkillRepoLocalRepo(t *testing.T) {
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
	if err := os.WriteFile(filepath.Join(srcRepo, "SKILL.md"), []byte("# Demo\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	runGit("add", "SKILL.md")
	runGit("commit", "-m", "initial")

	dest := filepath.Join(tmp, "cloned")
	if err := gitCloneSkillRepo(context.Background(), srcRepo, dest); err != nil {
		t.Fatalf("gitCloneSkillRepo local repo failed: %v", err)
	}
	if _, err := os.Stat(filepath.Join(dest, "SKILL.md")); err != nil {
		t.Fatalf("expected cloned SKILL.md, got err: %v", err)
	}
}
