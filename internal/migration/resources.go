package migration

import (
	"encoding/json"
	"os"
	"path/filepath"
	"slices"
	"strings"
)

// SkillItem describes a classified legacy skill.
type SkillItem struct {
	Name   string `json:"name"`
	Bucket string `json:"bucket"` // user | optional | review | legacy | blocked
	Reason string `json:"reason,omitempty"`
	Dir    string `json:"dir,omitempty"`
}

// MCPItem describes a classified legacy MCP entry (never includes command args, env, headers, or URL credentials).
type MCPItem struct {
	ID     string `json:"id"`
	Bucket string `json:"bucket"` // recommended | overlap | review | skipped
	Reason string `json:"reason,omitempty"`
	Source string `json:"source,omitempty"`
}

// Official legacy skill classification (57 total: optional 20 + legacy 15 + blocked 22).
var (
	officialSkillsOptional = toSet([]string{
		"tdd", "debugging", "writing-plans", "deep-research", "source-audit",
		"open-source-teardown", "eval-design", "vision-rescue", "collaborative-thinking", "knowledge-engineering",
		"learning-companion", "co-creation-storytelling", "plain-language", "tech-writing", "ppt-forge",
		"image-generation", "video-forge", "anime-forge", "browser-automation", "pencil-design",
	})
	officialSkillsLegacy = toSet([]string{
		"code-as-harness", "co-creation-docs", "concept-demo-design", "console-dev", "convention-graph-discovery",
		"feat-lifecycle", "fresh-context-review", "incident-response", "merge-gate", "opensource-ops",
		"quality-gate", "receive-review", "request-review", "worktree", "writing-skills",
	})
	officialSkillsBlocked = toSet([]string{
		"bootcamp-guide", "browser-preview", "capability-evolution", "context-self-management", "cross-cat-handoff",
		"cross-thread-sync", "custody-recognition", "guide-authoring", "guide-interaction", "hyperfocus-brake",
		"legacy-data-migration", "memory-search-best-practices", "organize-threads", "owner-friendly-plugin-development", "paw-feel-daily",
		"proactive-memory-judgment", "receive-handoff-grounding", "rich-messaging", "schedule-tasks", "sprite-forge",
		"thread-orchestration", "workspace-navigator",
	})

	airBuiltinMCPs = toSet([]string{
		"clowder-memory", "clowder-artifacts", "clowder-browser", "clowder-web-search",
	})
	overlapMCPs = toSet([]string{
		"magpie-memory", "magpie-artifacts",
	})
)

func toSet(items []string) map[string]bool {
	m := make(map[string]bool, len(items))
	for _, s := range items {
		m[s] = true
	}
	return m
}

func isOfficialSkillDir(active, dir string) bool {
	if active == "" || dir == "" {
		return false
	}
	official1 := filepath.Clean(filepath.Join(active, "cat-cafe-skills"))
	official2 := filepath.Clean(filepath.Join(active, "project", "cat-cafe-skills"))
	clean := filepath.Clean(dir)
	return strings.EqualFold(clean, official1) || strings.EqualFold(clean, official2)
}

func classifySkills(active string, skillsDirs []string) (items []SkillItem, rec, opt, skip int) {
	byName := map[string]SkillItem{}
	for _, dir := range skillsDirs {
		entries, err := os.ReadDir(dir)
		if err != nil {
			continue
		}
		official := isOfficialSkillDir(active, dir)
		for _, e := range entries {
			name := strings.TrimSpace(e.Name())
			if name == "" || !exists(filepath.Join(dir, name, "SKILL.md"), false) {
				continue
			}
			item := classifySingleSkill(name, filepath.Join(dir, name), official)
			if existing, ok := byName[name]; ok {
				// Keep the stronger classification (user > optional/review > legacy > blocked).
				if skillRank(item.Bucket) >= skillRank(existing.Bucket) {
					continue
				}
			}
			byName[name] = item
		}
	}
	if len(byName) == 0 {
		return nil, 0, 0, 0
	}
	items = make([]SkillItem, 0, len(byName))
	for _, item := range byName {
		items = append(items, item)
		switch item.Bucket {
		case "user":
			rec++
		case "optional", "review":
			opt++
		default:
			skip++
		}
	}
	slices.SortFunc(items, func(a, b SkillItem) int {
		if skillRank(a.Bucket) != skillRank(b.Bucket) {
			return skillRank(a.Bucket) - skillRank(b.Bucket)
		}
		return strings.Compare(a.Name, b.Name)
	})
	return items, rec, opt, skip
}

func skillRank(bucket string) int {
	switch bucket {
	case "user":
		return 0
	case "optional":
		return 1
	case "review":
		return 2
	case "legacy":
		return 3
	default:
		return 4
	}
}

func classifySingleSkill(name, skillPath string, official bool) SkillItem {
	if officialSkillsBlocked[name] {
		return SkillItem{Name: name, Bucket: "blocked", Reason: "依赖旧版协同、宿主 UI 或专属脚本", Dir: skillPath}
	}
	if officialSkillsLegacy[name] {
		return SkillItem{Name: name, Bucket: "legacy", Reason: "旧版仓库工程 SOP，建议按需参考", Dir: skillPath}
	}
	if officialSkillsOptional[name] {
		reason := "通用技能；迁移后需核对旧相对引用（../.cat-cafe-shared-refs/）与工具名"
		if name == "browser-automation" {
			reason = "与 Air 内置浏览器工具重叠，迁移后需核对旧相对引用与工具名"
		}
		return SkillItem{Name: name, Bucket: "optional", Reason: reason, Dir: skillPath}
	}
	if official {
		return SkillItem{Name: name, Bucket: "review", Reason: "旧版官方目录新增未知技能，请确认后再导入", Dir: skillPath}
	}
	return SkillItem{Name: name, Bucket: "user", Reason: "用户自装技能", Dir: skillPath}
}

func parseClassifiedMCPs(capFile, mcpResolvedFile string) (recommendedNames []string, items []MCPItem, rec, opt, skip int) {
	byID := map[string]MCPItem{}
	capKnown := map[string]bool{}
	if capFile != "" {
		var doc struct {
			Capabilities []struct {
				ID            string `json:"id"`
				Type          string `json:"type"`
				Source        string `json:"source"`
				Enabled       *bool  `json:"enabled"`
				GlobalEnabled *bool  `json:"globalEnabled"`
				MCPServer     struct {
					Command string   `json:"command"`
					Args    []string `json:"args"`
				} `json:"mcpServer"`
			} `json:"capabilities"`
		}
		if read(capFile, &doc) == nil {
			for _, c := range doc.Capabilities {
				if strings.ToLower(strings.TrimSpace(c.Type)) != "mcp" {
					continue
				}
				id := strings.TrimSpace(c.ID)
				if id == "" {
					continue
				}
				capKnown[id] = true
				src := strings.ToLower(strings.TrimSpace(c.Source))
				enabled := true
				if c.GlobalEnabled != nil {
					enabled = *c.GlobalEnabled
				} else if c.Enabled != nil {
					enabled = *c.Enabled
				}
				switch {
				case src == "cat-cafe" || strings.HasPrefix(strings.ToLower(id), "cat-cafe"):
					byID[id] = MCPItem{ID: id, Bucket: "skipped", Reason: "旧版内置 MCP", Source: src}
				case src == "plugin":
					byID[id] = MCPItem{ID: id, Bucket: "skipped", Reason: "旧版插件托管 MCP", Source: src}
				case !enabled:
					byID[id] = MCPItem{ID: id, Bucket: "skipped", Reason: "在旧版中已禁用", Source: src}
				case isLegacyScriptMCP(c.MCPServer.Command, c.MCPServer.Args):
					byID[id] = MCPItem{ID: id, Bucket: "skipped", Reason: "依赖旧版启动脚本或 plugin-host", Source: src}
				case airBuiltinMCPs[strings.ToLower(id)]:
					byID[id] = MCPItem{ID: id, Bucket: "skipped", Reason: "与 Air 内置工具同名", Source: src}
				case overlapMCPs[strings.ToLower(id)]:
					byID[id] = MCPItem{ID: id, Bucket: "overlap", Reason: "与 Air 内置记忆/作品能力重叠，按需可选", Source: src}
				default:
					byID[id] = MCPItem{ID: id, Bucket: "recommended", Source: src}
				}
			}
		}
	}
	// mcp-resolved.json only supplements status/metadata; it MUST NOT resurrect disabled/plugin/cat-cafe items.
	if mcpResolvedFile != "" {
		var raw map[string]json.RawMessage
		if read(mcpResolvedFile, &raw) == nil {
			for k, val := range raw {
				id := strings.TrimSpace(k)
				if id == "" || strings.HasPrefix(strings.ToLower(id), "cat-cafe") {
					continue
				}
				var entry struct {
					Status   string   `json:"status"`
					Resolver string   `json:"resolver"`
					Command  string   `json:"command"`
					Args     []string `json:"args"`
					URL      string   `json:"url"`
				}
				if json.Unmarshal(val, &entry) != nil {
					continue
				}
				status := strings.ToLower(strings.TrimSpace(entry.Status))
				if capKnown[id] {
					if existing, ok := byID[id]; ok && existing.Bucket == "recommended" &&
						(status == "unresolved" || status == "error" || status == "missing") {
						existing.Bucket = "review"
						existing.Reason = "旧版 MCP 状态未解析，请确认配置后再导入"
						byID[id] = existing
					}
					continue
				}
				if strings.TrimSpace(entry.Resolver) == "" && strings.TrimSpace(entry.Command) == "" && strings.TrimSpace(entry.URL) == "" {
					continue
				}
				if airBuiltinMCPs[strings.ToLower(id)] {
					byID[id] = MCPItem{ID: id, Bucket: "skipped", Reason: "与 Air 内置工具同名", Source: "resolved"}
				} else if overlapMCPs[strings.ToLower(id)] {
					byID[id] = MCPItem{ID: id, Bucket: "overlap", Reason: "与 Air 内置记忆/作品能力重叠，按需可选", Source: "resolved"}
				} else if isLegacyScriptMCP(entry.Command, entry.Args) {
					byID[id] = MCPItem{ID: id, Bucket: "skipped", Reason: "依赖旧版启动脚本或 plugin-host", Source: "resolved"}
				} else {
					reason := "仅出现在 mcp-resolved.json，请确认后导入"
					if status == "unresolved" || status == "error" || status == "missing" {
						reason = "旧版 MCP 状态未解析，请确认配置后再导入"
					}
					byID[id] = MCPItem{ID: id, Bucket: "review", Reason: reason, Source: "resolved"}
				}
			}
		}
	}
	if len(byID) == 0 {
		return nil, nil, 0, 0, 0
	}
	items = make([]MCPItem, 0, len(byID))
	for _, item := range byID {
		items = append(items, item)
		switch item.Bucket {
		case "recommended":
			rec++
			recommendedNames = append(recommendedNames, item.ID)
		case "overlap", "review":
			opt++
		default:
			skip++
		}
	}
	slices.Sort(recommendedNames)
	slices.SortFunc(items, func(a, b MCPItem) int {
		if mcpRank(a.Bucket) != mcpRank(b.Bucket) {
			return mcpRank(a.Bucket) - mcpRank(b.Bucket)
		}
		return strings.Compare(a.ID, b.ID)
	})
	return recommendedNames, items, rec, opt, skip
}

func mcpRank(bucket string) int {
	switch bucket {
	case "recommended":
		return 0
	case "overlap":
		return 1
	case "review":
		return 2
	default:
		return 3
	}
}

func isLegacyScriptMCP(cmd string, args []string) bool {
	joined := strings.ToLower(cmd + " " + strings.Join(args, " "))
	return strings.Contains(joined, "plugin-host") || strings.Contains(joined, ".cat-cafe/") || strings.Contains(joined, `.cat-cafe\`)
}
