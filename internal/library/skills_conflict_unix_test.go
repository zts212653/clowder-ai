//go:build !windows

package library

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestTakeoverSkillSymlinkDetachesWithoutTouchingExternalTarget(t *testing.T) {
	t.Parallel()
	mgr, home := setupTestEnv(t)
	src := filepath.Join(home, "src-sym")
	if err := os.MkdirAll(src, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(src, "SKILL.md"), []byte("---\nname: sym-conflict\ndescription: Sym\n---\n"), 0o644); err != nil {
		t.Fatal(err)
	}

	ext := filepath.Join(home, "external-target")
	if err := os.MkdirAll(ext, 0o755); err != nil {
		t.Fatal(err)
	}
	sentinel := filepath.Join(ext, "keep.txt")
	if err := os.WriteFile(sentinel, []byte("external-data"), 0o644); err != nil {
		t.Fatal(err)
	}

	codexLink := filepath.Join(home, ".codex", "skills", "sym-conflict")
	if err := os.MkdirAll(filepath.Dir(codexLink), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(ext, codexLink); err != nil {
		t.Fatal(err)
	}

	if _, _, err := mgr.ImportSkills(context.Background(), src, []string{"codex"}, false); err != nil {
		t.Fatal(err)
	}
	backups, res, err := mgr.TakeoverSkill("sym-conflict", []string{"codex"})
	if err != nil {
		t.Fatal(err)
	}
	if len(backups) != 1 {
		t.Fatalf("expected 1 link backup, got %+v", backups)
	}
	if len(res.Problems) != 0 {
		t.Fatalf("expected problems cleared after symlink takeover, got %+v", res.Problems)
	}
	if b, err := os.ReadFile(filepath.Join(backups[0].Path, skillBackupLinkFile)); err != nil || !strings.Contains(string(b), ext) {
		t.Fatalf("expected link target recorded in backup, err=%v body=%q", err, string(b))
	}
	if b, err := os.ReadFile(sentinel); err != nil || string(b) != "external-data" {
		t.Fatalf("external symlink target was modified: err=%v body=%q", err, string(b))
	}
}
