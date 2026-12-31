package cliupdate

import (
	"context"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"

	"github.com/meow-club/clowder-ai-air/internal/runtime"
)

// Spec defines how a built-in CLI harness is published, detected for install method,
// checked for latest version, and upgraded in place.
// Every ID in runtime.BuiltinSpecs() MUST have a matching Spec in BuiltinSpecs()
// (enforced by TestAllBuiltinHarnessesCLIUpdateParity).
type Spec struct {
	ID          string
	Label       string
	Binary      string
	Color       string
	IconURL     string
	InstallHint string

	// Package ecosystems where this CLI is published (primary first).
	NPM      []string
	Brew     []string
	BrewCask bool
	WinGet   []string
	PyPI     string // uv tool / pipx package name (e.g. "kimi-cli")
	Scripts  bool   // npm package requires postinstall scripts to install native binary
	Target   bool   // vendor self-updater accepts explicit target version argument

	// Fresh-install metadata (used when the CLI is not yet installed).
	InstallURL       string
	InstallURLLabel  string
	InstallNote      string
	InstallScript    *InstallScript
	NativeInstall    func(ctx context.Context, client *http.Client, report func(step string, pct int)) error
	NativeSupportsOS func(goos, goarch string) bool
	NativeSource     string

	// SkipVersionProbe avoids invoking `<bin> --version` when doing so can hang or boot an agent.
	SkipVersionProbe bool

	// ResolveBinary overrides default runtime.ResolveCLIBinary lookup when needed.
	ResolveBinary func() (string, bool)

	// SelfCmd returns the vendor self-updater command when the resolved binary came from
	// the vendor's own installer; nil when not a self-updatable installation.
	SelfCmd       func(bin, realSlash string) []string
	SelfUpgradeFn func(ctx context.Context, bin, realSlash string, client *http.Client, report func(step string, pct int)) error
	configureSelf func(*InstallPlan, string, string)

	// LinePackage picks the npm package corresponding to an installed version line
	// (e.g. OpenCode 1.x -> opencode-ai, 2.x -> @opencode/cli).
	LinePackage func(version string) string

	// LatestFunc overrides registry lookup for self-updaters not published on npm/PyPI.
	LatestFunc func(ctx context.Context, client *http.Client) (string, error)
}

// BuiltinSpecs returns update specs for every built-in CLI harness in canonical
// runtime.BuiltinSpecs() order.
func BuiltinSpecs() []Spec {
	base := runtime.BuiltinSpecs()
	byID := builtinSpecDefs()
	out := make([]Spec, 0, len(base))
	for _, b := range base {
		sp, ok := byID[b.ID]
		if !ok {
			continue
		}
		sp.ID = b.ID
		sp.Label = b.Label
		sp.Binary = b.Binary
		sp.Color = b.Color
		sp.SkipVersionProbe = b.SkipVersionProbe
		sp.ResolveBinary = b.ResolveBinary
		out = append(out, sp)
	}
	return out
}

var (
	pluginSpecsMu sync.RWMutex
	pluginSpecs   []Spec
)

// RegisterPluginSpecs replaces externally registered plugin CLI update specs.
// Built-in CLI IDs cannot be shadowed.
func RegisterPluginSpecs(specs []Spec) {
	builtins := map[string]bool{}
	for _, b := range runtime.BuiltinSpecs() {
		builtins[strings.ToLower(strings.TrimSpace(b.ID))] = true
	}
	seen := map[string]bool{}
	cleaned := make([]Spec, 0, len(specs))
	for _, sp := range specs {
		id := strings.ToLower(strings.TrimSpace(sp.ID))
		if id == "" || builtins[id] || seen[id] {
			continue
		}
		seen[id] = true
		sp.ID = id
		cleaned = append(cleaned, sp)
	}
	pluginSpecsMu.Lock()
	pluginSpecs = cleaned
	pluginSpecsMu.Unlock()
}

// AllSpecs returns built-in CLI update specs followed by active plugin CLI update specs.
func AllSpecs() []Spec {
	builtins := BuiltinSpecs()
	pluginSpecsMu.RLock()
	extra := make([]Spec, len(pluginSpecs))
	copy(extra, pluginSpecs)
	pluginSpecsMu.RUnlock()
	if len(extra) == 0 {
		return builtins
	}
	out := make([]Spec, 0, len(builtins)+len(extra))
	out = append(out, builtins...)
	out = append(out, extra...)
	return out
}

// InstallPlan describes how an installed CLI can be checked and upgraded.
type InstallPlan struct {
	Via       string   // "self" | "brew" | "winget" | "npm" | "bun" | "pnpm" | "uv" | "pipx"
	ViaLabel  string   // human-readable label (e.g. "官方安装", "Homebrew Cask", "WinGet", "npm · mise")
	Pkg       string   // npm / brew / winget / pypi package name
	Cask      bool     // Homebrew cask vs formula
	BrewBin   string   // resolved brew binary path
	WinGetBin string   // resolved winget binary path
	Prefix    string   // npm global prefix
	PathFirst string   // bin directory to prepend on PATH (e.g. matching node dir)
	Cmd       []string // command + args to execute upgrade
	ReshimCmd []string // optional post-upgrade reshim (mise / asdf)

	// Native upgrades expose a copyable fallback without executing it.
	DisplayCmd string
	UpgradeFn  func(context.Context, *http.Client, func(string, int)) error
	LatestFn   func(ctx context.Context, client *http.Client) (string, error)
}

func builtinSpecDefs() map[string]Spec {
	defs := map[string]Spec{
		"claude":      claudeSpecDef(),
		"codex":       codexSpecDef(),
		"antigravity": antigravitySpecDef(),
		"pi":          piSpecDef(),
		"kimi":        kimiSpecDef(),
		"opencode":    opencodeSpecDef(),
		"deepseek": {
			NPM:         []string{"@deepseek-ai/dsh"},
			InstallHint: "npm install -g @deepseek-ai/dsh",
			InstallURL:  "https://github.com/deepseek-ai",
		},
		"grok":  grokSpecDef(),
		"devin": devinSpecDef(),
		"gemini": {
			NPM:         []string{"@google/gemini-cli"},
			Brew:        []string{"gemini-cli"},
			InstallHint: "npm install -g @google/gemini-cli",
			InstallURL:  "https://github.com/google-gemini/gemini-cli",
		},
		"copilot": copilotSpecDef(),
		"cursor":  cursorSpecDef(),
		"qwen": {
			NPM:         []string{"@qwen-code/qwen-code"},
			Brew:        []string{"qwen-code"},
			InstallHint: "npm install -g @qwen-code/qwen-code",
			InstallURL:  "https://github.com/QwenLM/qwen-code",
		},
		"codebuddy": {
			NPM:         []string{"@tencent-ai/codebuddy-code"},
			InstallHint: "npm install -g @tencent-ai/codebuddy-code",
			InstallURL:  "https://www.codebuddy.ai/cli",
		},
		"trae":     traeSpecDef(),
		"codearts": codeartsSpecDef(),
	}
	return defs
}

func claudeSpecDef() Spec {
	return Spec{
		NPM:         []string{"@anthropic-ai/claude-code"},
		Brew:        []string{"claude-code", "claude-code@latest"},
		BrewCask:    true,
		WinGet:      []string{"Anthropic.ClaudeCode"},
		Scripts:     true,
		InstallHint: "curl -fsSL https://claude.ai/install.sh | bash",
		InstallURL:  "https://code.claude.com/docs/en/setup",
		InstallScript: &InstallScript{
			Unix:    "curl -fsSL https://claude.ai/install.sh | bash",
			Windows: "irm https://claude.ai/install.ps1 | iex",
			Source:  "claude.ai",
		},
		NativeInstall: installClaudeNative,
		NativeSupportsOS: func(goos, goarch string) bool {
			_, err := claudeReleasePlatform(goos, goarch, false)
			return err == nil
		},
		NativeSource: "downloads.claude.ai",
		SelfCmd: func(bin, realSlash string) []string {
			lower := strings.ToLower(realSlash)
			if strings.Contains(lower, "/.local/share/claude/versions/") ||
				strings.Contains(lower, "/.claude/local/") ||
				strings.HasSuffix(lower, "/.local/bin/claude.exe") {
				return []string{bin, "update"}
			}
			return nil
		},
	}
}

func codexSpecDef() Spec {
	return Spec{
		NPM:         []string{"@openai/codex"},
		Brew:        []string{"codex"},
		BrewCask:    true,
		WinGet:      []string{"OpenAI.Codex"},
		InstallHint: "npm install -g @openai/codex",
		InstallURL:  "https://github.com/openai/codex",
		InstallScript: &InstallScript{
			Unix:    "curl -fsSL https://chatgpt.com/codex/install.sh | sh",
			Windows: "irm https://chatgpt.com/codex/install.ps1 | iex",
			Source:  "chatgpt.com",
		},
		SelfCmd: func(bin, realSlash string) []string {
			lower := strings.ToLower(realSlash)
			if strings.HasSuffix(lower, "/programs/openai/codex/bin/codex.exe") {
				home, _ := os.UserHomeDir()
				if info, err := os.Stat(filepath.Join(home, ".codex", "packages", "standalone")); home != "" && err == nil && info.IsDir() {
					return []string{bin, "update"}
				}
			}
			if strings.Contains(lower, "/.codex/packages/standalone/") {
				return []string{bin, "update"}
			}
			return nil
		},
	}
}

func codeartsSpecDef() Spec {
	const (
		unixScript = `sh -c "$(curl -L https://cnnorth4-cloudide-marketplace.obs.cn-north-4.myhuaweicloud.com/codearts/cli_tui/install_script/install.sh)"`
		winScript  = `irm https://cnnorth4-cloudide-marketplace.obs.cn-north-4.myhuaweicloud.com/codearts/cli_tui/install_script/install.ps1 | iex`
	)
	return Spec{
		InstallHint: unixScript,
		InstallURL:  "https://www.huaweicloud.com/product/codearts.html",
		InstallScript: &InstallScript{
			Unix:    unixScript,
			Windows: winScript,
			Source:  "huaweicloud.com",
		},
		SelfCmd: func(bin, realSlash string) []string {
			lower := strings.ToLower(realSlash)
			if strings.Contains(lower, "/.codeartsdoer/") || strings.Contains(lower, "/codearts") {
				return []string{bin, "upgrade"}
			}
			return nil
		},
		LatestFunc: fetchCodeArtsLatest,
	}
}

func antigravitySpecDef() Spec {
	// Antigravity CLI installs into %LOCALAPPDATA%/agy/bin/agy.exe (Windows)
	// or ~/.local/bin/agy (Unix) and supports `agy update` self-upgrades.
	return Spec{
		InstallHint: "curl -fsSL https://antigravity.google/cli/install.sh | bash",
		InstallURL:  "https://antigravity.google/download",
		InstallScript: &InstallScript{
			Unix:    "curl -fsSL https://antigravity.google/cli/install.sh | bash",
			Windows: "irm https://antigravity.google/cli/install.ps1 | iex",
			Source:  "antigravity.google",
		},
		SelfCmd: func(bin, realSlash string) []string {
			lower := strings.ToLower(realSlash)
			if strings.HasSuffix(lower, "/agy/bin/agy.exe") ||
				strings.HasSuffix(lower, "/.local/bin/agy") {
				return []string{bin, "update"}
			}
			return nil
		},
		LatestFunc: fetchAntigravityLatest,
	}
}

func piSpecDef() Spec {
	return Spec{
		NPM:         []string{"@earendil-works/pi-coding-agent", "@mariozechner/pi-coding-agent"},
		Brew:        []string{"pi-coding-agent"},
		InstallHint: "npm install -g @earendil-works/pi-coding-agent",
		InstallURL:  "https://github.com/badlogic/pi-mono",
		SelfCmd: func(bin, realSlash string) []string {
			lower := strings.ToLower(realSlash)
			if strings.Contains(lower, "/.pi/agent/bin/") || strings.Contains(lower, "/.pi/agent/install/") {
				return []string{bin, "update", "self"}
			}
			return nil
		},
	}
}

func kimiSpecDef() Spec {
	return Spec{
		PyPI:        "kimi-cli",
		InstallHint: "curl -fsSL https://code.kimi.com/kimi-code/install.sh | bash",
		InstallURL:  "https://code.kimi.com",
		InstallScript: &InstallScript{
			Unix:    "curl -fsSL https://code.kimi.com/kimi-code/install.sh | bash",
			Windows: "irm https://code.kimi.com/kimi-code/install.ps1 | iex",
			Source:  "code.kimi.com",
		},
		SelfCmd: func(bin, realSlash string) []string {
			if !runtime.IsKimiNativeInstallPath(realSlash) {
				return nil
			}
			return []string{bin, "upgrade", "--yes"}
		},
		LatestFunc: fetchKimiLatest,
	}
}

func opencodeSpecDef() Spec {
	return Spec{
		NPM:         []string{"@opencode/cli", "opencode-ai"},
		Brew:        []string{"opencode", "opencode-v2"},
		Scripts:     true,
		Target:      true,
		InstallHint: "curl -fsSL https://opencode.ai/v2/install | bash",
		InstallURL:  "https://opencode.ai/docs",
		InstallScript: &InstallScript{
			Unix:   "curl -fsSL https://opencode.ai/v2/install | bash",
			Source: "opencode.ai",
		},
		LinePackage: func(v string) string {
			v = strings.TrimPrefix(strings.TrimSpace(v), "v")
			if v == "" {
				return ""
			}
			majorStr, _, _ := strings.Cut(v, ".")
			n, err := strconv.Atoi(majorStr)
			if err != nil {
				return ""
			}
			if n < 2 {
				return "opencode-ai"
			}
			return "@opencode/cli"
		},
		SelfCmd: func(bin, realSlash string) []string {
			if strings.Contains(strings.ToLower(realSlash), "/.opencode/bin/") {
				return []string{bin, "upgrade"}
			}
			return nil
		},
	}
}

func grokSpecDef() Spec {
	return Spec{
		Brew:        []string{"grok-build"},
		InstallHint: "curl -fsSL https://x.ai/cli/install.sh | sh",
		InstallURL:  "https://x.ai/cli",
		InstallScript: &InstallScript{
			Unix:    "curl -fsSL https://x.ai/cli/install.sh | sh",
			Windows: "irm https://x.ai/cli/install.ps1 | iex",
			Source:  "x.ai",
		},
		NativeInstall: installGrokNative,
		NativeSupportsOS: func(goos, goarch string) bool {
			_, err := grokReleasePlatform(goos, goarch)
			return err == nil
		},
		NativeSource: "x.ai",
		SelfCmd: func(bin, realSlash string) []string {
			lower := strings.ToLower(realSlash)
			if strings.Contains(lower, "/.grok/bin/") || strings.Contains(lower, "/.grok/downloads/") {
				return []string{bin, "update"}
			}
			return nil
		},
		LatestFunc: fetchGrokLatest,
	}
}

func devinSpecDef() Spec {
	return Spec{
		configureSelf: configureDevin,
		LatestFunc:    fetchDevinLatest,
		InstallHint:   "curl -fsSL https://cli.devin.ai/install.sh | bash",
		InstallURL:    "https://cli.devin.ai",
		InstallScript: &InstallScript{
			Unix:          "curl -fsSL https://cli.devin.ai/install.sh | bash",
			Windows:       "irm https://static.devin.ai/cli/setup.ps1 | iex",
			Source:        "cli.devin.ai",
			EndsWithSetup: true,
		},
		SelfCmd: func(bin, realSlash string) []string {
			lower := strings.ToLower(realSlash)
			if strings.Contains(lower, "/devin/cli/_versions/") || strings.Contains(lower, "/.local/share/devin/cli/") ||
				strings.Contains(lower, "/appdata/local/devin/cli/") {
				return []string{bin, "update"}
			}
			return nil
		},
	}
}

func copilotSpecDef() Spec {
	return Spec{
		NPM:         []string{"@github/copilot"},
		Brew:        []string{"copilot-cli"},
		WinGet:      []string{"GitHub.Copilot"},
		InstallHint: "npm install -g @github/copilot",
		InstallURL:  "https://docs.github.com/en/copilot/how-tos/copilot-cli",
		InstallScript: &InstallScript{
			Unix:    "curl -fsSL https://gh.io/copilot-install | bash",
			Windows: "winget install GitHub.Copilot",
			Source:  "gh.io",
		},
		SelfCmd: func(bin, realSlash string) []string {
			lower := strings.ToLower(realSlash)
			if strings.HasSuffix(lower, "/.local/bin/copilot") || strings.Contains(lower, "/.copilot/") {
				return []string{bin, "update"}
			}
			return nil
		},
	}
}

func cursorSpecDef() Spec {
	return Spec{
		InstallHint: "curl https://cursor.com/install -fsS | bash",
		InstallURL:  "https://cursor.com/docs/cli/overview",
		InstallScript: &InstallScript{
			Unix:    "curl https://cursor.com/install -fsS | bash",
			Windows: "irm 'https://cursor.com/install?win32=true' | iex",
			Source:  "cursor.com",
		},
		SelfCmd: func(bin, realSlash string) []string {
			lower := strings.ToLower(realSlash)
			if strings.Contains(lower, "/.local/share/cursor-agent/") ||
				strings.HasSuffix(lower, "/.local/bin/cursor-agent") ||
				strings.Contains(lower, "/appdata/local/cursor-agent/") {
				return []string{bin, "update"}
			}
			return nil
		},
		LatestFunc: fetchCursorLatest,
	}
}

func traeSpecDef() Spec {
	return Spec{
		InstallHint: `sh -c "$(curl -fsSL https://trae.cn/trae-cli/install.sh)"`,
		InstallURL:  "https://trae.cn",
		InstallScript: &InstallScript{
			Unix:    `sh -c "$(curl -fsSL https://trae.cn/trae-cli/install.sh)"`,
			Windows: "irm https://trae.cn/trae-cli/install.ps1 | iex",
			Source:  "trae.cn",
		},
		SelfCmd: func(bin, realSlash string) []string {
			for _, p := range []string{strings.ToLower(realSlash), strings.ToLower(filepath.ToSlash(bin))} {
				if strings.Contains(p, "/traecli/") ||
					strings.Contains(p, "/.local/share/traex/") ||
					strings.HasSuffix(p, "/.local/bin/traecli") ||
					strings.HasSuffix(p, "/.local/bin/trae-cli") ||
					strings.HasSuffix(p, "/.local/bin/traex") ||
					strings.Contains(p, "/programs/traecli/") ||
					strings.Contains(p, "/programs/traex/") ||
					strings.Contains(p, "/.trae/cli/packages/") {
					return []string{bin, "update"}
				}
			}
			return nil
		},
		LatestFunc: fetchTraeLatest,
	}
}

// CommandString formats the upgrade command as a user would type it.
func (p *InstallPlan) CommandString() string {
	if p == nil {
		return ""
	}
	if len(p.Cmd) == 0 {
		return p.DisplayCmd
	}
	parts := make([]string, len(p.Cmd))
	parts[0] = filepath.Base(p.Cmd[0])
	copy(parts[1:], p.Cmd[1:])
	for i, s := range parts {
		if strings.ContainsAny(s, " \t") {
			parts[i] = strconv.Quote(s)
		}
	}
	cmdStr := strings.Join(parts, " ")
	if len(p.ReshimCmd) > 0 {
		rParts := make([]string, len(p.ReshimCmd))
		rParts[0] = filepath.Base(p.ReshimCmd[0])
		copy(rParts[1:], p.ReshimCmd[1:])
		cmdStr += " && " + strings.Join(rParts, " ")
	}
	return cmdStr
}

var (
	brewPathRe = regexp.MustCompile(`/(Cellar|Caskroom)/([^/]+)/(?:([^/]+)/)?`)
	ansiRe     = regexp.MustCompile(`\x1b\[[0-9;?]*[ -/]*[@-~]`)
	versionRe  = regexp.MustCompile(`(?:^|[^\w.])v?(\d+\.\d+(?:\.\d+)*(?:-[0-9A-Za-z][0-9A-Za-z.-]*)?)`)
)

// ParseVersion extracts the first semver-like token from command output.
func ParseVersion(out string) string {
	clean := ansiRe.ReplaceAllString(out, " ")
	if m := versionRe.FindStringSubmatch(clean); m != nil {
		return strings.TrimRight(m[1], ".-")
	}
	return ""
}

// Newer reports whether version a is strictly newer than version b.
func Newer(a, b string) bool {
	a = strings.TrimPrefix(strings.TrimSpace(a), "v")
	b = strings.TrimPrefix(strings.TrimSpace(b), "v")
	if a == "" || b == "" || a == b {
		return false
	}
	an, apre, _ := strings.Cut(a, "-")
	bn, bpre, _ := strings.Cut(b, "-")
	x, y := strings.Split(an, "."), strings.Split(bn, ".")
	for i := 0; i < len(x) || i < len(y); i++ {
		var p, q int
		if i < len(x) {
			p, _ = strconv.Atoi(x[i])
		}
		if i < len(y) {
			q, _ = strconv.Atoi(y[i])
		}
		if p != q {
			return p > q
		}
	}
	switch {
	case apre == bpre:
		return false
	case apre == "":
		return true
	case bpre == "":
		return false
	default:
		return preNewer(apre, bpre)
	}
}

func preNewer(a, b string) bool {
	x, y := strings.Split(a, "."), strings.Split(b, ".")
	for i := 0; i < len(x) && i < len(y); i++ {
		p, e1 := strconv.Atoi(x[i])
		q, e2 := strconv.Atoi(y[i])
		switch {
		case e1 == nil && e2 == nil:
			if p != q {
				return p > q
			}
		case x[i] != y[i]:
			return x[i] > y[i]
		}
	}
	return len(x) > len(y)
}
