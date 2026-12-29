package library

import (
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"sync/atomic"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
)

type mcpFormat string

const (
	fmtClaude      mcpFormat = "claude"      // mcpServers.{name} with type/command/args/env or type/url/headers
	fmtCodex       mcpFormat = "codex"       // TOML [mcp_servers.{name}]
	fmtGemini      mcpFormat = "gemini"      // mcpServers.{name} with httpUrl for http
	fmtAntigravity mcpFormat = "antigravity" // mcpServers.{name} with serverUrl for remote
	fmtDevin       mcpFormat = "devin"       // mcpServers.{name} with transport: stdio|http|sse
	fmtKimi        mcpFormat = "kimi"        // mcpServers.{name} with transport/url/headers/command/args/env + toolTimeoutMs
	fmtDsh         mcpFormat = "dsh"         // YAML patch list cordis.patch.yml @deepseek-ai/dsh-mcp-client
	fmtPiNative    mcpFormat = "pi"          // mcpServers.{name} command/args/env or url/headers
	fmtGrok        mcpFormat = "grok"        // TOML [mcp_servers.{name}]
	fmtZCode       mcpFormat = "zcode"       // mcp.servers.{name} with type/command/args/env
	fmtCursor      mcpFormat = "cursor"      // mcpServers.{name} command/args/env or url/headers
	fmtOpenCode    mcpFormat = "opencode"    // mcp.{name} with type: local|remote
	fmtCopilot     mcpFormat = "copilot"     // mcpServers.{name} with type: local|http|sse + tools: ["*"]
	fmtQwen        mcpFormat = "qwen"        // mcpServers.{name} with httpUrl for http and type: sse + url for sse
	fmtCustom      mcpFormat = "custom"      // plugin-provided read_mcp / sync_mcp hook
)

// Target describes one local AI agent / CLI and where it reads instructions, MCP, and skills.
type Target struct {
	ID               string
	Name             string
	IconURL          string
	Installed        bool
	InstructionsPath string
	OverridePath     string
	InstructionsJSON string // non-empty JSON dot path (e.g. WorkBuddy personalization.customPrompt)
	Frontmatter      string // prepended when creating file (e.g. Cursor .mdc)
	MCPPath          string
	MCPAlso          []string
	MCPFormat        mcpFormat
	MCPKeyPath       []string
	ReadMCPHook      func(path string) (servers []MCPServer, handled bool, err error)
	SyncMCPHook      func(path string, desired map[string]MCPServer, owned []string, allowOverwriteUnmanaged bool) (written []string, changed bool, conflicts []string, err error)
	SkillsDir        string
	SameAs           []string // twin targets sharing the exact same files (e.g. agy <-> antigravity)
}

// PluginTargetSpec declares a library sync target contributed by an external CLI plugin.
type PluginTargetSpec struct {
	ID               string
	Name             string
	IconURL          string
	Binaries         []string
	ResolveBinary    func() (string, bool)
	ConfigDirEnv     string
	ConfigDirUnix    string // e.g. "~/.chrys"
	ConfigDirWindows string // e.g. "%APPDATA%/chrys"
	InstructionsPath string // relative to configDir unless starting with "~/" or absolute
	OverridePath     string // optional override instructions file (e.g. "AGENTS.override.md")
	InstructionsJSON string // optional JSON dot path inside InstructionsPath
	Frontmatter      string // optional frontmatter prepended when creating InstructionsPath
	SameAs           []string
	MCPPath          string   // relative to configDir unless starting with "~/" or absolute
	MCPPathWhenEnv   string   // optional override when ConfigDirEnv is set (e.g. ".cac.json" inside env dir)
	MCPFormat        string   // "claude" | "codex" | ... | "custom"
	MCPKeyPath       []string // optional JSON object key path override (e.g. ["context_servers"])
	NativeLazyMCP    bool     // whether the CLI natively lazy-loads MCP tools (passthrough default)
	ReadMCPHook      func(path string) (servers []MCPServer, handled bool, err error)
	SyncMCPHook      func(path string, desired map[string]MCPServer, owned []string, allowOverwriteUnmanaged bool) (written []string, changed bool, conflicts []string, err error)
	SkillsDir        string // relative to configDir unless starting with "~/" or absolute

	ProjectSkillsDir  string
	ProjectMCPPath    string
	ProjectMCPFormat  string
	ProjectMCPKeyPath []string
	ProjectInstrNames []string
}

var (
	pluginTargetsMu  sync.RWMutex
	pluginTargets    []PluginTargetSpec
	pluginTargetsGen atomic.Uint64
)

// RegisterPluginTargets replaces the active set of plugin-provided library targets.
// Built-in targets cannot be shadowed by plugins.
func RegisterPluginTargets(specs []PluginTargetSpec) {
	builtins := map[string]bool{}
	for _, id := range TargetOrder {
		builtins[id] = true
	}
	seen := map[string]bool{}
	cleaned := make([]PluginTargetSpec, 0, len(specs))
	for _, sp := range specs {
		id := strings.ToLower(strings.TrimSpace(sp.ID))
		if id == "" || builtins[id] || seen[id] {
			continue
		}
		seen[id] = true
		sp.ID = id
		cleaned = append(cleaned, sp)
	}
	pluginTargetsMu.Lock()
	pluginTargets = cleaned
	pluginTargetsMu.Unlock()
	pluginTargetsGen.Add(1)
}

func snapshotPluginTargets() []PluginTargetSpec {
	pluginTargetsMu.RLock()
	defer pluginTargetsMu.RUnlock()
	if len(pluginTargets) == 0 {
		return nil
	}
	out := make([]PluginTargetSpec, len(pluginTargets))
	copy(out, pluginTargets)
	return out
}

func lookupProjectSkillsDir(agentID string) string {
	if rel, ok := projectSkillsDirs[agentID]; ok {
		return rel
	}
	for _, sp := range snapshotPluginTargets() {
		if sp.ID == agentID && strings.TrimSpace(sp.ProjectSkillsDir) != "" {
			return strings.TrimSpace(sp.ProjectSkillsDir)
		}
	}
	return ""
}

func lookupProjectMCPFile(agentID string) (projectMCPSpec, bool) {
	if spec, ok := projectMCPFiles[agentID]; ok {
		return spec, true
	}
	for _, sp := range snapshotPluginTargets() {
		if sp.ID == agentID && strings.TrimSpace(sp.ProjectMCPPath) != "" {
			fmtName := mcpFormat(strings.TrimSpace(sp.ProjectMCPFormat))
			if fmtName == "" {
				fmtName = mcpFormat(strings.TrimSpace(sp.MCPFormat))
			}
			if fmtName == "" {
				fmtName = fmtClaude
			}
			keyPath := sp.ProjectMCPKeyPath
			if len(keyPath) == 0 {
				keyPath = sp.MCPKeyPath
			}
			return projectMCPSpec{
				Rel:     strings.TrimSpace(sp.ProjectMCPPath),
				Format:  fmtName,
				KeyPath: append([]string(nil), keyPath...),
			}, true
		}
	}
	return projectMCPSpec{}, false
}

func lookupProjectInstrNames(agentID string) []string {
	if names := projectInstrNames[agentID]; len(names) > 0 {
		return names
	}
	for _, sp := range snapshotPluginTargets() {
		if sp.ID == agentID && len(sp.ProjectInstrNames) > 0 {
			return sp.ProjectInstrNames
		}
	}
	return nil
}

func resolvePluginTargetPath(homeDir, configDir, raw string, usePATH bool) string {
	raw = strings.TrimSpace(raw)
	if raw == "" || procutil.IsUNCOrDevicePath(raw) {
		return ""
	}
	expanded := expandPluginPathVars(homeDir, raw, usePATH)
	if expanded == "" || procutil.IsUNCOrDevicePath(expanded) {
		return ""
	}
	var out string
	if filepath.IsAbs(expanded) {
		out = filepath.Clean(expanded)
	} else if configDir == "" {
		if strings.TrimSpace(homeDir) == "" || procutil.IsUNCOrDevicePath(homeDir) {
			return ""
		}
		out = filepath.Clean(filepath.Join(homeDir, filepath.FromSlash(expanded)))
	} else {
		if procutil.IsUNCOrDevicePath(configDir) {
			return ""
		}
		out = filepath.Clean(filepath.Join(configDir, filepath.FromSlash(expanded)))
	}
	if procutil.IsUNCOrDevicePath(out) {
		return ""
	}
	return out
}

func expandPluginPathVars(homeDir, raw string, usePATH bool) string {
	s := strings.TrimSpace(raw)
	if s == "~" {
		return homeDir
	}
	if strings.HasPrefix(s, "~/") || strings.HasPrefix(s, `~\`) {
		return filepath.Join(homeDir, filepath.FromSlash(s[2:]))
	}
	// Expand Windows-style %VAR% placeholders.
	if strings.Contains(s, "%") {
		repl := func(token, fallback string) {
			if !strings.Contains(s, token) {
				return
			}
			val := ""
			if usePATH {
				val = strings.TrimSpace(os.Getenv(strings.Trim(token, "%")))
			}
			if val == "" {
				val = fallback
			}
			s = strings.ReplaceAll(s, token, val)
		}
		repl("%APPDATA%", filepath.Join(homeDir, "AppData", "Roaming"))
		repl("%LOCALAPPDATA%", filepath.Join(homeDir, "AppData", "Local"))
		repl("%USERPROFILE%", homeDir)
		repl("%HOME%", homeDir)
	}
	return filepath.FromSlash(s)
}

type projectMCPSpec struct {
	Rel     string
	Format  mcpFormat
	KeyPath []string
}

var projectSkillsDirs = map[string]string{
	"claude":      ".claude/skills",
	"codex":       ".agents/skills",
	"gemini":      ".agents/skills",
	"agy":         ".agents/skills",
	"antigravity": ".agents/skills",
	"dsh":         ".agents/skills",
	"pi":          ".agents/skills",
	"kimi":        ".agents/skills",
	"grok":        ".agents/skills",
	"devin":       ".agents/skills",
	"cursor":      ".agents/skills",
	"opencode":    ".agents/skills",
	"codebuddy":   ".codebuddy/skills",
	"copilot":     ".github/skills",
	"qwen":        ".agents/skills",
	"trae":        ".trae/skills",
	"codearts":    ".codeartsdoer/skills",
}

var projectMCPFiles = map[string]projectMCPSpec{
	"claude":      {Rel: ".mcp.json", Format: fmtClaude},
	"codex":       {Rel: ".codex/config.toml", Format: fmtCodex},
	"gemini":      {Rel: ".gemini/settings.json", Format: fmtGemini},
	"agy":         {Rel: ".agents/mcp_config.json", Format: fmtAntigravity},
	"antigravity": {Rel: ".agents/mcp_config.json", Format: fmtAntigravity},
	"pi":          {Rel: ".pi/mcp.json", Format: fmtPiNative},
	"kimi":        {Rel: ".kimi/mcp.json", Format: fmtKimi},
	"zcode":       {Rel: ".zcode/config.json", Format: fmtZCode},
	"codebuddy":   {Rel: ".mcp.json", Format: fmtClaude},
	"cursor":      {Rel: ".cursor/mcp.json", Format: fmtCursor},
	"opencode":    {Rel: "opencode.json", Format: fmtOpenCode},
	"copilot":     {Rel: ".copilot/mcp-config.json", Format: fmtCopilot},
	"qwen":        {Rel: ".qwen/settings.json", Format: fmtQwen},
	"trae":        {Rel: ".trae/traecli.toml", Format: fmtCodex},
	"codearts":    {Rel: "codearts_cli.json", Format: fmtOpenCode},
}

var projectInstrNames = map[string][]string{
	"claude":    {"CLAUDE.md", ".claude/CLAUDE.md"},
	"codex":     {"AGENTS.md", "AGENTS.override.md"},
	"pi":        {"AGENTS.md", "AGENTS.override.md", "CLAUDE.md"},
	"kimi":      {"AGENTS.md"},
	"opencode":  {"AGENTS.md", "CLAUDE.md"},
	"gemini":    {"GEMINI.md"},
	"devin":     {"AGENTS.md"},
	"dsh":       {"AGENTS.md"},
	"codebuddy": {"CODEBUDDY.md"},
	"cursor":    {"AGENTS.md"},
	"grok":      {"AGENTS.md"},
	"copilot":   {".github/copilot-instructions.md", "AGENTS.md"},
	"qwen":      {"QWEN.md", "AGENTS.md"},
	"trae":      {"AGENTS.md"},
	"codearts":  {"AGENTS.md", "CLAUDE.md"},
}

var projectInstrLookupOrder = map[string][]string{
	"codex": {"AGENTS.override.md", "AGENTS.md"},
	"pi":    {"AGENTS.override.md", "AGENTS.md", "CLAUDE.md"},
}

const cursorFrontmatter = "---\ndescription: Clowder Library instructions\nalwaysApply: true\n---\n\n"

// TargetOrder defines canonical display ordering for targets.
var TargetOrder = []string{
	"claude", "codex", "agy", "antigravity", "gemini", "devin", "dsh",
	"pi", "kimi", "grok", "copilot", "qwen", "trae", "zcode", "codebuddy", "workbuddy", "cursor", "opencode", "codearts",
}

// TargetIDForRuntimeSpec maps a runtime.BuiltinSpecs() ID to its canonical library Target ID.
// Every built-in CLI in runtime.BuiltinSpecs() MUST map to a detected Target (enforced by
// TestAllBuiltinHarnessesLibraryParity).
func TargetIDForRuntimeSpec(specID string) string {
	switch strings.ToLower(strings.TrimSpace(specID)) {
	case "deepseek":
		return "dsh"
	default:
		return strings.ToLower(strings.TrimSpace(specID))
	}
}

func firstExisting(dir string, names ...string) string {
	if !procutil.IsUNCOrDevicePath(dir) {
		for _, n := range names {
			p := filepath.Join(dir, n)
			if _, err := os.Stat(p); err == nil {
				return p
			}
		}
	}
	return filepath.Join(dir, names[0])
}

func codebuddyMCPPath(dir, homeDir string) string {
	candidates := []string{
		filepath.Join(dir, ".mcp.json"),
		filepath.Join(dir, "mcp.json"),
		filepath.Join(homeDir, ".codebuddy.json"),
	}
	for _, c := range candidates {
		if procutil.IsUNCOrDevicePath(c) {
			continue
		}
		if _, err := os.Stat(c); err == nil {
			return c
		}
	}
	return candidates[0]
}

func dshPatchFiles(dshDir string) []string {
	if procutil.IsUNCOrDevicePath(dshDir) {
		return []string{filepath.Join(dshDir, "profiles", "desktop", "cordis.patch.yml")}
	}
	profilesDir := filepath.Join(dshDir, "profiles")
	entries, err := os.ReadDir(profilesDir)
	if err != nil {
		// fallback default profile path if dsh exists without profiles yet
		return []string{filepath.Join(dshDir, "profiles", "desktop", "cordis.patch.yml")}
	}
	var files []string
	for _, e := range entries {
		if !e.IsDir() {
			continue
		}
		p := filepath.Join(profilesDir, e.Name(), "cordis.patch.yml")
		if _, err := os.Stat(p); err == nil {
			files = append(files, p)
		}
	}
	sort.Strings(files)
	if len(files) == 0 {
		return []string{filepath.Join(dshDir, "profiles", "desktop", "cordis.patch.yml")}
	}
	return files
}

// TargetInfo builds the public TargetInfo for one Target.
func (t *Target) ToInfo() TargetInfo {
	return t.toInfo(readTargetInstrText)
}

func (t *Target) toInfo(readInstr func(*Target) (string, error)) TargetInfo {
	info := TargetInfo{
		ID:               t.ID,
		Name:             t.Name,
		IconURL:          t.IconURL,
		Installed:        t.Installed,
		InstructionsPath: t.InstructionsPath,
		OverridePath:     t.OverridePath,
		MCPPath:          t.MCPPath,
		MCPFormat:        string(t.MCPFormat),
		SkillsDir:        t.SkillsDir,
		SameAs:           t.SameAs,
		ProjectSkills:    lookupProjectSkillsDir(t.ID),
		CanInstructions:  t.InstructionsPath != "",
		CanMCP:           t.MCPPath != "",
		CanSkills:        t.SkillsDir != "",
	}
	if spec, ok := lookupProjectMCPFile(t.ID); ok {
		info.ProjectMCP = spec.Rel
	}
	if names := lookupProjectInstrNames(t.ID); len(names) > 0 {
		info.ProjectInstr = names[0]
	}
	if t.OverridePath != "" && !procutil.IsUNCOrDevicePath(t.OverridePath) {
		if fi, err := os.Stat(t.OverridePath); err == nil && !fi.IsDir() {
			info.OverrideExists = true
		}
	}
	if t.Installed && t.InstructionsPath != "" && !procutil.IsUNCOrDevicePath(t.InstructionsPath) {
		if raw, err := readInstr(t); err == nil && raw != "" {
			own, managed := splitManagedBlock(raw)
			info.ManagedInstr = managed != ""
			info.OwnInstrLines = countNonEmptyLines(own)
		}
	}
	return info
}

func targetMap(targets []*Target) map[string]*Target {
	m := make(map[string]*Target, len(targets))
	for _, t := range targets {
		m[t.ID] = t
	}
	return m
}
