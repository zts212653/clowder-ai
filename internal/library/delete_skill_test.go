package library

import (
	"context"
	"os"
	"path/filepath"
	"testing"
)

func TestDeleteSkillDoesNotSwallowRemoveFailure(t *testing.T) {
	t.Parallel()

	home := t.TempDir()
	libDir := filepath.Join(home, "library")
	mgr := NewManager(libDir, Options{
		HomeDir:     home,
		DisablePATH: true,
	})

	// Seed a skill directory and register it via ImportSkills.
	srcDir := filepath.Join(home, "seed-skill")
	if err := os.MkdirAll(srcDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(srcDir, "SKILL.md"), []byte("# Lock Skill\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, _, err := mgr.ImportSkills(context.Background(), srcDir, nil, false); err != nil {
		t.Fatalf("ImportSkills: %v", err)
	}

	mgr.removeAllFn = func(p string) error {
		return &os.PathError{Op: "remove", Path: p, Err: os.ErrPermission}
	}

	if _, err := mgr.DeleteSkill("seed-skill", true); err == nil {
		t.Fatalf("expected DeleteSkill to fail when skill directory cannot be removed")
	}

	// Verify skill metadata was NOT silently dropped on removal failure.
	view, err := mgr.View()
	if err != nil {
		t.Fatal(err)
	}
	found := false
	for _, s := range view.Skills {
		if s.Name == "seed-skill" {
			found = true
			break
		}
	}
	if !found {
		t.Fatalf("DeleteSkill dropped skill from library.json despite directory removal failure")
	}
}
