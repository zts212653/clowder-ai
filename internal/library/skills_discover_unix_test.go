//go:build !windows

package library

import (
	"os"
	"path/filepath"
	"testing"
)

func TestSkillsDiscoverPreviewBlocksSymlinkEscape(t *testing.T) {
	t.Parallel()
	home := t.TempDir()
	libDir := filepath.Join(home, ".clowder-l", "library")
	claudeSkills := filepath.Join(home, ".claude", "skills")
	skillDir := filepath.Join(claudeSkills, "sym-escape")
	if err := os.MkdirAll(skillDir, 0o755); err != nil {
		t.Fatal(err)
	}
	secretFile := filepath.Join(home, "outside-secret.txt")
	if err := os.WriteFile(secretFile, []byte("TOP-SECRET"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(secretFile, filepath.Join(skillDir, "SKILL.md")); err != nil {
		t.Fatal(err)
	}

	if _, _, hasMD := readSkillMeta(skillDir); hasMD {
		t.Fatalf("readSkillMeta must reject escaping SKILL.md symlink")
	}

	mgr := NewManager(libDir, Options{HomeDir: home, DisablePATH: true})
	view, err := mgr.View()
	if err != nil {
		t.Fatal(err)
	}
	var varID string
	for _, g := range view.DiscoveredSkillGroups {
		if g.Name == "sym-escape" {
			varID = g.Variants[0].ID
		}
	}
	if varID == "" {
		t.Fatalf("sym-escape missing from View()")
	}
	if _, err := mgr.GetDiscoveredSkillPreview("sym-escape", "claude", varID); err == nil {
		t.Fatalf("GetDiscoveredSkillPreview must reject escaping SKILL.md symlink")
	}
}
