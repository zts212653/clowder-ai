package storage

import (
	"os"
	"path/filepath"
	"sync"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
)

type PluginCLISpec struct {
	ID, Label string
	Dirs      []string
}

var plugins struct {
	sync.RWMutex
	dirs []PluginCLISpec
}

func RegisterPluginCLISpecs(dirs []PluginCLISpec) {
	plugins.Lock()
	defer plugins.Unlock()
	plugins.dirs = dirs
}

func builtinDirs() map[string][]string {
	dirs := map[string][]string{
		"claude":      {runtime.ClaudeConfigDir()},
		"codex":       {runtime.CodexHomeDir()},
		"gemini":      {runtime.GeminiConfigDir()},
		"pi":          {runtime.PiAgentDir()},
		"deepseek":    {runtime.DSHHomeDir()},
		"grok":        {runtime.GrokHomeDir()},
		"devin":       {filepath.Dir(runtime.DevinCredPath())},
		"kimi":        {runtime.KimiHomeDir()},
		"opencode":    {filepath.Dir(runtime.OpenCodeAuthPath())},
		"antigravity": {filepath.Dir(runtime.AgyTokenPath())},
		"copilot":     {runtime.CopilotHomeDir()},
		"cursor":      {runtime.CursorConfigDir()},
		"qwen":        {runtime.QwenHomeDir()},
		"codebuddy":   {runtime.CodeBuddyConfigDir()},
		"trae":        {runtime.TraeHomeDir()},
		"codearts":    {runtime.CodeArtsConfigDir()},
	}
	home := procutil.HostHomeDir()
	dirs["kimi"] = append(dirs["kimi"], filepath.Join(home, ".kimi-code"), filepath.Join(home, ".kimi"))
	dirs["devin"] = append(dirs["devin"], filepath.Join(home, ".config", "devin"))
	if local := os.Getenv("LOCALAPPDATA"); local != "" {
		dirs["devin"] = append(dirs["devin"], filepath.Join(local, "devin"))
	}
	dirs["opencode"] = append(dirs["opencode"], filepath.Join(home, ".config", "opencode"))
	cache := os.Getenv("XDG_CACHE_HOME")
	if !filepath.IsAbs(cache) {
		cache = filepath.Join(home, ".cache")
	}
	dirs["opencode"] = append(dirs["opencode"], filepath.Join(cache, "opencode"))
	matches, _ := filepath.Glob(filepath.Join(runtime.GeminiConfigDir(), "antigravity*"))
	for _, p := range matches {
		if fi, err := os.Stat(p); err == nil && fi.IsDir() {
			dirs["antigravity"] = append(dirs["antigravity"], p)
		}
	}
	for id, paths := range dirs {
		seen := map[string]bool{}
		dirs[id] = nil
		for _, p := range paths {
			key := procutil.PathKey(p)
			if !seen[key] {
				dirs[id] = append(dirs[id], p)
				seen[key] = true
			}
		}
	}
	return dirs
}

func cliEntries() (out []Entry) {
	dirs := builtinDirs()
	for _, spec := range runtime.BuiltinSpecs() {
		for _, p := range dirs[spec.ID] {
			out = append(out, Entry{Group: "cli", Category: spec.ID, Name: spec.Label, Path: p})
		}
	}
	plugins.RLock()
	defer plugins.RUnlock()
	for _, spec := range plugins.dirs {
		for _, p := range spec.Dirs {
			out = append(out, Entry{Group: "cli", Category: spec.ID, Name: spec.Label, Path: p})
		}
	}
	return
}
