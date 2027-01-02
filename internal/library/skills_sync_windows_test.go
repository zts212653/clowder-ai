package library

import (
	"context"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
)

func TestCopyHashWindowsJunction(t *testing.T) {
	t.Parallel()
	m, _ := setupTestEnv(t)
	root, target := t.TempDir(), t.TempDir()
	link := filepath.Join(root, "nested")
	if err := procutil.CreateWindowsJunction(target, link); err != nil {
		t.Fatal(err)
	}
	file := filepath.Join(target, "script")
	past := time.Now().Add(-time.Hour)
	write := func(body string) string {
		t.Helper()
		if err := os.WriteFile(file, []byte(body), 0644); err != nil {
			t.Fatal(err)
		}
		if err := os.Chtimes(file, past, past); err != nil {
			t.Fatal(err)
		}
		h, e := m.newSyncRound().copyHash(root)
		if e != nil {
			t.Fatal(e)
		}
		return h
	}
	first := write("one")
	if write("two") == first {
		t.Fatal("junction content change missed")
	}
	dst := t.TempDir()
	if err := copyDirContents(root, dst); err != nil {
		t.Fatal(err)
	}
	if b, e := os.ReadFile(filepath.Join(dst, "nested", "script")); e != nil || string(b) != "two" {
		t.Fatal(string(b), e)
	}
	if err := os.RemoveAll(target); err != nil {
		t.Fatal(err)
	}
	if h, e := m.newSyncRound().copyHash(root); e == nil || h != "" {
		t.Fatal("broken junction", h, e)
	}
	if err := procutil.Remove(link); err != nil {
		t.Fatal(err)
	}
	if err := procutil.CreateWindowsJunction(root, link); err != nil {
		t.Fatal(err)
	}
	defer procutil.Remove(link)
	if err := copyDirContents(root, t.TempDir()); err == nil {
		t.Fatal("copied cyclic junction")
	}
	if h, e := m.newSyncRound().copyHash(root); e == nil || h != "" {
		t.Fatal("cyclic junction", h, e)
	}
}

func TestRetryLockedSkillRemoval(t *testing.T) {
	t.Parallel()
	m, home := setupTestEnv(t)
	src := filepath.Join(t.TempDir(), "demo")
	writeTestSkillDir(t, src, "---\nname: demo\ndescription: demo\n---\n", nil)
	if _, err := m.SetSkillMode("copy"); err != nil {
		t.Fatal(err)
	}
	if _, _, err := m.ImportSkills(context.Background(), src, []string{"claude"}, false); err != nil {
		t.Fatal(err)
	}
	dst := filepath.Join(home, ".claude", "skills", "demo")
	f, err := os.Open(filepath.Join(dst, "SKILL.md"))
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	r, err := m.SetSkillAgents("demo", nil, false)
	if err != nil || len(r.Problems) != 1 || !slices.Contains(r.Problems[0].Agents, "claude") || r.Problems[0].Item != "demo" {
		t.Fatal(err, r.Problems)
	}
	check := func(want bool) {
		t.Helper()
		lib, _, e := m.loadLocked()
		if e != nil {
			t.Fatal(e)
		}
		if slices.Contains(lib.Applied["claude"].Skills, "demo") != want {
			t.Fatal(lib.Applied["claude"])
		}
	}
	check(true)
	if err := f.Close(); err != nil {
		t.Fatal(err)
	}
	r, err = m.Sync()
	if err != nil || len(r.Problems) != 0 {
		t.Fatal(err, r.Problems)
	}
	check(false)
	if _, err := os.Stat(dst); !os.IsNotExist(err) {
		t.Fatal("residue", err)
	}
}

func interruptedCopyFixture(t *testing.T) (*Manager, string) {
	t.Helper()
	m, home := setupTestEnv(t)
	src := filepath.Join(t.TempDir(), "demo")
	writeTestSkillDir(t, src, "---\nname: demo\ndescription: demo\n---\n", map[string]string{"scripts/run.js": "run()"})
	if _, err := m.SetSkillMode("copy"); err != nil {
		t.Fatal(err)
	}
	if _, _, err := m.ImportSkills(context.Background(), src, []string{"claude"}, false); err != nil {
		t.Fatal(err)
	}
	return m, home
}

func lockSkillScript(t *testing.T, dst string) *os.File {
	t.Helper()
	f, err := os.Open(filepath.Join(dst, "scripts", "run.js"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = f.Close() })
	return f
}

func TestReenableInterruptedSkillCopy(t *testing.T) {
	t.Parallel()
	m, home := interruptedCopyFixture(t)
	dst := filepath.Join(home, ".claude", "skills", "demo")
	h, err := hashDir(m.skillPath("demo"))
	if err != nil {
		t.Fatal(err)
	}
	f := lockSkillScript(t, dst)
	r, err := m.SetSkillAgents("demo", nil, false)
	if err != nil || len(r.Problems) != 1 {
		t.Fatal(err, r.Problems)
	}
	if _, e := os.Stat(filepath.Join(dst, "SKILL.md")); !os.IsNotExist(e) {
		t.Fatalf("expected partial deletion: %v", e)
	}
	if _, e := os.Stat(filepath.Join(dst, skillCopyMarker)); e != nil {
		t.Fatal(e)
	}
	if skillCopyMatchesHash(h, dst) {
		t.Error("partial copy still marked complete")
	}
	if err := f.Close(); err != nil {
		t.Fatal(err)
	}
	r, err = m.SetSkillAgents("demo", []string{"claude"}, false)
	if err != nil || len(r.Problems) != 0 {
		t.Fatal(err, r.Problems)
	}
	if got, e := hashDir(dst); e != nil || got != h || !skillCopyMatchesHash(h, dst) {
		t.Fatalf("incomplete restored copy: %s, want %s, err %v", got, h, e)
	}
}

func interruptedProjectRemoval(t *testing.T) (*Manager, string, func(bool)) {
	t.Helper()
	m, _ := interruptedCopyFixture(t)
	dir := t.TempDir()
	if err := os.MkdirAll(filepath.Join(dir, ".git", "info"), 0755); err != nil {
		t.Fatal(err)
	}
	const rel = ".agents/skills/demo"
	dst := filepath.Join(dir, rel)
	if _, err := m.SetProjectSkill(dir, "demo", []string{"agy"}); err != nil {
		t.Fatal(err)
	}
	f := lockSkillScript(t, dst)
	r, err := m.SetProjectSkill(dir, "demo", nil)
	if err != nil || len(r.Problems) != 1 || r.Problems[0].Kind != "project" || r.Problems[0].Item != rel || !sameCanonicalProjectPath(r.Problems[0].Scope, dir) {
		t.Fatal(err, r.Problems)
	}
	check := func(want bool) {
		t.Helper()
		lib, _, err := m.loadLocked()
		if err != nil {
			t.Fatal(err)
		}
		if len(lib.Projects) != 1 || slices.Contains(lib.Projects[0].Placed, rel) != want {
			t.Fatal(lib.Projects)
		}
		b, err := os.ReadFile(filepath.Join(dir, ".git", "info", "exclude"))
		if err != nil && !(os.IsNotExist(err) && !want) {
			t.Fatal(err)
		}
		if strings.Contains(string(b), "/"+rel) != want {
			t.Fatal(string(b))
		}
	}
	check(true)
	if r, e := m.SetInstructionAgents(nil); e != nil || len(r.Problems) != 1 || r.Problems[0].Item != rel {
		t.Fatal(e, r.Problems)
	}
	if err := f.Close(); err != nil {
		t.Fatal(err)
	}
	return m, dst, check
}

func TestRetryProjectSkillRemoval(t *testing.T) {
	t.Parallel()
	m, dst, check := interruptedProjectRemoval(t)
	r, err := m.Sync()
	if err != nil || len(r.Problems) != 0 {
		t.Fatal(err, r.Problems)
	}
	check(false)
	if _, e := os.Stat(dst); !os.IsNotExist(e) {
		t.Fatal("project copy remains", e)
	}
}

func TestProjectRemovalRetryPreservesUserReplacement(t *testing.T) {
	t.Parallel()
	m, dst, check := interruptedProjectRemoval(t)
	if err := os.RemoveAll(dst); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(dst, 0755); err != nil {
		t.Fatal(err)
	}
	userFile := filepath.Join(dst, "SKILL.md")
	const content = "user-owned replacement"
	if err := os.WriteFile(userFile, []byte(content), 0644); err != nil {
		t.Fatal(err)
	}
	if r, err := m.Sync(); err != nil || len(r.Problems) != 0 {
		t.Fatal(err, r.Problems)
	}
	check(false)
	if got, err := os.ReadFile(userFile); err != nil || string(got) != content {
		t.Fatalf("replacement lost: %q, %v", got, err)
	}
}
