//go:build windows

package library

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
)

func TestWindowsSkillSyncUsesLinkWithoutCopyMarkerAndCleansJunctionSafely(t *testing.T) {
	t.Parallel()
	mgr, home := setupTestEnv(t)

	// Source skill placed in a Unicode + space path before import.
	importSrc := filepath.Join(home, "导入 目录", "测试 技能")
	if err := os.MkdirAll(filepath.Join(importSrc, "sub"), 0o755); err != nil {
		t.Fatal(err)
	}
	skillMD := "---\nname: win-junction-skill\ndescription: Windows junction test\n---\nbody-v1\n"
	if err := os.WriteFile(filepath.Join(importSrc, "SKILL.md"), []byte(skillMD), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(importSrc, "sub", "data.txt"), []byte("keep-me"), 0o644); err != nil {
		t.Fatal(err)
	}

	if _, res, err := mgr.ImportSkills(context.Background(), importSrc, []string{"codex"}, false); err != nil {
		t.Fatalf("ImportSkills: %v", err)
	} else if len(res.Problems) != 0 {
		t.Fatalf("unexpected sync problems: %+v", res.Problems)
	}

	dst := filepath.Join(home, ".codex", "skills", "win-junction-skill")
	libSrc := mgr.skillPath("win-junction-skill")
	if !procutil.IsLink(dst) {
		t.Fatalf("expected Windows skill placement %q to be a symlink or NTFS junction (not copy)", dst)
	}
	if _, err := os.Stat(filepath.Join(dst, skillCopyMarker)); !os.IsNotExist(err) {
		t.Fatalf("did not expect copy marker %s on linked skill", skillCopyMarker)
	}

	// Replace with an explicit NTFS junction (simulating unprivileged user without Developer Mode)
	// and verify managed detection, idempotent sync, live updates, and safe detachment.
	if err := os.Remove(dst); err != nil {
		t.Fatalf("remove initial link: %v", err)
	}
	if err := procutil.CreateWindowsJunction(libSrc, dst); err != nil {
		t.Fatalf("CreateWindowsJunction: %v", err)
	}
	if !mgr.isManagedSkillEntry(dst, "win-junction-skill") {
		t.Fatalf("isManagedSkillEntry returned false for NTFS junction pointing to %q", libSrc)
	}
	changed, err := mgr.newSyncRound().placeSkill(libSrc, dst, "win-junction-skill", false)
	if err != nil || changed {
		t.Fatalf("idempotent placeSkill on junction: changed=%v err=%v, want false nil", changed, err)
	}

	// Live edit in library reflects immediately through the junction.
	updated := strings.ReplaceAll(skillMD, "body-v1", "body-v2")
	if err := os.WriteFile(filepath.Join(libSrc, "SKILL.md"), []byte(updated), 0o644); err != nil {
		t.Fatal(err)
	}
	if got, err := os.ReadFile(filepath.Join(dst, "SKILL.md")); err != nil || !strings.Contains(string(got), "body-v2") {
		t.Fatalf("read via junction after library update: err=%v body=%q", err, string(got))
	}

	// Removing the skill target must detach only the junction and preserve library source files.
	if err := removeSkillEntry(dst); err != nil {
		t.Fatalf("removeSkillEntry(junction): %v", err)
	}
	if _, err := os.Lstat(dst); !os.IsNotExist(err) {
		t.Fatalf("expected junction detached, lstat err=%v", err)
	}
	if got, err := os.ReadFile(filepath.Join(libSrc, "sub", "data.txt")); err != nil || string(got) != "keep-me" {
		t.Fatalf("detaching junction damaged source library dir: err=%v body=%q", err, string(got))
	}
}
