package library

import (
	"os"
	"path/filepath"
	goruntime "runtime"
	"strings"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
)

type targetProbe struct {
	homeDir string
	usePATH bool
}

func (p targetProbe) hasBin(names ...string) bool {
	if !p.usePATH {
		return false
	}
	for _, n := range names {
		if _, ok := runtime.ResolveCLIBinary(n); ok {
			return true
		}
	}
	return false
}

func (p targetProbe) hasRuntimeAdapter(specID string) bool {
	if !p.usePATH {
		return false
	}
	return runtime.IsAdapterInstalled(specID)
}

func (p targetProbe) hasDir(path string) bool {
	if strings.TrimSpace(path) == "" || procutil.IsUNCOrDevicePath(path) {
		return false
	}
	fi, err := os.Stat(path)
	return err == nil && fi.IsDir()
}

func (p targetProbe) hasFile(path string) bool {
	if strings.TrimSpace(path) == "" || procutil.IsUNCOrDevicePath(path) {
		return false
	}
	fi, err := os.Stat(path)
	return err == nil && !fi.IsDir()
}

func (p targetProbe) hasDesktopApp(macAppNames, winRelPaths []string) bool {
	if !p.usePATH {
		return false
	}
	includeSystem := runtime.PathIncludesSystemDirs(os.Getenv("PATH"))
	switch goruntime.GOOS {
	case "darwin":
		for _, app := range macAppNames {
			if p.homeDir != "" && p.hasDir(filepath.Join(p.homeDir, "Applications", app)) {
				return true
			}
			if includeSystem && p.hasDir(filepath.Join("/Applications", app)) {
				return true
			}
		}
	case "windows":
		for _, root := range p.windowsAppRoots(includeSystem) {
			for _, rel := range winRelPaths {
				if p.hasFile(filepath.Join(root, filepath.FromSlash(rel))) {
					return true
				}
			}
		}
	}
	return false
}

func (p targetProbe) windowsAppRoots(includeSystem bool) []string {
	var roots []string
	if local := strings.TrimSpace(os.Getenv("LOCALAPPDATA")); local != "" {
		roots = append(roots, local)
	} else if p.homeDir != "" {
		roots = append(roots, filepath.Join(p.homeDir, "AppData", "Local"))
	}
	if !includeSystem {
		return roots
	}
	if pf := strings.TrimSpace(os.Getenv("ProgramFiles")); pf != "" {
		roots = append(roots, pf)
	} else {
		roots = append(roots, `C:\Program Files`)
	}
	if pf86 := strings.TrimSpace(os.Getenv("ProgramFiles(x86)")); pf86 != "" {
		roots = append(roots, pf86)
	} else {
		roots = append(roots, `C:\Program Files (x86)`)
	}
	return roots
}

func (p targetProbe) installed(liveInstalled, isolatedDirFixture bool) bool {
	if p.usePATH {
		return liveInstalled
	}
	return isolatedDirFixture
}

func (p targetProbe) envDir(envKey, fallback string) string {
	if p.usePATH {
		if env := strings.TrimSpace(os.Getenv(envKey)); env != "" {
			return env
		}
	}
	return fallback
}

// DetectTargets probes supported local agents and their config paths.
// When usePATH is true (normal production mode), built-in and plugin CLI targets use the
// single runtime.IsAdapterInstalled / ResolveBinary source of truth (matching Settings ->
// CLI Tools) and desktop-only apps probe real installed app bundles/executables rather than
// stale config directories. When usePATH is false (isolated unit tests), host binary/app
// probing is disabled and presence is inferred solely from synthetic directories in homeDir.
// If homeDir is empty, procutil.HostHomeDir() is used.
func DetectTargets(homeDir string, usePATH bool) []*Target {
	if homeDir == "" {
		homeDir = procutil.HostHomeDir()
	}
	p := targetProbe{homeDir: homeDir, usePATH: usePATH}
	var out []*Target
	out = append(out, p.detectPrimaryCLITargets()...)
	out = append(out, p.detectAgentCLITargets()...)
	out = append(out, p.detectIDETargets()...)
	out = append(out, p.detectPluginTargets()...)
	return out
}

func (p targetProbe) detectPrimaryCLITargets() []*Target {
	claudeDir := filepath.Join(p.homeDir, ".claude")
	claudeMCP := filepath.Join(p.homeDir, ".claude.json")
	if env := p.envDir("CLAUDE_CONFIG_DIR", ""); env != "" {
		claudeDir = env
		claudeMCP = filepath.Join(env, ".claude.json")
	}

	codexDir := p.envDir("CODEX_HOME", filepath.Join(p.homeDir, ".codex"))
	agyCfgDir := filepath.Join(p.homeDir, ".gemini", "config")
	geminiDir := filepath.Join(p.homeDir, ".gemini")

	return []*Target{
		{
			ID:               "claude",
			Name:             "Claude Code",
			Installed:        p.installed(p.hasRuntimeAdapter("claude"), p.hasDir(claudeDir) || p.hasFile(claudeMCP)),
			InstructionsPath: filepath.Join(claudeDir, "CLAUDE.md"),
			MCPPath:          claudeMCP,
			MCPFormat:        fmtClaude,
			SkillsDir:        filepath.Join(claudeDir, "skills"),
		},
		{
			ID:               "codex",
			Name:             "Codex",
			Installed:        p.installed(p.hasRuntimeAdapter("codex"), p.hasDir(codexDir)),
			InstructionsPath: filepath.Join(codexDir, "AGENTS.md"),
			OverridePath:     filepath.Join(codexDir, "AGENTS.override.md"),
			MCPPath:          filepath.Join(codexDir, "config.toml"),
			MCPFormat:        fmtCodex,
			SkillsDir:        filepath.Join(codexDir, "skills"),
		},
		{
			ID:   "agy",
			Name: "Antigravity CLI",
			Installed: p.installed(
				p.hasRuntimeAdapter("antigravity"),
				p.hasDir(filepath.Join(p.homeDir, ".gemini", "antigravity-cli")),
			),
			InstructionsPath: filepath.Join(agyCfgDir, "GEMINI.md"),
			MCPPath:          filepath.Join(agyCfgDir, "mcp_config.json"),
			MCPFormat:        fmtAntigravity,
			SkillsDir:        filepath.Join(agyCfgDir, "skills"),
			SameAs:           []string{"antigravity"},
		},
		{
			ID:   "antigravity",
			Name: "Antigravity",
			Installed: p.installed(
				p.hasDesktopApp(
					[]string{"Antigravity.app", "Antigravity IDE.app"},
					[]string{"Programs/Antigravity/Antigravity.exe", "Antigravity/Antigravity.exe"},
				) || p.hasBin("antigravity"),
				p.hasDir(filepath.Join(p.homeDir, ".antigravity")) || p.hasDir(filepath.Join(p.homeDir, ".gemini", "antigravity")),
			),
			InstructionsPath: filepath.Join(agyCfgDir, "GEMINI.md"),
			MCPPath:          filepath.Join(agyCfgDir, "mcp_config.json"),
			MCPFormat:        fmtAntigravity,
			SkillsDir:        filepath.Join(agyCfgDir, "skills"),
			SameAs:           []string{"agy"},
		},
		{
			ID:   "gemini",
			Name: "Gemini CLI",
			Installed: p.installed(
				p.hasRuntimeAdapter("gemini"),
				p.hasFile(filepath.Join(geminiDir, "settings.json")) || p.hasFile(filepath.Join(geminiDir, "GEMINI.md")),
			),
			InstructionsPath: filepath.Join(geminiDir, "GEMINI.md"),
			MCPPath:          filepath.Join(geminiDir, "settings.json"),
			MCPFormat:        fmtGemini,
			SkillsDir:        filepath.Join(geminiDir, "skills"),
		},
	}
}

func (p targetProbe) detectAgentCLITargets() []*Target {
	devinDir := filepath.Join(p.homeDir, ".config", "devin")
	dshDir := p.envDir("DSH_HOME", filepath.Join(p.homeDir, ".dsh"))
	patchFiles := dshPatchFiles(dshDir)
	var dshPrimaryMCP string
	var dshAlsoMCP []string
	if len(patchFiles) > 0 {
		dshPrimaryMCP = patchFiles[0]
		dshAlsoMCP = patchFiles[1:]
	}

	piDir := p.envDir("PI_CODING_AGENT_DIR", filepath.Join(p.homeDir, ".pi", "agent"))
	kimiDir := p.resolveKimiDir()
	grokDir := p.envDir("GROK_HOME", filepath.Join(p.homeDir, ".grok"))
	copilotDir := p.envDir("COPILOT_HOME", filepath.Join(p.homeDir, ".copilot"))
	qwenDir := p.envDir("QWEN_HOME", filepath.Join(p.homeDir, ".qwen"))
	traeDir := p.envDir("TRAE_HOME", p.envDir("TRAEX_HOME", filepath.Join(p.homeDir, ".trae")))

	return []*Target{
		{
			ID:               "devin",
			Name:             "Devin",
			Installed:        p.installed(p.hasRuntimeAdapter("devin"), p.hasDir(devinDir)),
			InstructionsPath: firstExisting(devinDir, "AGENTS.md", "AGENT.md"),
			MCPPath:          filepath.Join(devinDir, "mcp_config.json"),
			MCPFormat:        fmtDevin,
			SkillsDir:        filepath.Join(devinDir, "skills"),
		},
		{
			ID:               "dsh",
			Name:             "DeepSeek Harness",
			Installed:        p.installed(p.hasRuntimeAdapter("deepseek"), p.hasDir(dshDir)),
			InstructionsPath: filepath.Join(dshDir, "AGENTS.md"),
			MCPPath:          dshPrimaryMCP,
			MCPAlso:          dshAlsoMCP,
			MCPFormat:        fmtDsh,
			SkillsDir:        filepath.Join(dshDir, "skills"),
		},
		{
			ID:               "pi",
			Name:             "Pi",
			Installed:        p.installed(p.hasRuntimeAdapter("pi"), p.hasDir(piDir)),
			InstructionsPath: firstExisting(piDir, "AGENTS.md", "AGENTS.MD", "CLAUDE.md", "CLAUDE.MD"),
			OverridePath:     filepath.Join(piDir, "AGENTS.override.md"),
			MCPPath:          filepath.Join(piDir, "mcp.json"),
			MCPFormat:        fmtPiNative,
			SkillsDir:        filepath.Join(piDir, "skills"),
		},
		{
			ID:   "kimi",
			Name: "Kimi Code",
			Installed: p.installed(
				p.hasRuntimeAdapter("kimi"),
				p.hasDir(kimiDir) || p.hasDir(filepath.Join(p.homeDir, ".kimi-code")) || p.hasDir(filepath.Join(p.homeDir, ".kimi")),
			),
			InstructionsPath: filepath.Join(kimiDir, "AGENTS.md"),
			MCPPath:          filepath.Join(kimiDir, "mcp.json"),
			MCPFormat:        fmtKimi,
			SkillsDir:        filepath.Join(kimiDir, "skills"),
		},
		{
			ID:               "grok",
			Name:             "Grok Build",
			Installed:        p.installed(p.hasRuntimeAdapter("grok"), p.hasDir(grokDir)),
			InstructionsPath: filepath.Join(grokDir, "AGENTS.md"),
			MCPPath:          filepath.Join(grokDir, "config.toml"),
			MCPFormat:        fmtGrok,
			SkillsDir:        filepath.Join(grokDir, "skills"),
		},
		{
			ID:               "copilot",
			Name:             "GitHub Copilot",
			Installed:        p.installed(p.hasRuntimeAdapter("copilot"), p.hasDir(copilotDir)),
			InstructionsPath: filepath.Join(copilotDir, "copilot-instructions.md"),
			MCPPath:          filepath.Join(copilotDir, "mcp-config.json"),
			MCPFormat:        fmtCopilot,
			SkillsDir:        filepath.Join(copilotDir, "skills"),
		},
		{
			ID:               "qwen",
			Name:             "Qwen Code",
			Installed:        p.installed(p.hasRuntimeAdapter("qwen"), p.hasDir(qwenDir)),
			InstructionsPath: filepath.Join(qwenDir, "QWEN.md"),
			MCPPath:          filepath.Join(qwenDir, "settings.json"),
			MCPFormat:        fmtQwen,
			SkillsDir:        filepath.Join(qwenDir, "skills"),
		},
		{
			ID:               "trae",
			Name:             "TRAE CLI",
			Installed:        p.installed(p.hasRuntimeAdapter("trae"), p.hasDir(traeDir)),
			InstructionsPath: filepath.Join(traeDir, "AGENTS.md"),
			MCPPath:          filepath.Join(traeDir, "traecli.toml"),
			MCPFormat:        fmtCodex,
			SkillsDir:        filepath.Join(traeDir, "skills"),
		},
	}
}

func (p targetProbe) resolveKimiDir() string {
	if env := p.envDir("KIMI_CODE_HOME", ""); env != "" {
		return env
	}
	if p.hasDir(filepath.Join(p.homeDir, ".kimi-code")) {
		return filepath.Join(p.homeDir, ".kimi-code")
	}
	if env := p.envDir("KIMI_SHARE_DIR", ""); env != "" {
		return env
	}
	return filepath.Join(p.homeDir, ".kimi")
}

func (p targetProbe) detectIDETargets() []*Target {
	zcodeDir := filepath.Join(p.homeDir, ".zcode")
	codebuddyDir := p.envDir("CODEBUDDY_CONFIG_DIR", filepath.Join(p.homeDir, ".codebuddy"))
	workbuddyDir := p.envDir("WORKBUDDY_CONFIG_DIR", filepath.Join(p.homeDir, ".workbuddy"))
	cursorDir := p.envDir("CURSOR_CONFIG_DIR", filepath.Join(p.homeDir, ".cursor"))
	opencodeDir := filepath.Join(p.homeDir, ".config", "opencode")
	codeartsDir := p.envDir("KERNEL_CONFIG_DIR", filepath.Join(p.homeDir, ".codeartsdoer"))

	return []*Target{
		{
			ID:   "zcode",
			Name: "ZCode",
			Installed: p.installed(
				p.hasBin("zcode") || p.hasDesktopApp(
					[]string{"ZCode.app"},
					[]string{"Programs/ZCode/ZCode.exe", "ZCode/ZCode.exe"},
				),
				p.hasDir(zcodeDir),
			),
			InstructionsPath: filepath.Join(zcodeDir, "AGENTS.md"),
			MCPPath:          filepath.Join(zcodeDir, "cli", "config.json"),
			MCPFormat:        fmtZCode,
			SkillsDir:        filepath.Join(zcodeDir, "skills"),
		},
		{
			ID:   "codebuddy",
			Name: "CodeBuddy",
			Installed: p.installed(
				p.hasRuntimeAdapter("codebuddy") || p.hasDesktopApp(
					[]string{"CodeBuddy.app", "CodeBuddy IDE.app"},
					[]string{
						"Programs/CodeBuddy/CodeBuddy.exe",
						"Programs/CodeBuddy IDE/CodeBuddy IDE.exe",
						"CodeBuddy/CodeBuddy.exe",
					},
				),
				p.hasDir(codebuddyDir),
			),
			InstructionsPath: firstExisting(codebuddyDir, "CODEBUDDY.md", "CODEBUDDY.mdc"),
			MCPPath:          codebuddyMCPPath(codebuddyDir, p.homeDir),
			MCPFormat:        fmtClaude,
			SkillsDir:        filepath.Join(codebuddyDir, "skills"),
		},
		{
			ID:   "workbuddy",
			Name: "WorkBuddy",
			Installed: p.installed(
				p.hasDesktopApp(
					[]string{"WorkBuddy.app"},
					[]string{"Programs/WorkBuddy/WorkBuddy.exe", "WorkBuddy/WorkBuddy.exe"},
				) || p.hasBin("workbuddy"),
				p.hasDir(workbuddyDir),
			),
			InstructionsPath: filepath.Join(workbuddyDir, "app", "app-config.json"),
			InstructionsJSON: "personalization.customPrompt",
			MCPPath:          filepath.Join(workbuddyDir, "mcp.json"),
			MCPFormat:        fmtClaude,
			SkillsDir:        filepath.Join(workbuddyDir, "skills"),
		},
		{
			ID:   "cursor",
			Name: "Cursor",
			Installed: p.installed(
				p.hasRuntimeAdapter("cursor") || p.hasBin("cursor") || p.hasDesktopApp(
					[]string{"Cursor.app"},
					[]string{"Programs/cursor/Cursor.exe", "cursor/Cursor.exe"},
				),
				p.hasDir(cursorDir),
			),
			InstructionsPath: filepath.Join(cursorDir, "rules", "clowder.mdc"),
			Frontmatter:      cursorFrontmatter,
			MCPPath:          filepath.Join(cursorDir, "mcp.json"),
			MCPFormat:        fmtCursor,
			SkillsDir:        filepath.Join(cursorDir, "skills"),
		},
		{
			ID:               "opencode",
			Name:             "OpenCode",
			Installed:        p.installed(p.hasRuntimeAdapter("opencode"), p.hasDir(opencodeDir)),
			InstructionsPath: filepath.Join(opencodeDir, "AGENTS.md"),
			MCPPath:          filepath.Join(opencodeDir, "opencode.json"),
			MCPFormat:        fmtOpenCode,
			SkillsDir:        filepath.Join(opencodeDir, "skills"),
		},
		{
			ID:               "codearts",
			Name:             "CodeArts",
			Installed:        p.installed(p.hasRuntimeAdapter("codearts"), p.hasDir(codeartsDir)),
			InstructionsPath: filepath.Join(codeartsDir, "AGENTS.md"),
			MCPPath:          filepath.Join(codeartsDir, "codearts_cli.json"),
			MCPFormat:        fmtOpenCode,
			SkillsDir:        filepath.Join(codeartsDir, "skills"),
		},
	}
}

func (p targetProbe) detectPluginTargets() []*Target {
	specs := snapshotPluginTargets()
	out := make([]*Target, 0, len(specs))
	for _, sp := range specs {
		out = append(out, p.detectOnePluginTarget(sp))
	}
	return out
}

func (p targetProbe) detectOnePluginTarget(sp PluginTargetSpec) *Target {
	envOverridden := false
	var dir string
	if sp.ConfigDirEnv != "" && p.usePATH {
		if env := strings.TrimSpace(os.Getenv(sp.ConfigDirEnv)); env != "" {
			dir = env
			envOverridden = true
		}
	}
	if dir == "" {
		rawDir := sp.ConfigDirUnix
		if goruntime.GOOS == "windows" && strings.TrimSpace(sp.ConfigDirWindows) != "" {
			rawDir = sp.ConfigDirWindows
		}
		if strings.TrimSpace(rawDir) != "" {
			dir = expandPluginPathVars(p.homeDir, rawDir, p.usePATH)
		}
	}
	// Keep a rejected config directory distinct from an omitted one (relative to HOME).
	mcpRaw := sp.MCPPath
	if envOverridden && strings.TrimSpace(sp.MCPPathWhenEnv) != "" {
		mcpRaw = sp.MCPPathWhenEnv
	}
	instrPath := resolvePluginTargetPath(p.homeDir, dir, sp.InstructionsPath, p.usePATH)
	overridePath := resolvePluginTargetPath(p.homeDir, dir, sp.OverridePath, p.usePATH)
	mcpPath := resolvePluginTargetPath(p.homeDir, dir, mcpRaw, p.usePATH)
	skillsDir := resolvePluginTargetPath(p.homeDir, dir, sp.SkillsDir, p.usePATH)
	liveInstalled := false
	if p.usePATH {
		if sp.ResolveBinary != nil {
			binPath, ok := sp.ResolveBinary()
			liveInstalled = ok && binPath != ""
		} else if _, ok := runtime.FindSpec(sp.ID); ok {
			liveInstalled = runtime.IsAdapterInstalled(sp.ID)
		} else {
			liveInstalled = p.hasBin(sp.Binaries...)
		}
	}
	installed := p.installed(liveInstalled, (dir != "" && p.hasDir(dir)) || (mcpPath != "" && p.hasFile(mcpPath)))
	fmtKind := mcpFormat(strings.TrimSpace(sp.MCPFormat))
	if fmtKind == "" && mcpPath != "" {
		if sp.SyncMCPHook != nil || sp.ReadMCPHook != nil {
			fmtKind = fmtCustom
		} else {
			fmtKind = fmtClaude
		}
	}
	name := strings.TrimSpace(sp.Name)
	if name == "" {
		name = sp.ID
	}
	var sameAs []string
	for _, s := range sp.SameAs {
		if id := strings.ToLower(strings.TrimSpace(s)); id != "" && id != sp.ID {
			sameAs = append(sameAs, id)
		}
	}
	return &Target{
		ID:               sp.ID,
		Name:             name,
		IconURL:          sp.IconURL,
		Installed:        installed,
		InstructionsPath: instrPath,
		OverridePath:     overridePath,
		InstructionsJSON: strings.TrimSpace(sp.InstructionsJSON),
		Frontmatter:      sp.Frontmatter,
		MCPPath:          mcpPath,
		MCPFormat:        fmtKind,
		MCPKeyPath:       append([]string(nil), sp.MCPKeyPath...),
		ReadMCPHook:      sp.ReadMCPHook,
		SyncMCPHook:      sp.SyncMCPHook,
		SkillsDir:        skillsDir,
		SameAs:           sameAs,
	}
}
