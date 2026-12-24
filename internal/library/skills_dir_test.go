package library

import (
	"context"
	"os"
	"path/filepath"
	"runtime"
	"testing"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
)

func seedTestSkill(t *testing.T, name string) string {
	t.Helper()
	dir := filepath.Join(t.TempDir(), name)
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "SKILL.md"), []byte("---\nname: "+name+"\ndescription: Test skill\n---\n# "+name+"\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	return dir
}

func makeDirReadOnly(t *testing.T, dir string) {
	t.Helper()
	if runtime.GOOS == "windows" {
		cmd := procutil.Command("icacls", dir, "/inheritance:r", "/grant:r", "*S-1-1-0:(OI)(CI)(RX)")
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Skipf("icacls readonly setup failed: %v (%s)", err, string(out))
		}
		t.Cleanup(func() {
			_ = procutil.Command("icacls", dir, "/reset", "/T").Run()
		})
		return
	}
	if os.Geteuid() == 0 {
		t.Skip("running as root; chmod 0555 does not block writes")
	}
	if err := os.Chmod(dir, 0o555); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		_ = os.Chmod(dir, 0o755)
	})
}

func TestSyncSkillsDetachesUnwritableParentSymlink(t *testing.T) {
	t.Parallel()
	mgr, home := setupTestEnv(t)

	// Prepare a read-only target directory with an existing file that must remain intact.
	roTarget := filepath.Join(t.TempDir(), "legacy-cat-cafe-skills")
	if err := os.MkdirAll(roTarget, 0o755); err != nil {
		t.Fatal(err)
	}
	sentinel := filepath.Join(roTarget, "keep-me.txt")
	if err := os.WriteFile(sentinel, []byte("legacy-content"), 0o644); err != nil {
		t.Fatal(err)
	}
	makeDirReadOnly(t, roTarget)
	if probeDirWritable(roTarget) == nil {
		t.Skip("read-only target directory is still writable in this environment")
	}

	claudeSkills := filepath.Join(home, ".claude", "skills")
	if err := os.RemoveAll(claudeSkills); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(roTarget, claudeSkills); err != nil {
		if runtime.GOOS == "windows" {
			// Fall back to NTFS junction when Developer Mode is disabled.
			if out, jerr := procutil.Command("cmd", "/c", "mklink", "/J", claudeSkills, roTarget).CombinedOutput(); jerr != nil {
				t.Skipf("cannot create symlink or junction on Windows: symlink=%v junction=%v (%s)", err, jerr, string(out))
			}
		} else {
			t.Fatal(err)
		}
	}

	src := seedTestSkill(t, "sample-cli")
	if _, res, err := mgr.ImportSkills(context.Background(), src, []string{"claude"}, false); err != nil {
		t.Fatal(err)
	} else if len(res.Problems) > 0 {
		t.Fatalf("expected no sync problems after detaching read-only skills symlink, got: %+v", res.Problems)
	}

	// Verify ~/.claude/skills is now a real directory (not a symlink/junction).
	if target, isLink := readDirLink(claudeSkills); isLink {
		t.Fatalf("expected %s to be replaced by a real directory, still links to %q", claudeSkills, target)
	}

	// Verify the skill was synced into ~/.claude/skills/sample-cli.
	if _, err := os.Stat(filepath.Join(claudeSkills, "sample-cli", "SKILL.md")); err != nil {
		t.Fatalf("expected synced SKILL.md in %s: %v", claudeSkills, err)
	}

	// Verify the original read-only target directory and its contents were never touched.
	got, err := os.ReadFile(sentinel)
	if err != nil || string(got) != "legacy-content" {
		t.Fatalf("original read-only target was modified: err=%v content=%q", err, string(got))
	}
}

func TestSyncSkillsDetachesDanglingParentSymlink(t *testing.T) {
	t.Parallel()
	mgr, home := setupTestEnv(t)

	missingTarget := filepath.Join(t.TempDir(), "does-not-exist")
	codexSkills := filepath.Join(home, ".codex", "skills")
	if err := os.RemoveAll(codexSkills); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(missingTarget, codexSkills); err != nil {
		if runtime.GOOS == "windows" {
			t.Skipf("symlink creation unavailable on Windows: %v", err)
		}
		t.Fatal(err)
	}

	src := seedTestSkill(t, "dangling-test")
	if _, res, err := mgr.ImportSkills(context.Background(), src, []string{"codex"}, false); err != nil {
		t.Fatal(err)
	} else if len(res.Problems) > 0 {
		t.Fatalf("expected no sync problems after detaching dangling symlink, got: %+v", res.Problems)
	}

	if target, isLink := readDirLink(codexSkills); isLink {
		t.Fatalf("expected dangling symlink %s to be replaced by real directory, still links to %q", codexSkills, target)
	}
	if _, err := os.Stat(filepath.Join(codexSkills, "dangling-test", "SKILL.md")); err != nil {
		t.Fatalf("expected synced SKILL.md in %s: %v", codexSkills, err)
	}
}

func TestSyncSkillsPreservesWritableUserSymlink(t *testing.T) {
	t.Parallel()
	mgr, home := setupTestEnv(t)

	writableTarget := filepath.Join(t.TempDir(), "my-writable-skills")
	if err := os.MkdirAll(writableTarget, 0o755); err != nil {
		t.Fatal(err)
	}
	codexSkills := filepath.Join(home, ".codex", "skills")
	if err := os.RemoveAll(codexSkills); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(writableTarget, codexSkills); err != nil {
		if runtime.GOOS == "windows" {
			if out, jerr := procutil.Command("cmd", "/c", "mklink", "/J", codexSkills, writableTarget).CombinedOutput(); jerr != nil {
				t.Skipf("cannot create symlink or junction on Windows: symlink=%v junction=%v (%s)", err, jerr, string(out))
			}
		} else {
			t.Fatal(err)
		}
	}

	src := seedTestSkill(t, "custom-link-skill")
	if _, res, err := mgr.ImportSkills(context.Background(), src, []string{"codex"}, false); err != nil {
		t.Fatal(err)
	} else if len(res.Problems) > 0 {
		t.Fatalf("unexpected sync problems: %+v", res.Problems)
	}

	// Writable symlink must be preserved untouched.
	target, isLink := readDirLink(codexSkills)
	if !isLink {
		t.Fatalf("expected writable user symlink %s to be preserved", codexSkills)
	}
	if !procutil.SamePath(target, writableTarget) {
		t.Fatalf("expected symlink target %q to remain %q", target, writableTarget)
	}
	if _, err := os.Stat(filepath.Join(writableTarget, "custom-link-skill", "SKILL.md")); err != nil {
		t.Fatalf("expected synced skill inside writable symlink target: %v", err)
	}
}
