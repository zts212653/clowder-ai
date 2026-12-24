package library

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"testing"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
)

func TestSkillConflictStructuredProblemAndTakeover(t *testing.T) {
	t.Parallel()
	mgr, home := setupTestEnv(t)

	// Prepare a source skill to import into the library.
	src := filepath.Join(home, "src-skill")
	if err := os.MkdirAll(src, 0o755); err != nil {
		t.Fatal(err)
	}
	skillMD := "---\nname: demo-conflict\ndescription: Conflict test\n---\nBody\n"
	if err := os.WriteFile(filepath.Join(src, "SKILL.md"), []byte(skillMD), 0o644); err != nil {
		t.Fatal(err)
	}

	// Place an unmanaged directory with identical SKILL.md plus .git (read-only object) and hidden file.
	claudeSkill := filepath.Join(home, ".claude", "skills", "demo-conflict")
	if err := os.MkdirAll(filepath.Join(claudeSkill, ".git", "objects"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(claudeSkill, "SKILL.md"), []byte(skillMD), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(claudeSkill, ".hidden"), []byte("secret-dotfile"), 0o644); err != nil {
		t.Fatal(err)
	}
	roObj := filepath.Join(claudeSkill, ".git", "objects", "ro")
	if err := os.WriteFile(roObj, []byte("git-object"), 0o444); err != nil {
		t.Fatal(err)
	}

	// Import targeting claude + codex.
	_, res, err := mgr.ImportSkills(context.Background(), src, []string{"claude", "codex"}, false)
	if err != nil {
		t.Fatal(err)
	}

	// Must produce structured skill_unmanaged problem for claude and leave original untouched.
	var found *Problem
	for i := range res.Problems {
		p := &res.Problems[i]
		if p.Kind == "skill" && p.Item == "demo-conflict" && p.Scope == "claude" {
			found = p
			break
		}
	}
	if found == nil {
		t.Fatalf("expected structured skill_unmanaged problem for claude, got %+v", res.Problems)
	}
	if found.Code != ProblemCodeSkillUnmanaged {
		t.Fatalf("expected code %q, got %q", ProblemCodeSkillUnmanaged, found.Code)
	}
	if !slices.Contains(found.Agents, "claude") {
		t.Fatalf("expected agents to include claude, got %v", found.Agents)
	}
	if found.Path == "" {
		t.Fatalf("expected path to be populated")
	}
	// Original unmanaged directory must still lack copy marker and keep .hidden.
	if _, err := os.Stat(filepath.Join(claudeSkill, skillCopyMarker)); err == nil {
		t.Fatalf("unmanaged skill should not be overwritten without explicit takeover")
	}

	// Takeover claude with lossless backup.
	backups, after, err := mgr.TakeoverSkill("demo-conflict", []string{"claude"})
	if err != nil {
		t.Fatalf("TakeoverSkill failed: %v", err)
	}
	if len(backups) != 1 || backups[0].Agent != "claude" {
		t.Fatalf("unexpected backups: %+v", backups)
	}
	if len(after.Problems) != 0 {
		t.Fatalf("expected problems cleared after takeover, got %+v", after.Problems)
	}
	// Verify lossless backup retained .hidden and .git/objects/ro inside content/.
	contentRoot := filepath.Join(backups[0].Path, skillBackupContentDir)
	if b, err := os.ReadFile(filepath.Join(contentRoot, ".hidden")); err != nil || string(b) != "secret-dotfile" {
		t.Fatalf("backup missing .hidden: err=%v content=%q", err, string(b))
	}
	if b, err := os.ReadFile(filepath.Join(contentRoot, ".git", "objects", "ro")); err != nil || string(b) != "git-object" {
		t.Fatalf("backup missing .git/objects/ro: err=%v content=%q", err, string(b))
	}
	if !mgr.isManagedSkillEntry(claudeSkill, "demo-conflict") {
		t.Fatalf("expected claudeSkill to be managed after takeover")
	}
}

func TestTakeoverSkillRegularFileRejected(t *testing.T) {
	t.Parallel()
	mgr, home := setupTestEnv(t)
	src := filepath.Join(home, "src-file")
	if err := os.MkdirAll(src, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(src, "SKILL.md"), []byte("---\nname: file-conflict\ndescription: File\n---\n"), 0o644); err != nil {
		t.Fatal(err)
	}

	codexFile := filepath.Join(home, ".codex", "skills", "file-conflict")
	if err := os.MkdirAll(filepath.Dir(codexFile), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(codexFile, []byte("plain file"), 0o644); err != nil {
		t.Fatal(err)
	}

	if _, _, err := mgr.ImportSkills(context.Background(), src, []string{"codex"}, false); err != nil {
		t.Fatal(err)
	}
	backups, res, err := mgr.TakeoverSkill("file-conflict", []string{"codex"})
	if err != nil {
		t.Fatal(err)
	}
	if len(backups) != 0 {
		t.Fatalf("regular file should not be backed up or taken over: %+v", backups)
	}
	if len(res.Problems) == 0 || !strings.Contains(res.Problems[0].Error, "not a directory") {
		t.Fatalf("expected regular file rejection problem, got %+v", res.Problems)
	}
	if b, err := os.ReadFile(codexFile); err != nil || string(b) != "plain file" {
		t.Fatalf("original regular file was altered: err=%v content=%q", err, string(b))
	}
}

func TestImportSkillsDuplicatePrecheckAndPreserveScope(t *testing.T) {
	t.Parallel()
	mgr, home := setupTestEnv(t)
	src := filepath.Join(home, "src-dup")
	if err := os.MkdirAll(src, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(src, "SKILL.md"), []byte("---\nname: dup-skill\ndescription: v1\n---\n"), 0o644); err != nil {
		t.Fatal(err)
	}

	// Initial import assigned only to claude (not allAgents).
	if _, _, err := mgr.ImportSkills(context.Background(), src, []string{"claude"}, false); err != nil {
		t.Fatal(err)
	}

	// Update source to v2 and re-import without replaceNames -> must fail with SkillExistsError and keep v1 intact.
	if err := os.WriteFile(filepath.Join(src, "SKILL.md"), []byte("---\nname: dup-skill\ndescription: v2\n---\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	_, _, err := mgr.ImportSkills(context.Background(), src, nil, true)
	var existsErr *SkillExistsError
	if !errors.As(err, &existsErr) || !slices.Equal(existsErr.Existing, []string{"dup-skill"}) {
		t.Fatalf("expected SkillExistsError([dup-skill]), got %v", err)
	}
	content, err := mgr.ReadSkillContent("dup-skill")
	if err != nil || !strings.Contains(content, "v1") {
		t.Fatalf("library skill should remain v1 after rejected duplicate import: err=%v content=%q", err, content)
	}

	// Authorized replace must update content AND preserve existing scope (claude only, allAgents=false).
	if _, _, err := mgr.ImportSkillsWithReplace(context.Background(), src, nil, true, []string{"dup-skill"}); err != nil {
		t.Fatal(err)
	}
	content, err = mgr.ReadSkillContent("dup-skill")
	if err != nil || !strings.Contains(content, "v2") {
		t.Fatalf("library skill should be v2 after authorized replace: err=%v content=%q", err, content)
	}
	view, err := mgr.View()
	if err != nil {
		t.Fatal(err)
	}
	var sk *SkillView
	for i := range view.Skills {
		if view.Skills[i].Name == "dup-skill" {
			sk = &view.Skills[i]
			break
		}
	}
	if sk == nil {
		t.Fatal("dup-skill missing from view")
	}
	if sk.AllAgents || !slices.Equal(sk.Agents, []string{"claude"}) {
		t.Fatalf("expected original distribution scope preserved (claude only), got all=%v agents=%v", sk.AllAgents, sk.Agents)
	}
}

func TestProblemEqual(t *testing.T) {
	t.Parallel()
	a := Problem{Scope: "codex", Kind: "skill", Item: "s", Code: ProblemCodeSkillUnmanaged, Path: "/p", Agents: []string{"a", "b"}, Error: "e"}
	b := Problem{Scope: "codex", Kind: "skill", Item: "s", Code: ProblemCodeSkillUnmanaged, Path: "/p", Agents: []string{"a", "b"}, Error: "e"}
	c := Problem{Scope: "codex", Kind: "skill", Item: "s", Code: ProblemCodeSkillUnmanaged, Path: "/p", Agents: []string{"a"}, Error: "e"}
	if !problemEqual(a, b) {
		t.Fatal("expected identical problems to be equal")
	}
	if problemEqual(a, c) {
		t.Fatal("expected problems with different Agents to differ")
	}
}

func TestBackupTreeRawPreservesUserLinksFilenameAndIsolatesMetadata(t *testing.T) {
	t.Parallel()
	base := t.TempDir()
	src := filepath.Join(base, "src")
	ext := filepath.Join(base, "ext")
	dst := filepath.Join(base, "backup")
	if err := os.MkdirAll(src, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(ext, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(ext, "keep.txt"), []byte("EXTERNAL"), 0o644); err != nil {
		t.Fatal(err)
	}
	// Put a user file with the old metadata filename inside src.
	userLinksFile := filepath.Join(src, ".clowder-backup-links.json")
	if err := os.WriteFile(userLinksFile, []byte("USER"), 0o644); err != nil {
		t.Fatal(err)
	}
	// Create an internal junction (Windows) or symlink (Unix) pointing to ext.
	innerLink := filepath.Join(src, "j")
	if runtime.GOOS == "windows" {
		if out, err := procutil.Command("cmd", "/c", "mklink", "/J", innerLink, ext).CombinedOutput(); err != nil {
			t.Fatalf("mklink /J failed: %v (%s)", err, string(out))
		}
		t.Cleanup(func() { _ = os.Remove(innerLink) })
	} else {
		if err := os.Symlink(ext, innerLink); err != nil {
			t.Fatal(err)
		}
	}

	if err := backupTreeRaw(src, dst); err != nil {
		t.Fatalf("backupTreeRaw failed: %v", err)
	}
	// User file inside content/ must be preserved verbatim.
	got, err := os.ReadFile(filepath.Join(dst, skillBackupContentDir, ".clowder-backup-links.json"))
	if err != nil || string(got) != "USER" {
		t.Fatalf("user .clowder-backup-links.json was altered or missing: err=%v body=%q", err, string(got))
	}
	// External target must remain untouched.
	if b, err := os.ReadFile(filepath.Join(ext, "keep.txt")); err != nil || string(b) != "EXTERNAL" {
		t.Fatalf("external target altered: err=%v body=%q", err, string(b))
	}
	// Either the link was recreated inside content/j OR recorded in sibling links.json.
	if _, err := os.ReadFile(filepath.Join(dst, skillBackupLinksFile)); err != nil {
		if _, isLink := readDirLink(filepath.Join(dst, skillBackupContentDir, "j")); !isLink {
			t.Fatalf("internal link neither preserved nor recorded in %s", skillBackupLinksFile)
		}
	}
}

func TestWriteBackupLinkTargetRejectsEmpty(t *testing.T) {
	t.Parallel()
	dst := filepath.Join(t.TempDir(), "backup")
	if err := writeBackupLinkTarget(dst, "   "); err == nil {
		t.Fatal("expected error for empty link target")
	}
}

func TestImportSkillsRejectsInBatchDuplicates(t *testing.T) {
	t.Parallel()
	mgr, home := setupTestEnv(t)
	batch := filepath.Join(home, "batch")
	for _, sub := range []string{"a", "b"} {
		dir := filepath.Join(batch, sub, "demo")
		if err := os.MkdirAll(dir, 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(dir, "SKILL.md"), []byte("---\nname: demo\ndescription: "+sub+"\n---\n"), 0o644); err != nil {
			t.Fatal(err)
		}
	}

	_, _, err := mgr.ImportSkills(context.Background(), batch, []string{"claude"}, false)
	if err == nil || !strings.Contains(err.Error(), "duplicate skill name") {
		t.Fatalf("expected duplicate skill name error, got %v", err)
	}
	view, err := mgr.View()
	if err != nil {
		t.Fatal(err)
	}
	if len(view.Skills) != 0 {
		t.Fatalf("expected zero skills written on in-batch duplicate, got %+v", view.Skills)
	}
	if _, statErr := os.Stat(mgr.skillPath("demo")); !os.IsNotExist(statErr) {
		t.Fatalf("expected no disk dir created on in-batch duplicate, got err=%v", statErr)
	}
}
