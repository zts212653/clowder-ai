package library

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
)

func TestUnrelatedMutationLeavesMixedSkillsAlone(t *testing.T) {
	t.Parallel()
	m, home := setupTestEnv(t)
	src := filepath.Join(t.TempDir(), "demo")
	writeTestSkillDir(t, src, "---\nname: demo\ndescription: test\n---\n", map[string]string{"run": "original"})
	if _, _, err := m.ImportSkills(context.Background(), src, []string{"claude"}, false); err != nil {
		t.Fatal(err)
	}
	project := t.TempDir()
	must := func(r SyncResult, e error) {
		t.Helper()
		if e != nil || len(r.Problems) > 0 {
			t.Fatal(e, r.Problems)
		}
	}
	must(m.SetProjectSkill(project, "demo", []string{"agy", "claude"}))
	for _, dir := range []string{home, project} {
		if !procutil.IsLink(filepath.Join(dir, ".claude", "skills", "demo")) {
			t.Fatal("missing link", dir)
		}
	}
	copyDir := filepath.Join(project, ".agents", "skills", "demo")
	if procutil.IsLink(copyDir) {
		t.Fatal("agy requires a copy")
	}
	if err := os.WriteFile(filepath.Join(m.skillPath("demo"), "run"), []byte("edited"), 0644); err != nil {
		t.Fatal(err)
	}
	must(m.SetInstructionAgents([]string{"claude"}))
	must(m.UpsertMCP(MCPServer{Name: "demo-mcp", Transport: "stdio", Command: "echo"}))
	must(m.SetProjectMCP(project, "demo-mcp", []string{"claude"}))
	mcp := filepath.Join(project, ".mcp.json")
	if err := os.Remove(mcp); err != nil {
		t.Fatal(err)
	}
	must(m.SetMCPAgents("demo-mcp", []string{"codex"}, false))
	if b, e := os.ReadFile(mcp); e != nil || !strings.Contains(string(b), "demo-mcp") {
		t.Fatal(e, string(b))
	}
	must(m.DeleteMCP("demo-mcp"))
	if b, _ := os.ReadFile(mcp); strings.Contains(string(b), "demo-mcp") {
		t.Fatal(string(b))
	}
	check := func(want string) {
		t.Helper()
		b, e := os.ReadFile(filepath.Join(copyDir, "run"))
		if e != nil || string(b) != want {
			t.Fatal(e, string(b))
		}
	}
	check("original")
	must(m.Sync())
	check("edited")
	if err := os.RemoveAll(m.skillPath("demo")); err != nil {
		t.Fatal(err)
	}
	r, e := m.Sync()
	if e != nil || len(r.Problems) < 2 {
		t.Fatal(e, r.Problems)
	}
	next, e := m.SetInstructionAgents(nil)
	if e != nil {
		t.Fatal(e)
	}
	v, e := m.View()
	if e != nil {
		t.Fatal(e)
	}
	for _, problems := range [][]Problem{next.Problems, v.Problems} {
		global, local := false, false
		for _, p := range problems {
			global = global || p.Kind == "skill"
			local = local || p.Kind == "project" && sameCanonicalProjectPath(p.Scope, project)
		}
		if !global || !local {
			t.Fatal(problems)
		}
	}
}
func TestCompleteCopyHash(t *testing.T) {
	t.Parallel()
	m, _ := setupTestEnv(t)
	src := m.skillPath("demo")
	dst := filepath.Join(t.TempDir(), "demo")
	files := map[string]string{}
	for i := range 220 {
		files[fmt.Sprintf("%03d", i)] = "foo"
	}
	writeTestSkillDir(t, src, "# demo", files)
	put := func(name, body string) {
		t.Helper()
		if err := os.WriteFile(filepath.Join(src, name), []byte(body), 0755); err != nil {
			t.Fatal(err)
		}
	}
	place := func(want bool) {
		t.Helper()
		changed, e := m.newSyncRound().placeSkill(src, dst, "demo", true)
		if e != nil || changed != want {
			t.Fatal(changed, e)
		}
		h, e := hashDir(dst)
		if e != nil || !skillCopyMatchesHash(h, dst) {
			t.Fatal("incorrect copy marker", e)
		}
	}
	place(true)
	place(false)
	for _, name := range []string{".DS_Store", skillCopyMarker, "node_modules/junk"} {
		if err := os.MkdirAll(filepath.Dir(filepath.Join(src, name)), 0755); err != nil {
			t.Fatal(err)
		}
		put(name, "ignored")
	}
	place(false)
	put("219", "bar")
	place(true)
	put(".hidden", "yes")
	place(true)
	if err := os.Rename(filepath.Join(src, ".hidden"), filepath.Join(src, ".other")); err != nil {
		t.Fatal(err)
	}
	place(true)
	if err := os.Remove(filepath.Join(src, ".other")); err != nil {
		t.Fatal(err)
	}
	place(true)
	old := time.Now().Add(-time.Hour)
	entries, e := os.ReadDir(src)
	if e != nil {
		t.Fatal(e)
	}
	for _, entry := range entries {
		if err := os.Chtimes(filepath.Join(src, entry.Name()), old, old); err != nil {
			t.Fatal(err)
		}
	}
	place(false)
	put("219", "baz")
	place(true)
	if runtime.GOOS != "windows" {
		put("script", "#!/bin/sh")
		place(true)
		if fi, e := os.Stat(filepath.Join(dst, "script")); e != nil || fi.Mode()&0111 == 0 {
			t.Fatal(fi, e)
		}
	}
}
func TestCopyHashLinkedContent(t *testing.T) {
	t.Parallel()
	m, _ := setupTestEnv(t)
	root := t.TempDir()
	target := t.TempDir()
	file := filepath.Join(target, "script")
	if err := os.WriteFile(file, []byte("one"), 0644); err != nil {
		t.Fatal(err)
	}
	if err := procutil.LinkDir(target, filepath.Join(root, "nested")); err != nil {
		t.Fatal(err)
	}
	first, e := m.newSyncRound().copyHash(root)
	if e != nil {
		t.Fatal(e)
	}
	if err := os.WriteFile(file, []byte("two"), 0644); err != nil {
		t.Fatal(err)
	}
	if h, e := m.newSyncRound().copyHash(root); e != nil || h == first {
		t.Fatal(h, e)
	}
	// Directory junctions work on Windows without developer privileges.
	if runtime.GOOS != "windows" {
		if err := os.Symlink(file, filepath.Join(root, "file")); err != nil {
			t.Fatal(err)
		}
	}
	if _, e := m.newSyncRound().copyHash(root); e != nil {
		t.Fatal(e)
	}
	if err := os.Remove(file); err != nil {
		t.Fatal(err)
	}
	if err := os.Remove(target); err != nil {
		t.Fatal(err)
	}
	if h, e := m.newSyncRound().copyHash(root); e == nil || h != "" {
		t.Fatal("broken link produced hash", h, e)
	}
}

func TestManualSyncRevalidatesPreservedTimestamps(t *testing.T) {
	t.Parallel()
	m, home := setupTestEnv(t)
	src := filepath.Join(t.TempDir(), "demo")
	writeTestSkillDir(t, src, "---\nname: demo\ndescription: test\n---\n", map[string]string{"run": "one"})
	if _, _, err := m.ImportSkills(context.Background(), src, []string{"claude"}, false); err != nil {
		t.Fatal(err)
	}
	root := m.skillPath("demo")
	file := filepath.Join(root, "run")
	old := time.Now().Add(-time.Hour).Truncate(time.Second)
	for _, f := range []string{file, filepath.Join(root, "SKILL.md")} {
		if e := os.Chtimes(f, old, old); e != nil {
			t.Fatal(e)
		}
	}
	if _, err := m.SetSkillMode("copy"); err != nil {
		t.Fatal(err)
	}
	check := func(body string, stamp time.Time, manual bool) {
		t.Helper()
		if e := os.WriteFile(file, []byte(body), 0644); e != nil {
			t.Fatal(e)
		}
		if e := os.Chtimes(file, stamp, stamp); e != nil {
			t.Fatal(e)
		}
		var err error
		if manual {
			_, err = m.Sync()
		} else {
			_, err = m.SetSkillAgents("demo", []string{"claude"}, false)
		}
		if err != nil {
			t.Fatal(err)
		}
		b, e := os.ReadFile(filepath.Join(home, ".claude", "skills", "demo", "run"))
		if e != nil || string(b) != body {
			t.Fatal(e, string(b))
		}
	}
	check("two", old, true)
	recent := time.Now().Add(time.Second).Truncate(time.Second)
	check("abc", recent, false)
	check("def", recent, false)
}

func TestSingleSkillMutationsSkipUntouchedSkillsInCopyMode(t *testing.T) {
	t.Parallel()
	m, home := setupTestEnv(t)
	must := func(r SyncResult, e error) SyncResult {
		t.Helper()
		if e != nil {
			t.Fatal(e)
		}
		return r
	}

	// Prepare three skills: heavy (untouched), target (mutated), conflict (produces unmanaged conflict).
	for _, name := range []string{"heavy", "target", "conflict"} {
		src := filepath.Join(t.TempDir(), name)
		writeTestSkillDir(t, src, "---\nname: "+name+"\ndescription: "+name+"\n---\n", map[string]string{"run": "original"})
		if _, _, err := m.ImportSkills(context.Background(), src, []string{"claude", "codex"}, false); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := m.SetSkillMode("copy"); err != nil {
		t.Fatal(err)
	}
	// Replace claude's conflict copy with an unmanaged directory so Sync records a conflict problem.
	conflictDst := filepath.Join(home, ".claude", "skills", "conflict")
	if err := os.RemoveAll(conflictDst); err != nil {
		t.Fatal(err)
	}
	writeTestSkillDir(t, conflictDst, "---\nname: conflict\ndescription: user\n---\n", nil)

	project := t.TempDir()
	must(m.SetProjectSkill(project, "heavy", []string{"claude"}))
	must(m.SetProjectSkill(project, "target", []string{"claude"}))
	must(m.SetInstructionAgents([]string{"claude"}))

	initial := must(m.Sync())
	hasConflict := func(probs []Problem) bool {
		return slices.ContainsFunc(probs, func(p Problem) bool {
			return p.Kind == "skill" && p.Item == "conflict" && p.Code == ProblemCodeSkillUnmanaged
		})
	}
	if !hasConflict(initial.Problems) {
		t.Fatalf("expected conflict problem after Sync, got %+v", initial.Problems)
	}

	// Simulate cold cache after restart + external edit to untouched skill + deleted instruction file.
	m.mu.Lock()
	clear(m.copyHashes)
	m.mu.Unlock()
	if err := os.WriteFile(filepath.Join(m.skillPath("heavy"), "run"), []byte("edited"), 0644); err != nil {
		t.Fatal(err)
	}
	claudeMD := filepath.Join(home, ".claude", "CLAUDE.md")
	if err := os.Remove(claudeMD); err != nil {
		t.Fatal(err)
	}
	heavyKey := procutil.PathKey(resolveSkillDirPath(m.skillPath("heavy")))
	assertHeavyUntouched := func(step string, probs []Problem) {
		t.Helper()
		m.mu.RLock()
		_, hashed := m.copyHashes[heavyKey]
		m.mu.RUnlock()
		if hashed {
			t.Fatalf("%s: untouched skill 'heavy' was unexpectedly hashed", step)
		}
		for _, dir := range []string{
			filepath.Join(home, ".claude", "skills", "heavy"),
			filepath.Join(home, ".codex", "skills", "heavy"),
		} {
			b, err := os.ReadFile(filepath.Join(dir, "run"))
			if err != nil || string(b) != "original" {
				t.Fatalf("%s: heavy copy %s changed: %q %v", step, dir, string(b), err)
			}
		}
		if _, err := os.Stat(claudeMD); !os.IsNotExist(err) {
			t.Fatalf("%s: unrelated instructions file was rewritten: %v", step, err)
		}
		if !hasConflict(probs) {
			t.Fatalf("%s: unrelated conflict problem was lost: %+v", step, probs)
		}
	}

	// 1. Toggle single skill off codex (keep on claude).
	r1 := must(m.SetSkillAgents("target", []string{"claude"}, false))
	assertHeavyUntouched("SetSkillAgents", r1.Problems)
	if _, err := os.Stat(filepath.Join(home, ".codex", "skills", "target")); !os.IsNotExist(err) {
		t.Fatalf("target not removed from codex: %v", err)
	}
	if _, err := os.Stat(filepath.Join(home, ".claude", "skills", "target", "run")); err != nil {
		t.Fatalf("target missing on claude: %v", err)
	}
	lib, _, err := m.loadLocked()
	if err != nil {
		t.Fatal(err)
	}
	if !slices.Contains(lib.Applied["claude"].Skills, "heavy") || !slices.Contains(lib.Applied["claude"].Skills, "target") {
		t.Fatalf("unexpected claude applied skills: %v", lib.Applied["claude"].Skills)
	}
	if !slices.Contains(lib.Applied["codex"].Skills, "heavy") || slices.Contains(lib.Applied["codex"].Skills, "target") {
		t.Fatalf("unexpected codex applied skills: %v", lib.Applied["codex"].Skills)
	}

	// 2. Delete single skill: removes global + project copies with zero hashing.
	m.mu.Lock()
	clear(m.copyHashes)
	m.mu.Unlock()
	r2 := must(m.DeleteSkill("target", true))
	assertHeavyUntouched("DeleteSkill", r2.Problems)
	m.mu.RLock()
	hashCount := len(m.copyHashes)
	m.mu.RUnlock()
	if hashCount != 0 {
		t.Fatalf("DeleteSkill hashed %d skills, want 0", hashCount)
	}
	for _, dst := range []string{
		filepath.Join(home, ".claude", "skills", "target"),
		filepath.Join(project, ".claude", "skills", "target"),
	} {
		if _, err := os.Stat(dst); !os.IsNotExist(err) {
			t.Fatalf("deleted target still present at %s: %v", dst, err)
		}
	}

	// 3. Remove project skill: touches only that project skill, not global copies.
	r3 := must(m.SetProjectSkill(project, "heavy", nil))
	assertHeavyUntouched("SetProjectSkill", r3.Problems)
	if _, err := os.Stat(filepath.Join(project, ".claude", "skills", "heavy")); !os.IsNotExist(err) {
		t.Fatalf("project heavy skill not removed: %v", err)
	}

	// 4. Explicit Sync() reconciles everything again.
	r4 := must(m.Sync())
	if !hasConflict(r4.Problems) {
		t.Fatalf("Sync lost conflict problem: %+v", r4.Problems)
	}
	for _, dir := range []string{
		filepath.Join(home, ".claude", "skills", "heavy"),
		filepath.Join(home, ".codex", "skills", "heavy"),
	} {
		b, err := os.ReadFile(filepath.Join(dir, "run"))
		if err != nil || string(b) != "edited" {
			t.Fatalf("Sync did not refresh heavy copy %s: %q %v", dir, string(b), err)
		}
	}
	if _, err := os.Stat(claudeMD); err != nil {
		t.Fatalf("Sync did not restore CLAUDE.md: %v", err)
	}
}
