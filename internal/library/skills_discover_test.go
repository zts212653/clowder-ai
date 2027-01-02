package library

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
)

func writeTestSkillDir(t *testing.T, dir, skillMD string, extra map[string]string) {
	t.Helper()
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	if skillMD != "" {
		if err := os.WriteFile(filepath.Join(dir, "SKILL.md"), []byte(skillMD), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	for rel, content := range extra {
		p := filepath.Join(dir, filepath.FromSlash(rel))
		if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(p, []byte(content), 0o644); err != nil {
			t.Fatal(err)
		}
	}
}

func TestSkillsDiscoverIdenticalDiffAndNonNilJSON(t *testing.T) {
	t.Parallel()
	home := t.TempDir()
	libDir := filepath.Join(home, ".clowder-l", "library")
	claudeSkills := filepath.Join(home, ".claude", "skills")
	codexSkills := filepath.Join(home, ".codex", "skills")
	_ = os.MkdirAll(claudeSkills, 0o755)
	_ = os.MkdirAll(codexSkills, 0o755)

	// Identical skill in claude and codex (.git / node_modules differences ignored)
	writeTestSkillDir(t, filepath.Join(claudeSkills, "same-skill"), "---\nname: same-skill\ndescription: Same desc\n---\nHello\n", map[string]string{
		"index.js":          "console.log(1)",
		".git/HEAD":         "ref: refs/heads/main",
		"node_modules/a.js": "ignored-1",
	})
	writeTestSkillDir(t, filepath.Join(codexSkills, "same-skill"), "---\nname: same-skill\ndescription: Same desc\n---\nHello\n", map[string]string{
		"index.js":          "console.log(1)",
		".git/HEAD":         "ref: refs/heads/dev",
		"node_modules/b.js": "ignored-2",
	})

	// Differing skill in claude and codex
	writeTestSkillDir(t, filepath.Join(claudeSkills, "diff-skill"), "---\nname: diff-skill\ndescription: v1\n---\n# V1\n", nil)
	writeTestSkillDir(t, filepath.Join(codexSkills, "diff-skill"), "---\nname: diff-skill\ndescription: v2\n---\n# V2\n", nil)

	mgr := NewManager(libDir, Options{HomeDir: home, DisablePATH: true})
	view, err := mgr.View()
	if err != nil {
		t.Fatal(err)
	}
	byName := map[string]DiscoveredSkillGroup{}
	for _, g := range view.DiscoveredSkillGroups {
		byName[g.Name] = g
		raw, _ := json.Marshal(g)
		if strings.Contains(string(raw), `"agents":null`) {
			t.Fatalf("discovered skill group serialized agents as null: %s", string(raw))
		}
	}

	same, ok := byName["same-skill"]
	if !ok || same.HasDiff || len(same.Variants) != 1 || len(same.Agents) != 2 {
		t.Fatalf("expected same-skill aggregated with 1 variant & 2 agents, got %+v", same)
	}
	diff, ok := byName["diff-skill"]
	if !ok || !diff.HasDiff || len(diff.Variants) != 2 || len(diff.Agents) != 2 {
		t.Fatalf("expected diff-skill with HasDiff=true & 2 variants, got %+v", diff)
	}
}

func TestSkillsDiscoverPreviewTruncationAndSafety(t *testing.T) {
	t.Parallel()
	home := t.TempDir()
	libDir := filepath.Join(home, ".clowder-l", "library")
	claudeSkills := filepath.Join(home, ".claude", "skills")
	big := strings.Repeat("猫", maxSkillPreviewBytes)
	writeTestSkillDir(t, filepath.Join(claudeSkills, "big-skill"), big, map[string]string{
		"helper.txt": "ok",
	})

	mgr := NewManager(libDir, Options{HomeDir: home, DisablePATH: true})
	view, err := mgr.View()
	if err != nil {
		t.Fatal(err)
	}
	var grp DiscoveredSkillGroup
	for _, g := range view.DiscoveredSkillGroups {
		if g.Name == "big-skill" {
			grp = g
		}
	}
	if grp.Name == "" || len(grp.Variants) == 0 {
		t.Fatalf("big-skill not discovered: %+v", view.DiscoveredSkillGroups)
	}

	// Valid preview must truncate cleanly on valid UTF-8 boundary
	prev, err := mgr.GetDiscoveredSkillPreview("big-skill", "claude", grp.Variants[0].ID)
	if err != nil {
		t.Fatalf("GetDiscoveredSkillPreview failed: %v", err)
	}
	if !prev.HasSkillMD || !prev.Truncated || len(prev.Content) > maxSkillPreviewBytes {
		t.Fatalf("expected truncated preview <= %d bytes, got len=%d truncated=%v", maxSkillPreviewBytes, len(prev.Content), prev.Truncated)
	}
	if !slices.Contains(prev.Files, "SKILL.md") || !slices.Contains(prev.Files, "helper.txt") {
		t.Fatalf("unexpected preview files: %+v", prev.Files)
	}

	// Path traversal names must be rejected
	if _, err := mgr.GetDiscoveredSkillPreview("../etc", "claude", grp.Variants[0].ID); err == nil {
		t.Fatalf("expected error on path traversal skill name")
	}
	// Wrong variantId must be rejected
	if _, err := mgr.GetDiscoveredSkillPreview("big-skill", "claude", "sd_wrong"); err == nil {
		t.Fatalf("expected error on wrong variantId")
	}
}

func TestSkillsDiscoverPartialTakeoverBackupAndLibraryReadOnlyDiff(t *testing.T) {
	t.Parallel()
	home := t.TempDir()
	libDir := filepath.Join(home, ".clowder-l", "library")
	claudeSkills := filepath.Join(home, ".claude", "skills")
	codexSkills := filepath.Join(home, ".codex", "skills")
	writeTestSkillDir(t, filepath.Join(claudeSkills, "my-skill"), "---\nname: my-skill\ndescription: claude v1\n---\nclaude body\n", nil)
	writeTestSkillDir(t, filepath.Join(codexSkills, "my-skill"), "---\nname: my-skill\ndescription: codex v2\n---\ncodex body\n", map[string]string{
		"codex-only.txt": "keep in backup",
	})

	mgr := NewManager(libDir, Options{HomeDir: home, DisablePATH: true})
	view, err := mgr.View()
	if err != nil {
		t.Fatal(err)
	}
	var grp DiscoveredSkillGroup
	for _, g := range view.DiscoveredSkillGroups {
		if g.Name == "my-skill" {
			grp = g
		}
	}
	var codexVariantID string
	for _, v := range grp.Variants {
		if slices.Contains(v.Agents, "codex") {
			codexVariantID = v.ID
		}
	}
	if codexVariantID == "" {
		t.Fatalf("codex variant missing in %+v", grp)
	}

	// Zero targets must be rejected
	if _, err := mgr.TakeoverDiscoveredSkill("my-skill", "codex", codexVariantID, nil); err == nil {
		t.Fatalf("expected error on zero target agents")
	}
	// Stale variantId must be rejected
	if _, err := mgr.TakeoverDiscoveredSkill("my-skill", "codex", "sd_stale", []string{"codex"}); err == nil {
		t.Fatalf("expected error on stale variantId")
	}

	// Partial takeover: adopt codex variant ONLY for codex (leave claude untouched!)
	res, err := mgr.TakeoverDiscoveredSkill("my-skill", "codex", codexVariantID, []string{"codex"})
	if err != nil {
		t.Fatalf("TakeoverDiscoveredSkill failed: %v", err)
	}
	if !slices.Contains(res.Agents, "codex") || res.BackupDir == "" {
		t.Fatalf("expected codex adopted with real backupDir, got %+v", res)
	}
	backupFile := filepath.Join(res.BackupDir, "skills", "codex", "my-skill", skillBackupContentDir, "codex-only.txt")
	if _, err := os.Stat(backupFile); err != nil {
		t.Fatalf("expected lossless backup file at %s: %v", backupFile, err)
	}

	// Claude directory must remain untouched
	claudeMD, _ := os.ReadFile(filepath.Join(claudeSkills, "my-skill", "SKILL.md"))
	if !strings.Contains(string(claudeMD), "claude body") {
		t.Fatalf("unchecked agent claude was unexpectedly modified: %s", string(claudeMD))
	}

	// Next View must show read-only InLibrary diff for claude with non-null agents arrays
	viewAfter, err := mgr.View()
	if err != nil {
		t.Fatal(err)
	}
	foundLibDiff := false
	for _, g := range viewAfter.DiscoveredSkillGroups {
		if g.Name == "my-skill" && g.InLibrary && g.HasDiff {
			foundLibDiff = true
			raw, _ := json.Marshal(g)
			if strings.Contains(string(raw), `"agents":null`) {
				t.Fatalf("InLibrary diff group serialized agents as null: %s", string(raw))
			}
		}
	}
	if !foundLibDiff {
		t.Fatalf("expected InLibrary diff group for my-skill after partial takeover, got %+v", viewAfter.DiscoveredSkillGroups)
	}

	// Attempting to take over already-registered library skill must be rejected
	if _, err := mgr.TakeoverDiscoveredSkill("my-skill", "claude", grp.Variants[0].ID, []string{"claude"}); err == nil {
		t.Fatalf("expected error when attempting takeover on InLibrary skill")
	}
}

func TestSkillsDiscoverCompareIncompleteBlocksTakeover(t *testing.T) {
	t.Parallel()
	home := t.TempDir()
	libDir := filepath.Join(home, ".clowder-l", "library")
	claudeSkills := filepath.Join(home, ".claude", "skills")
	extras := map[string]string{}
	for i := 0; i <= maxSkillDigestFiles; i++ {
		extras[fmt.Sprintf("f%03d.txt", i)] = "x"
	}
	writeTestSkillDir(t, filepath.Join(claudeSkills, "huge-skill"), "---\nname: huge-skill\n---\nhuge\n", extras)

	mgr := NewManager(libDir, Options{HomeDir: home, DisablePATH: true})
	view, err := mgr.View()
	if err != nil {
		t.Fatal(err)
	}
	var grp DiscoveredSkillGroup
	for _, g := range view.DiscoveredSkillGroups {
		if g.Name == "huge-skill" {
			grp = g
		}
	}
	if !grp.CompareIncomplete || len(grp.Variants) == 0 || !grp.Variants[0].CompareIncomplete {
		t.Fatalf("expected CompareIncomplete=true for oversized skill, got %+v", grp)
	}
	if _, err := mgr.TakeoverDiscoveredSkill("huge-skill", "claude", grp.Variants[0].ID, []string{"claude"}); err == nil {
		t.Fatalf("expected takeover blocked when CompareIncomplete=true")
	}
}

func TestSkillsDiscoverSymlinkSamePhysicalDirFastPath(t *testing.T) {
	t.Parallel()
	home := t.TempDir()
	libDir := filepath.Join(home, ".clowder-l", "library")
	claudeSkills := filepath.Join(home, ".claude", "skills")
	codexSkills := filepath.Join(home, ".codex", "skills")
	_ = os.MkdirAll(claudeSkills, 0o755)
	_ = os.MkdirAll(codexSkills, 0o755)

	src := filepath.Join(claudeSkills, "linked-skill")
	writeTestSkillDir(t, src, "---\nname: linked-skill\ndescription: shared\n---\nshared\n", nil)
	dst := filepath.Join(codexSkills, "linked-skill")
	if err := procutil.LinkDir(src, dst); err != nil {
		t.Fatalf("LinkDir failed: %v", err)
	}

	mgr := NewManager(libDir, Options{HomeDir: home, DisablePATH: true})
	view, err := mgr.View()
	if err != nil {
		t.Fatal(err)
	}
	for _, g := range view.DiscoveredSkillGroups {
		if g.Name == "linked-skill" {
			if g.HasDiff || len(g.Variants) != 1 || len(g.Agents) != 2 {
				t.Fatalf("expected symlinked same physical dir merged cleanly, got %+v", g)
			}
			return
		}
	}
	t.Fatalf("linked-skill not discovered: %+v", view.DiscoveredSkillGroups)
}

func TestSkillsDiscoverHelperFileEditInvalidatesFingerprint(t *testing.T) {
	t.Parallel()
	home := t.TempDir()
	libDir := filepath.Join(home, ".clowder-l", "library")
	claudeSkills := filepath.Join(home, ".claude", "skills")
	skillDir := filepath.Join(claudeSkills, "script-skill")
	writeTestSkillDir(t, skillDir, "---\nname: script-skill\ndescription: v1\n---\nbody\n", map[string]string{
		"run.js": "console.log('v1');",
	})

	mgr := NewManager(libDir, Options{HomeDir: home, DisablePATH: true})
	view, err := mgr.View()
	if err != nil {
		t.Fatal(err)
	}
	var oldVariant string
	for _, g := range view.DiscoveredSkillGroups {
		if g.Name == "script-skill" {
			oldVariant = g.Variants[0].ID
		}
	}
	if oldVariant == "" {
		t.Fatalf("script-skill missing from View(): %+v", view.DiscoveredSkillGroups)
	}

	// Modify ONLY run.js (keep SKILL.md untouched)
	if err := os.WriteFile(filepath.Join(skillDir, "run.js"), []byte("console.log('v2-modified');"), 0o644); err != nil {
		t.Fatal(err)
	}

	// Takeover with stale variantId MUST be rejected
	if _, err := mgr.TakeoverDiscoveredSkill("script-skill", "claude", oldVariant, []string{"claude"}); err == nil {
		t.Fatalf("expected stale variantId rejected after run.js edit")
	}

	// Fresh View() must reflect updated fingerprint
	view2, err := mgr.View()
	if err != nil {
		t.Fatal(err)
	}
	for _, g := range view2.DiscoveredSkillGroups {
		if g.Name == "script-skill" && g.Variants[0].ID == oldVariant {
			t.Fatalf("View() returned stale cached fingerprint after run.js edit")
		}
	}
}

func TestSkillsDiscoverTargetScopeValidation(t *testing.T) {
	t.Parallel()
	home := t.TempDir()
	libDir := filepath.Join(home, ".clowder-l", "library")
	claudeSkills := filepath.Join(home, ".claude", "skills")
	codexSkills := filepath.Join(home, ".codex", "skills")
	_ = os.MkdirAll(codexSkills, 0o755)

	// 1. Plain directory without SKILL.md must not be discovered or adopted
	writeTestSkillDir(t, filepath.Join(claudeSkills, "no-md-skill"), "", map[string]string{
		"readme.txt": "not a skill",
	})
	// 2. Valid source in claude, missing in codex
	writeTestSkillDir(t, filepath.Join(claudeSkills, "only-claude"), "---\nname: only-claude\n---\nbody\n", nil)
	// 3. Complete source in claude, oversized incomplete target in codex
	writeTestSkillDir(t, filepath.Join(claudeSkills, "mixed-size"), "---\nname: mixed-size\n---\nsmall\n", nil)
	hugeExtras := map[string]string{}
	for i := 0; i <= maxSkillDigestFiles; i++ {
		hugeExtras[fmt.Sprintf("h%03d.txt", i)] = "x"
	}
	writeTestSkillDir(t, filepath.Join(codexSkills, "mixed-size"), "---\nname: mixed-size\n---\nhuge\n", hugeExtras)
	// 4. Valid source in claude, same-name plain directory (no SKILL.md) in codex
	writeTestSkillDir(t, filepath.Join(claudeSkills, "valid-vs-plain"), "---\nname: valid-vs-plain\n---\nvalid\n", nil)
	writeTestSkillDir(t, filepath.Join(codexSkills, "valid-vs-plain"), "", map[string]string{
		"unrelated.txt": "must-not-be-overwritten",
	})

	mgr := NewManager(libDir, Options{HomeDir: home, DisablePATH: true})
	view, err := mgr.View()
	if err != nil {
		t.Fatal(err)
	}
	var onlyClaudeVar, mixedClaudeVar, validVsPlainVar string
	for _, g := range view.DiscoveredSkillGroups {
		switch g.Name {
		case "no-md-skill":
			t.Fatalf("plain directory without SKILL.md must not be discovered: %+v", g)
		case "only-claude":
			onlyClaudeVar = g.Variants[0].ID
		case "mixed-size":
			for _, v := range g.Variants {
				if slices.Contains(v.Agents, "claude") {
					mixedClaudeVar = v.ID
				}
			}
		case "valid-vs-plain":
			if slices.Contains(g.Agents, "codex") {
				t.Fatalf("plain directory target in codex must not be discovered: %+v", g)
			}
			validVsPlainVar = g.Variants[0].ID
		}
	}

	if _, err := mgr.TakeoverDiscoveredSkill("no-md-skill", "claude", "sd_fake", []string{"claude"}); err == nil {
		t.Fatalf("expected plain directory without SKILL.md rejected")
	}
	if _, err := mgr.TakeoverDiscoveredSkill("only-claude", "claude", onlyClaudeVar, []string{"nonexistent-agent"}); err == nil {
		t.Fatalf("expected nonexistent target agent rejected")
	}
	if _, err := mgr.TakeoverDiscoveredSkill("only-claude", "claude", onlyClaudeVar, []string{"codex"}); err == nil {
		t.Fatalf("expected target agent without discovered skill rejected")
	}
	if _, err := mgr.TakeoverDiscoveredSkill("mixed-size", "claude", mixedClaudeVar, []string{"claude", "codex"}); err == nil {
		t.Fatalf("expected oversized incomplete target rejected before overwriting")
	}
	if _, err := mgr.TakeoverDiscoveredSkill("valid-vs-plain", "claude", validVsPlainVar, []string{"claude", "codex"}); err == nil {
		t.Fatalf("expected plain directory target without SKILL.md rejected before overwriting")
	}
	gotUnrelated, err := os.ReadFile(filepath.Join(codexSkills, "valid-vs-plain", "unrelated.txt"))
	if err != nil || string(gotUnrelated) != "must-not-be-overwritten" {
		t.Fatalf("plain directory in codex was modified: err=%v got=%q", err, string(gotUnrelated))
	}
}

func TestSkillsDiscoverSaveFailureRollsBack(t *testing.T) {
	t.Parallel()
	home := t.TempDir()
	libDir := filepath.Join(home, ".clowder-l", "library")
	claudeSkills := filepath.Join(home, ".claude", "skills")
	skillDir := filepath.Join(claudeSkills, "rollback-skill")
	writeTestSkillDir(t, skillDir, "---\nname: rollback-skill\ndescription: orig\n---\norig content\n", map[string]string{
		"orig.txt": "keep-me",
	})

	mgr := NewManager(libDir, Options{HomeDir: home, DisablePATH: true})
	// Force library.json save failure by making library.json read-only directory conflict via real takeover + rollback helper
	view, err := mgr.View()
	if err != nil {
		t.Fatal(err)
	}
	var varID string
	for _, g := range view.DiscoveredSkillGroups {
		if g.Name == "rollback-skill" {
			varID = g.Variants[0].ID
		}
	}
	targets := mgr.targets()
	groups := groupSkillTargets(targets)
	var claudeGroup *skillDirGroup
	for _, g := range groups {
		if g.primary.ID == "claude" {
			claudeGroup = g
		}
	}
	if claudeGroup == nil || varID == "" {
		t.Fatalf("setup failed: claudeGroup=%v varID=%q", claudeGroup, varID)
	}
	libDst := mgr.skillPath("rollback-skill")
	if err := copyDirContents(skillDir, libDst); err != nil {
		t.Fatal(err)
	}
	backupRoot := mgr.backupRootDir()
	backup, prob := mgr.newSyncRound().takeoverSkillGroup(claudeGroup, "rollback-skill", libDst, backupRoot, true)
	if prob != nil || backup == nil {
		t.Fatalf("takeoverSkillGroup failed: prob=%+v backup=%+v", prob, backup)
	}
	if err := rollbackSkillTakeover(libDst, []*SkillBackup{backup}, []*skillDirGroup{claudeGroup}, "rollback-skill"); err != nil {
		t.Fatalf("rollbackSkillTakeover failed: %v", err)
	}
	if mgr.isManagedSkillEntry(skillDir, "rollback-skill") {
		t.Fatalf("target should no longer be marked managed after rollback")
	}
	got, err := os.ReadFile(filepath.Join(skillDir, "orig.txt"))
	if err != nil || string(got) != "keep-me" {
		t.Fatalf("original file not restored after rollback: err=%v got=%q", err, string(got))
	}
	if _, err := os.Stat(libDst); !os.IsNotExist(err) {
		t.Fatalf("library dir should be removed after rollback, err=%v", err)
	}
}
