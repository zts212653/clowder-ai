package library

import (
	"fmt"
	"os"
	"path/filepath"
	"testing"
)

// benchSkillsViewFixture builds a home with several discovered skills: one plain skill,
// one containing node_modules (ignored), and one oversized skill (> maxSkillDigestFiles).
// It reports whether a legal internal symlink could be created on this platform.
type benchTB interface {
	Helper()
	TempDir() string
	Fatal(args ...any)
	Logf(format string, args ...any)
}

func writeBenchSkillDir(tb benchTB, dir, skillMD string, extra map[string]string) {
	tb.Helper()
	if err := os.MkdirAll(dir, 0o755); err != nil {
		tb.Fatal(err)
	}
	if skillMD != "" {
		if err := os.WriteFile(filepath.Join(dir, "SKILL.md"), []byte(skillMD), 0o644); err != nil {
			tb.Fatal(err)
		}
	}
	for rel, content := range extra {
		p := filepath.Join(dir, filepath.FromSlash(rel))
		if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
			tb.Fatal(err)
		}
		if err := os.WriteFile(p, []byte(content), 0o644); err != nil {
			tb.Fatal(err)
		}
	}
}

func benchSkillsViewFixture(b *testing.B, includeSymlink bool) (home, libDir string) {
	b.Helper()
	home = b.TempDir()
	libDir = filepath.Join(home, ".clowder-l", "library")
	claudeSkills := filepath.Join(home, ".claude", "skills")
	codexSkills := filepath.Join(home, ".codex", "skills")
	for _, d := range []string{claudeSkills, codexSkills} {
		if err := os.MkdirAll(d, 0o755); err != nil {
			b.Fatal(err)
		}
	}
	// Plain skill with a handful of files.
	writeBenchSkillDir(b, filepath.Join(claudeSkills, "plain-skill"), "---\nname: plain-skill\ndescription: plain\n---\nbody\n", map[string]string{
		"index.js": "console.log(1)",
		"lib/a.js": "export const a = 1",
	})
	// Skill with node_modules that must be ignored by stamp/digest.
	nmExtras := map[string]string{"index.js": "console.log(2)"}
	for i := 0; i < 40; i++ {
		nmExtras[fmt.Sprintf("node_modules/dep%02d/index.js", i)] = "module.exports = 1;"
	}
	writeBenchSkillDir(b, filepath.Join(claudeSkills, "modules-skill"), "---\nname: modules-skill\ndescription: modules\n---\nbody\n", nmExtras)
	// Oversized skill: digest incomplete but stamp must still cache.
	bigExtras := map[string]string{}
	for i := 0; i <= maxSkillDigestFiles; i++ {
		bigExtras[fmt.Sprintf("f%03d.txt", i)] = "x"
	}
	writeBenchSkillDir(b, filepath.Join(claudeSkills, "big-skill"), "---\nname: big-skill\n---\nbig\n", bigExtras)
	// Same name in codex too, forcing discovery to digest multiple variants.
	writeBenchSkillDir(b, filepath.Join(codexSkills, "plain-skill"), "---\nname: plain-skill\ndescription: plain\n---\nbody v2\n", map[string]string{
		"index.js": "console.log(3)",
	})
	if includeSymlink {
		target := filepath.Join(claudeSkills, "plain-skill", "index.js")
		if err := os.Symlink(target, filepath.Join(claudeSkills, "plain-skill", "alias.js")); err != nil {
			b.Logf("symlink unavailable, benchmark covers oversized/node_modules skills only: %v", err)
		}
	}
	return home, libDir
}

func BenchmarkSkillsViewWithOversizedAndNodeModules(b *testing.B) {
	home, libDir := benchSkillsViewFixture(b, false)
	mgr := NewManager(libDir, Options{HomeDir: home, DisablePATH: true})
	if _, err := mgr.View(); err != nil {
		b.Fatal(err)
	}
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		if _, err := mgr.View(); err != nil {
			b.Fatal(err)
		}
	}
}

func BenchmarkSkillsViewWithSymlink(b *testing.B) {
	home, libDir := benchSkillsViewFixture(b, true)
	mgr := NewManager(libDir, Options{HomeDir: home, DisablePATH: true})
	if _, err := mgr.View(); err != nil {
		b.Fatal(err)
	}
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		if _, err := mgr.View(); err != nil {
			b.Fatal(err)
		}
	}
}
