package library

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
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
		changed, e := m.placeSkill(src, dst, "demo", true)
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
	first, e := m.copyHash(root)
	if e != nil {
		t.Fatal(e)
	}
	if err := os.WriteFile(file, []byte("two"), 0644); err != nil {
		t.Fatal(err)
	}
	if h, e := m.copyHash(root); e != nil || h == first {
		t.Fatal(h, e)
	}
	// Directory junctions work on Windows without developer privileges.
	if runtime.GOOS != "windows" {
		if err := os.Symlink(file, filepath.Join(root, "file")); err != nil {
			t.Fatal(err)
		}
	}
	if _, e := m.copyHash(root); e != nil {
		t.Fatal(e)
	}
	if err := os.Remove(file); err != nil {
		t.Fatal(err)
	}
	if err := os.Remove(target); err != nil {
		t.Fatal(err)
	}
	if h, e := m.copyHash(root); e == nil || h != "" {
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
