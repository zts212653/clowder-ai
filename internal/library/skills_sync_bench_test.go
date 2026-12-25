package library

import (
	"fmt"
	"os"
	"path/filepath"
	"testing"
)

func BenchmarkSkillsSync(b *testing.B) {
	for _, n := range []int{11673, 10000} {
		b.Run(fmt.Sprint(n), func(b *testing.B) {
			home := b.TempDir()
			for _, d := range []string{".claude", ".codex", ".gemini/antigravity-cli", ".config/devin", ".dsh", ".pi/agent", ".kimi", ".grok"} {
				if err := os.MkdirAll(filepath.Join(home, d), 0755); err != nil {
					b.Fatal(err)
				}
			}
			m := NewManager(filepath.Join(home, "lib"), Options{HomeDir: home, DisablePATH: true})
			if gs := groupSkillTargets(m.targets()); len(gs) != 8 {
				for _, g := range gs {
					b.Log(g.primary.ID)
				}
				b.Fatal(len(gs))
			}
			lib, _, err := m.loadLocked()
			if err != nil {
				b.Fatal(err)
			}
			lib.SkillMode = "copy"
			lib.Skills = []Skill{{Name: "large", AllAgents: true}}
			for range 2 {
				lib.Projects = append(lib.Projects, &Project{Dir: b.TempDir(), Skills: map[string][]string{"large": {"agy"}}})
			}
			if err := m.saveLocked(lib); err != nil {
				b.Fatal(err)
			}
			files := map[string]string{}
			for i := 1; i < n; i++ {
				ext := "svg"
				if n == 10000 {
					ext = []string{"sh", "png", "md"}[i%3]
				}
				files[fmt.Sprintf("assets/%d/%d.%s", i/100, i, ext)] = ext
			}
			writeBenchSkillDir(b, m.skillPath("large"), "# large", files)
			for _, op := range []string{"cold", "hot", "instructions", "mcp"} {
				b.Run(op, func(b *testing.B) {
					for range b.N {
						if op == "cold" {
							b.StopTimer()
							for _, g := range groupSkillTargets(m.targets()) {
								if err := os.RemoveAll(filepath.Join(g.primary.SkillsDir, "large")); err != nil {
									b.Fatal(err)
								}
							}
							for _, p := range lib.Projects {
								if err := os.RemoveAll(filepath.Join(p.Dir, ".agents", "skills", "large")); err != nil {
									b.Fatal(err)
								}
							}
							b.StartTimer()
						}
						var r SyncResult
						var e error
						switch op {
						case "instructions":
							r, e = m.SetInstructionAgents([]string{"claude"})
						case "mcp":
							r, e = m.UpsertMCP(MCPServer{Name: "demo", Command: "demo", Transport: "stdio", Agents: []string{"claude"}})
						default:
							r, e = m.SetSkillAgents("large", nil, true)
						}
						if e != nil || len(r.Problems) > 0 {
							b.Fatal(e, r.Problems)
						}
					}
				})
			}
		})
	}
}

func BenchmarkSingleSkillToggleInLargeCopyLibrary(b *testing.B) {
	home := b.TempDir()
	for _, d := range []string{".claude", ".codex"} {
		if err := os.MkdirAll(filepath.Join(home, d), 0755); err != nil {
			b.Fatal(err)
		}
	}
	m := NewManager(filepath.Join(home, "lib"), Options{HomeDir: home, DisablePATH: true})
	lib, _, err := m.loadLocked()
	if err != nil {
		b.Fatal(err)
	}
	lib.SkillMode = "copy"

	// Mirror 125 skills (~9000 files across 2 agents in copy mode) with a few large skills.
	const totalSkills = 125
	for i := range totalSkills {
		name := fmt.Sprintf("skill-%03d", i)
		lib.Skills = append(lib.Skills, Skill{Name: name, AllAgents: true})
		files := map[string]string{"scripts/run.sh": "echo ok\n"}
		if i < 3 {
			for j := range 1200 {
				files[fmt.Sprintf("assets/%d/f%d.txt", j/100, j)] = "payload-data-block"
			}
		} else {
			for j := range 45 {
				files[fmt.Sprintf("docs/f%d.md", j)] = "doc"
			}
		}
		writeBenchSkillDir(b, m.skillPath(name), "# "+name, files)
	}
	if err := m.saveLocked(lib); err != nil {
		b.Fatal(err)
	}
	if r, err := m.Sync(); err != nil || len(r.Problems) > 0 {
		b.Fatal(err, r.Problems)
	}

	b.Run("toggle_cold", func(b *testing.B) {
		for i := range b.N {
			b.StopTimer()
			m.mu.Lock()
			clear(m.copyHashes)
			m.mu.Unlock()
			agents := []string{"claude"}
			if i%2 == 1 {
				agents = []string{"claude", "codex"}
			}
			b.StartTimer()
			r, err := m.SetSkillAgents("skill-124", agents, false)
			if err != nil || len(r.Problems) > 0 {
				b.Fatal(err, r.Problems)
			}
		}
	})

	b.Run("toggle_hot", func(b *testing.B) {
		for i := range b.N {
			agents := []string{"claude"}
			if i%2 == 1 {
				agents = []string{"claude", "codex"}
			}
			r, err := m.SetSkillAgents("skill-124", agents, false)
			if err != nil || len(r.Problems) > 0 {
				b.Fatal(err, r.Problems)
			}
		}
	})

	b.Run("delete_cold", func(b *testing.B) {
		for range b.N {
			b.StopTimer()
			m.mu.Lock()
			clear(m.copyHashes)
			m.mu.Unlock()
			b.StartTimer()
			r, err := m.DeleteSkill("skill-123", true)
			if err != nil || len(r.Problems) > 0 {
				b.Fatal(err, r.Problems)
			}
			b.StopTimer()
			writeBenchSkillDir(b, m.skillPath("skill-123"), "# skill-123", map[string]string{"scripts/run.sh": "echo ok\n"})
			l, _, lerr := m.loadLocked()
			if lerr != nil {
				b.Fatal(lerr)
			}
			l.Skills = append(l.Skills, Skill{Name: "skill-123", AllAgents: true})
			if serr := m.saveLocked(l); serr != nil {
				b.Fatal(serr)
			}
			if _, serr := m.SetSkillAgents("skill-123", nil, true); serr != nil {
				b.Fatal(serr)
			}
		}
	})
}
