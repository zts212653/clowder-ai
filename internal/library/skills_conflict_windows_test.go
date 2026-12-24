package library

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
)

func TestTakeoverSkillJunctionDetachesWithoutTouchingExternalTarget(t *testing.T) {
	t.Parallel()
	mgr, home := setupTestEnv(t)
	src := filepath.Join(home, "src-junc")
	if err := os.MkdirAll(src, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(src, "SKILL.md"), []byte("---\nname: junc-conflict\ndescription: Junc\n---\n"), 0o644); err != nil {
		t.Fatal(err)
	}

	ext := filepath.Join(home, "external-junc")
	if err := os.MkdirAll(ext, 0o755); err != nil {
		t.Fatal(err)
	}
	sentinel := filepath.Join(ext, "keep.txt")
	if err := os.WriteFile(sentinel, []byte("junc-data"), 0o644); err != nil {
		t.Fatal(err)
	}

	codexLink := filepath.Join(home, ".codex", "skills", "junc-conflict")
	if err := os.MkdirAll(filepath.Dir(codexLink), 0o755); err != nil {
		t.Fatal(err)
	}
	if out, err := procutil.Command("cmd", "/c", "mklink", "/J", codexLink, ext).CombinedOutput(); err != nil {
		t.Fatalf("mklink /J failed: %v (%s)", err, string(out))
	}

	if _, _, err := mgr.ImportSkills(context.Background(), src, []string{"codex"}, false); err != nil {
		t.Fatal(err)
	}
	backups, res, err := mgr.TakeoverSkill("junc-conflict", []string{"codex"})
	if err != nil {
		t.Fatal(err)
	}
	if len(backups) != 1 {
		t.Fatalf("expected 1 junction backup, got %+v", backups)
	}
	if len(res.Problems) != 0 {
		t.Fatalf("expected problems cleared after junction takeover, got %+v", res.Problems)
	}
	if b, err := os.ReadFile(filepath.Join(backups[0].Path, skillBackupLinkFile)); err != nil || !strings.Contains(string(b), "external-junc") {
		t.Fatalf("expected junction target recorded in backup, err=%v body=%q", err, string(b))
	}
	if b, err := os.ReadFile(sentinel); err != nil || string(b) != "junc-data" {
		t.Fatalf("external junction target was modified: err=%v body=%q", err, string(b))
	}
}
