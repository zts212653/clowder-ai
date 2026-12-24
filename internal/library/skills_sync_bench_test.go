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
