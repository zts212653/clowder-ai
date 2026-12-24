//go:build windows

package accounts

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
)

func TestWindowsCodexProfileWithUnprivilegedJunctionAndHardlink(t *testing.T) {
	t.Parallel()
	base := filepath.Join(t.TempDir(), "猫咖 测试")
	hostHome := filepath.Join(base, "host codex")
	profileDir := filepath.Join(base, "profile 隔离")

	if err := os.MkdirAll(filepath.Join(hostHome, "skills", "demo"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(hostHome, "catalogs"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(hostHome, "skills", "demo", "SKILL.md"), []byte("skill-v1"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(hostHome, "AGENTS.md"), []byte("agents-v1"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(hostHome, "hooks.json"), []byte(`{"hooks":[]}`), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(hostHome, "catalogs", "magpie-models.json"), []byte(`{"models":["m1"]}`), 0o644); err != nil {
		t.Fatal(err)
	}
	hostCfg := "model = \"gpt-5\"\nmodel_catalog_json = \"catalogs\\\\magpie-models.json\"\n"
	if err := os.WriteFile(filepath.Join(hostHome, "config.toml"), []byte(hostCfg), 0o600); err != nil {
		t.Fatal(err)
	}

	// Simulate an unprivileged Windows account (no symlink privilege):
	// directories fall back to NTFS junctions and same-volume files fall back to hard links.
	unprivilegedLinkFn := func(src, dst string) error {
		info, err := os.Stat(src)
		if err != nil {
			return err
		}
		if info.IsDir() {
			return procutil.CreateWindowsJunction(src, dst)
		}
		return os.Link(src, dst)
	}

	if _, err := prepareCodexProfileDirWithSymlink(hostHome, profileDir, []byte(`{"token":"t1"}`), false, unprivilegedLinkFn); err != nil {
		t.Fatalf("prepareCodexProfileDirWithSymlink (pass 1): %v", err)
	}

	// 1. skills dir is an NTFS junction reflecting live host edits.
	profileSkills := filepath.Join(profileDir, "skills")
	if target, ok := procutil.ReadLink(profileSkills); !ok || !procutil.SamePath(target, filepath.Join(hostHome, "skills")) {
		t.Fatalf("profile skills ReadLink = (%q, %v), want host skills dir", target, ok)
	}
	if err := os.WriteFile(filepath.Join(hostHome, "skills", "demo", "SKILL.md"), []byte("skill-v2"), 0o644); err != nil {
		t.Fatal(err)
	}
	if got, err := os.ReadFile(filepath.Join(profileSkills, "demo", "SKILL.md")); err != nil || string(got) != "skill-v2" {
		t.Fatalf("skills junction did not reflect live host edit: err=%v body=%q", err, string(got))
	}

	// 2. Relative config.toml ref and AGENTS.md are same-volume hardlinks.
	for _, rel := range []string{"AGENTS.md", filepath.Join("catalogs", "magpie-models.json")} {
		hi, err := os.Stat(filepath.Join(hostHome, rel))
		if err != nil {
			t.Fatalf("stat host %s: %v", rel, err)
		}
		pi, err := os.Stat(filepath.Join(profileDir, rel))
		if err != nil {
			t.Fatalf("stat profile %s: %v", rel, err)
		}
		if !os.SameFile(hi, pi) {
			t.Fatalf("expected %s to be hardlinked (os.SameFile=true)", rel)
		}
	}

	// 3. Re-running sync is idempotent and deleting host hooks.json cleans the profile link safely.
	if err := os.Remove(filepath.Join(hostHome, "hooks.json")); err != nil {
		t.Fatal(err)
	}
	if _, err := prepareCodexProfileDirWithSymlink(hostHome, profileDir, []byte(`{"token":"t1"}`), false, unprivilegedLinkFn); err != nil {
		t.Fatalf("prepareCodexProfileDirWithSymlink (pass 2): %v", err)
	}
	if _, err := os.Lstat(filepath.Join(profileDir, "hooks.json")); !os.IsNotExist(err) {
		t.Fatalf("expected stale hooks.json removed from profile, lstat err=%v", err)
	}

	// 4. Detaching the profile skills junction never touches hostHome/skills.
	if err := os.Remove(profileSkills); err != nil {
		t.Fatalf("remove profile skills junction: %v", err)
	}
	if got, err := os.ReadFile(filepath.Join(hostHome, "skills", "demo", "SKILL.md")); err != nil || !strings.Contains(string(got), "skill-v2") {
		t.Fatalf("detaching profile junction damaged host skills: err=%v body=%q", err, string(got))
	}
}
