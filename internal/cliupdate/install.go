package cliupdate

import (
	"context"
	"fmt"
	"net/http"
	"net/url"
	"os/exec"
	"path/filepath"
	goruntime "runtime"
	"strings"
	"time"
	"unicode"

	"github.com/meow-club/clowder-ai-air/internal/runtime"
)

// InstallScript describes official vendor one-liner installers for Unix shells and Windows PowerShell.
type InstallScript struct {
	Unix          string // e.g. "curl -fsSL https://claude.ai/install.sh | bash"
	Windows       string // e.g. "irm https://claude.ai/install.ps1 | iex"
	Source        string // e.g. "claude.ai"
	EndsWithSetup bool   // true when the vendor installer launches an interactive `setup` command at the end (e.g. Devin)
}

// InstallCapability describes the host-OS-appropriate installation option surfaced to the UI and CLI.
type InstallCapability struct {
	CanInstall    bool   `json:"canInstall"`
	Method        string `json:"method,omitempty"`        // "native" | "script" | "powershell" | "npm" | "bun" | "pnpm" | "brew" | "winget" | "uv" | "pipx" | "manual"
	MethodLabel   string `json:"methodLabel,omitempty"`   // human-readable label (e.g. "官方安装器", "PowerShell 官方脚本", "npm", "uv tool", "手动安装")
	Source        string `json:"source,omitempty"`        // official source domain or registry label
	Command       string `json:"command,omitempty"`       // real shell/PowerShell command for the current OS (never prose)
	TerminalLabel string `json:"terminalLabel,omitempty"` // "PowerShell" | "终端 (bash)" | "终端"
	URL           string `json:"url,omitempty"`           // official download / docs page URL
	URLLabel      string `json:"urlLabel,omitempty"`      // button label (defaults to "官方下载页")
	MissingPrereq string `json:"missingPrereq,omitempty"` // missing prerequisite tool (e.g. "Node.js", "uv", "PowerShell")
	PrereqURL     string `json:"prereqUrl,omitempty"`     // download page for the missing prerequisite
	Note          string `json:"note,omitempty"`          // human-readable explanation (manual install guidance or hints)
}

// freshInstallPlan is the internal executable plan resolved for installing a missing CLI.
type freshInstallPlan struct {
	Cap           InstallCapability
	LockKey       string
	Kind          string // "native" | "cmd" | "script" | "powershell"
	Cmd           []string
	Script        string
	EndsWithSetup bool
	PathFirst     string
	NativeFn      func(ctx context.Context, client *http.Client, report func(step string, pct int)) error
}

type installEnv struct {
	goos        string
	goarch      string
	lookTool    func(name string) (string, bool)
	npmAllowScr func(ctx context.Context, npmBin, pathFirst string) bool
}

func defaultInstallEnv() installEnv {
	return installEnv{
		goos:        goruntime.GOOS,
		goarch:      goruntime.GOARCH,
		lookTool:    resolveInstallerTool,
		npmAllowScr: npmSupportsAllowScripts,
	}
}

func resolveInstallerTool(name string) (string, bool) {
	if p, ok := runtime.ResolveCLIBinary(name); ok && p != "" {
		return p, true
	}
	if p, err := exec.LookPath(name); err == nil && p != "" {
		return p, true
	}
	return "", false
}

// ResolveInstallCapability returns the best OS-aware installation capability for sp on this host.
func ResolveInstallCapability(sp Spec) *InstallCapability {
	plan := resolveFreshInstallPlan(sp, defaultInstallEnv())
	if plan == nil {
		return nil
	}
	cp := plan.Cap
	return &cp
}

func resolveFreshInstallPlan(sp Spec, env installEnv) *freshInstallPlan {
	return resolveFreshInstallPlanContext(context.Background(), sp, env)
}

func resolveFreshInstallPlanContext(ctx context.Context, sp Spec, env installEnv) *freshInstallPlan {
	if ctx == nil {
		ctx = context.Background()
	}
	urlLabel := strings.TrimSpace(sp.InstallURLLabel)
	if urlLabel == "" && strings.TrimSpace(sp.InstallURL) != "" {
		urlLabel = "官方下载页"
	}
	copyCmd, copyTerm := preferredCopyCommand(sp, env)

	if p := tryNativeInstallPlan(sp, env, copyCmd, copyTerm, urlLabel); p != nil {
		return p
	}
	if p := tryPythonInstallPlan(sp, env, urlLabel); p != nil {
		return p
	}
	if p := tryScriptInstallPlan(sp, env, urlLabel); p != nil {
		return p
	}
	if p := tryNodeInstallPlan(ctx, sp, env, urlLabel); p != nil {
		return p
	}
	if p := tryOSPackageInstallPlan(sp, env, urlLabel); p != nil {
		return p
	}
	return fallbackManualInstallPlan(sp, env, copyCmd, copyTerm, urlLabel)
}

func tryNativeInstallPlan(sp Spec, env installEnv, copyCmd, copyTerm, urlLabel string) *freshInstallPlan {
	if sp.NativeInstall == nil || !nativeSupportsOS(sp, env.goos, env.goarch) {
		return nil
	}
	src := strings.TrimSpace(sp.NativeSource)
	if src == "" && sp.InstallScript != nil {
		src = sp.InstallScript.Source
	}
	return &freshInstallPlan{
		Kind:     "native",
		LockKey:  "install:native:" + sp.ID,
		NativeFn: sp.NativeInstall,
		Cap: InstallCapability{
			CanInstall:    true,
			Method:        "native",
			MethodLabel:   "官方安装器",
			Source:        src,
			Command:       copyCmd,
			TerminalLabel: copyTerm,
			URL:           sp.InstallURL,
			URLLabel:      urlLabel,
			Note:          sp.InstallNote,
		},
	}
}

func tryPythonInstallPlan(sp Spec, env installEnv, urlLabel string) *freshInstallPlan {
	if sp.PyPI == "" || sp.InstallScript != nil {
		return nil
	}
	if uvBin, ok := env.lookTool("uv"); ok {
		return &freshInstallPlan{
			Kind:    "cmd",
			LockKey: "uv",
			Cmd:     []string{uvBin, "tool", "install", sp.PyPI},
			Cap: InstallCapability{
				CanInstall:    true,
				Method:        "uv",
				MethodLabel:   "uv tool",
				Source:        "pypi.org",
				Command:       "uv tool install " + sp.PyPI,
				TerminalLabel: terminalLabelForOS(env.goos, false),
				URL:           sp.InstallURL,
				URLLabel:      urlLabel,
				Note:          sp.InstallNote,
			},
		}
	}
	if pipxBin, ok := env.lookTool("pipx"); ok {
		return &freshInstallPlan{
			Kind:    "cmd",
			LockKey: "pipx",
			Cmd:     []string{pipxBin, "install", sp.PyPI},
			Cap: InstallCapability{
				CanInstall:    true,
				Method:        "pipx",
				MethodLabel:   "pipx",
				Source:        "pypi.org",
				Command:       "pipx install " + sp.PyPI,
				TerminalLabel: terminalLabelForOS(env.goos, false),
				URL:           sp.InstallURL,
				URLLabel:      urlLabel,
				Note:          sp.InstallNote,
			},
		}
	}
	return nil
}

func tryScriptInstallPlan(sp Spec, env installEnv, urlLabel string) *freshInstallPlan {
	if sp.InstallScript == nil {
		return nil
	}
	if env.goos == "windows" {
		script := strings.TrimSpace(sp.InstallScript.Windows)
		if script == "" {
			return nil
		}
		psBin, ok := findPowerShellBin(env.lookTool)
		if !ok {
			return nil
		}
		return &freshInstallPlan{
			Kind:          "powershell",
			LockKey:       "install:script:" + sp.ID,
			Cmd:           []string{psBin},
			Script:        script,
			EndsWithSetup: sp.InstallScript.EndsWithSetup,
			Cap: InstallCapability{
				CanInstall:    true,
				Method:        "powershell",
				MethodLabel:   "PowerShell 官方脚本",
				Source:        firstNonEmptyStr(sp.InstallScript.Source, extractHostFromCommand(script)),
				Command:       script,
				TerminalLabel: "PowerShell",
				URL:           sp.InstallURL,
				URLLabel:      urlLabel,
				Note:          sp.InstallNote,
			},
		}
	}
	script := strings.TrimSpace(sp.InstallScript.Unix)
	if script == "" {
		return nil
	}
	shBin, ok := findUnixShellForScript(env.lookTool)
	if !ok {
		return nil
	}
	return &freshInstallPlan{
		Kind:          "script",
		LockKey:       "install:script:" + sp.ID,
		Cmd:           []string{shBin},
		Script:        script,
		EndsWithSetup: sp.InstallScript.EndsWithSetup,
		Cap: InstallCapability{
			CanInstall:    true,
			Method:        "script",
			MethodLabel:   "官方安装脚本",
			Source:        firstNonEmptyStr(sp.InstallScript.Source, extractHostFromCommand(script)),
			Command:       script,
			TerminalLabel: "终端 (bash)",
			URL:           sp.InstallURL,
			URLLabel:      urlLabel,
			Note:          sp.InstallNote,
		},
	}
}

func tryNodeInstallPlan(ctx context.Context, sp Spec, env installEnv, urlLabel string) *freshInstallPlan {
	if len(sp.NPM) == 0 {
		return nil
	}
	pkg := sp.NPM[0]
	pmName, pmBin, ok := findNodePackageManager(env)
	if !ok {
		return nil
	}
	cmd, displayCmd, pathFirst := buildNodeInstallCmd(ctx, pmName, pmBin, pkg, sp.Scripts, env)
	return &freshInstallPlan{
		Kind:      "cmd",
		LockKey:   pmName,
		Cmd:       cmd,
		PathFirst: pathFirst,
		Cap: InstallCapability{
			CanInstall:    true,
			Method:        pmName,
			MethodLabel:   pmName,
			Source:        "npmjs.org",
			Command:       displayCmd,
			TerminalLabel: terminalLabelForOS(env.goos, false),
			URL:           sp.InstallURL,
			URLLabel:      urlLabel,
			Note:          sp.InstallNote,
		},
	}
}

func tryOSPackageInstallPlan(sp Spec, env installEnv, urlLabel string) *freshInstallPlan {
	if env.goos != "windows" && len(sp.Brew) > 0 {
		if brewBin, ok := env.lookTool("brew"); ok {
			pkg := sp.Brew[0]
			args := []string{brewBin, "install", pkg}
			display := "brew install " + pkg
			if sp.BrewCask {
				args = []string{brewBin, "install", "--cask", pkg}
				display = "brew install --cask " + pkg
			}
			return &freshInstallPlan{
				Kind:    "cmd",
				LockKey: "brew",
				Cmd:     args,
				Cap: InstallCapability{
					CanInstall:    true,
					Method:        "brew",
					MethodLabel:   "Homebrew",
					Source:        "Homebrew",
					Command:       display,
					TerminalLabel: "终端",
					URL:           sp.InstallURL,
					URLLabel:      urlLabel,
					Note:          sp.InstallNote,
				},
			}
		}
	}
	if env.goos == "windows" && len(sp.WinGet) > 0 {
		if wingetBin, ok := env.lookTool("winget"); ok {
			pkgID := sp.WinGet[0]
			return &freshInstallPlan{
				Kind:    "cmd",
				LockKey: "winget",
				Cmd: []string{
					wingetBin, "install", "--id", pkgID, "--exact",
					"--accept-package-agreements", "--accept-source-agreements", "--disable-interactivity",
				},
				Cap: InstallCapability{
					CanInstall:    true,
					Method:        "winget",
					MethodLabel:   "WinGet",
					Source:        "WinGet",
					Command:       "winget install --id " + pkgID + " --exact",
					TerminalLabel: "PowerShell",
					URL:           sp.InstallURL,
					URLLabel:      urlLabel,
					Note:          sp.InstallNote,
				},
			}
		}
	}
	return nil
}

func fallbackManualInstallPlan(sp Spec, env installEnv, copyCmd, copyTerm, urlLabel string) *freshInstallPlan {
	if len(sp.NPM) > 0 {
		return manualPlanMissingNode(sp, env, copyCmd, copyTerm, urlLabel)
	}
	if sp.PyPI != "" && sp.InstallScript == nil {
		return manualPlanMissingUV(sp, env, urlLabel)
	}
	if plan := manualPlanMissingScriptShell(sp, env, urlLabel); plan != nil {
		return plan
	}
	return manualPlanGenericHint(sp, env, urlLabel)
}

func manualPlanMissingNode(sp Spec, env installEnv, copyCmd, copyTerm, urlLabel string) *freshInstallPlan {
	npmWord := "npm"
	if env.goos == "windows" {
		npmWord = "npm.cmd"
	}
	fallbackCmd := firstNonEmptyStr(copyCmd, fmt.Sprintf("%s install -g %s", npmWord, sp.NPM[0]))
	term := firstNonEmptyStr(copyTerm, terminalLabelForOS(env.goos, false))
	note := firstNonEmptyStr(sp.InstallNote, "需先安装 Node.js（含 npm），安装后可点击「重新检测」或一键安装")
	return &freshInstallPlan{
		Kind: "manual",
		Cap: InstallCapability{
			CanInstall:    false,
			Method:        "manual",
			MethodLabel:   "缺少 Node.js",
			Source:        "npmjs.org",
			Command:       fallbackCmd,
			TerminalLabel: term,
			URL:           sp.InstallURL,
			URLLabel:      urlLabel,
			MissingPrereq: "Node.js",
			PrereqURL:     "https://nodejs.org",
			Note:          note,
		},
	}
}

func manualPlanMissingUV(sp Spec, env installEnv, urlLabel string) *freshInstallPlan {
	return &freshInstallPlan{
		Kind: "manual",
		Cap: InstallCapability{
			CanInstall:    false,
			Method:        "manual",
			MethodLabel:   "缺少 uv",
			Source:        "pypi.org",
			Command:       "uv tool install " + sp.PyPI,
			TerminalLabel: terminalLabelForOS(env.goos, false),
			URL:           sp.InstallURL,
			URLLabel:      urlLabel,
			MissingPrereq: "uv",
			PrereqURL:     "https://docs.astral.sh/uv/getting-started/installation/",
			Note:          firstNonEmptyStr(sp.InstallNote, "需先安装 Python 工具管理器 uv（或 pipx），安装后即可一键安装"),
		},
	}
}

func manualPlanMissingScriptShell(sp Spec, env installEnv, urlLabel string) *freshInstallPlan {
	if sp.InstallScript == nil {
		return nil
	}
	if env.goos == "windows" && strings.TrimSpace(sp.InstallScript.Windows) != "" {
		return &freshInstallPlan{
			Kind: "manual",
			Cap: InstallCapability{
				CanInstall:    false,
				Method:        "manual",
				MethodLabel:   "缺少 PowerShell",
				Source:        sp.InstallScript.Source,
				Command:       sp.InstallScript.Windows,
				TerminalLabel: "PowerShell",
				URL:           sp.InstallURL,
				URLLabel:      urlLabel,
				MissingPrereq: "PowerShell",
				PrereqURL:     "https://learn.microsoft.com/powershell/scripting/install/installing-powershell-on-windows",
				Note:          "未检测到 PowerShell，请安装 PowerShell 后重试或打开官方下载页",
			},
		}
	}
	if env.goos != "windows" && strings.TrimSpace(sp.InstallScript.Unix) != "" {
		return &freshInstallPlan{
			Kind: "manual",
			Cap: InstallCapability{
				CanInstall:    false,
				Method:        "manual",
				MethodLabel:   "缺少 bash / curl",
				Source:        sp.InstallScript.Source,
				Command:       sp.InstallScript.Unix,
				TerminalLabel: "终端 (bash)",
				URL:           sp.InstallURL,
				URLLabel:      urlLabel,
				MissingPrereq: "bash / curl",
				Note:          "当前环境缺少 bash 或 curl，无法执行官方安装脚本",
			},
		}
	}
	return nil
}

func manualPlanGenericHint(sp Spec, env installEnv, urlLabel string) *freshInstallPlan {
	note := strings.TrimSpace(sp.InstallNote)
	manualCmd := ""
	manualTerm := ""
	if hint := strings.TrimSpace(sp.InstallHint); hint != "" {
		if looksLikeShellCommand(hint) {
			manualCmd = hint
			manualTerm = terminalLabelForOS(env.goos, false)
		} else if note == "" {
			note = hint
		}
	}
	return &freshInstallPlan{
		Kind: "manual",
		Cap: InstallCapability{
			CanInstall:    false,
			Method:        "manual",
			MethodLabel:   "手动安装",
			Command:       manualCmd,
			TerminalLabel: manualTerm,
			URL:           sp.InstallURL,
			URLLabel:      urlLabel,
			Note:          note,
		},
	}
}

func nativeSupportsOS(sp Spec, goos, goarch string) bool {
	if sp.NativeSupportsOS != nil {
		return sp.NativeSupportsOS(goos, goarch)
	}
	return true
}

func preferredCopyCommand(sp Spec, env installEnv) (cmd string, terminal string) {
	if sp.InstallScript != nil {
		if env.goos == "windows" {
			if s := strings.TrimSpace(sp.InstallScript.Windows); s != "" {
				return s, "PowerShell"
			}
		} else {
			if s := strings.TrimSpace(sp.InstallScript.Unix); s != "" {
				return s, "终端 (bash)"
			}
		}
	}
	if len(sp.NPM) > 0 {
		npmWord := "npm"
		if env.goos == "windows" {
			npmWord = "npm.cmd"
		}
		return fmt.Sprintf("%s install -g %s", npmWord, sp.NPM[0]), terminalLabelForOS(env.goos, false)
	}
	if sp.PyPI != "" {
		return "uv tool install " + sp.PyPI, terminalLabelForOS(env.goos, false)
	}
	if env.goos != "windows" && len(sp.Brew) > 0 {
		if sp.BrewCask {
			return "brew install --cask " + sp.Brew[0], "终端"
		}
		return "brew install " + sp.Brew[0], "终端"
	}
	if env.goos == "windows" && len(sp.WinGet) > 0 {
		return "winget install --id " + sp.WinGet[0] + " --exact", "PowerShell"
	}
	return "", ""
}

func terminalLabelForOS(goos string, isBash bool) string {
	if goos == "windows" {
		return "PowerShell"
	}
	if isBash {
		return "终端 (bash)"
	}
	return "终端"
}

func findPowerShellBin(look func(string) (string, bool)) (string, bool) {
	for _, name := range []string{"powershell.exe", "powershell", "pwsh.exe", "pwsh"} {
		if p, ok := look(name); ok && p != "" {
			return p, true
		}
	}
	return "", false
}

func findUnixShellForScript(look func(string) (string, bool)) (string, bool) {
	if _, hasCurl := look("curl"); !hasCurl {
		return "", false
	}
	if bash, ok := look("bash"); ok && bash != "" {
		return bash, true
	}
	if sh, ok := look("sh"); ok && sh != "" {
		return sh, true
	}
	return "", false
}

func findNodePackageManager(env installEnv) (name, bin string, ok bool) {
	for _, cand := range []string{"bun", "pnpm", "npm"} {
		if p, found := env.lookTool(cand); found && p != "" {
			return cand, p, true
		}
	}
	return "", "", false
}

func buildNodeInstallCmd(ctx context.Context, pmName, pmBin, pkg string, scripts bool, env installEnv) (cmd []string, display string, pathFirst string) {
	pathFirst = filepath.Dir(pmBin)
	displayBin := pmName
	if env.goos == "windows" && (strings.EqualFold(filepath.Ext(pmBin), ".cmd") || pmName == "npm") {
		displayBin = pmName + ".cmd"
	}
	switch pmName {
	case "bun":
		cmd = []string{pmBin, "add", "-g"}
		disp := []string{displayBin, "add", "-g"}
		if scripts {
			cmd = append(cmd, "--trust")
			disp = append(disp, "--trust")
		}
		cmd = append(cmd, pkg)
		disp = append(disp, pkg)
		return cmd, strings.Join(disp, " "), pathFirst
	case "pnpm":
		cmd = []string{pmBin, "add", "-g"}
		disp := []string{displayBin, "add", "-g"}
		if scripts {
			cmd = append(cmd, "--allow-build="+pkg)
			disp = append(disp, "--allow-build="+pkg)
		}
		cmd = append(cmd, pkg)
		disp = append(disp, pkg)
		return cmd, strings.Join(disp, " "), pathFirst
	default:
		cmd = []string{pmBin, "install", "-g"}
		disp := []string{displayBin, "install", "-g"}
		if scripts && env.npmAllowScr != nil {
			sctx, cancel := context.WithTimeout(ctx, 4*time.Second)
			allow := env.npmAllowScr(sctx, pmBin, pathFirst)
			cancel()
			if allow {
				cmd = append(cmd, "--allow-scripts="+pkg)
				disp = append(disp, "--allow-scripts="+pkg)
			}
		}
		cmd = append(cmd, pkg)
		disp = append(disp, pkg)
		return cmd, strings.Join(disp, " "), pathFirst
	}
}

// looksLikeShellCommand reports whether s looks like an executable terminal command
// rather than a natural-language sentence (such as Chinese installation instructions).
func looksLikeShellCommand(s string) bool {
	s = strings.TrimSpace(s)
	if s == "" || strings.ContainsAny(s, "\r\n") {
		return false
	}
	for _, r := range s {
		if unicode.Is(unicode.Han, r) {
			return false
		}
	}
	first, _, _ := strings.Cut(s, " ")
	first = strings.ToLower(strings.TrimSpace(first))
	switch first {
	case "curl", "wget", "irm", "iwr", "powershell", "pwsh",
		"npm", "npm.cmd", "pnpm", "pnpm.cmd", "bun", "yarn", "npx",
		"brew", "winget", "scoop", "choco", "uv", "pipx", "pip", "pip3",
		"cargo", "go", "sh", "bash":
		return true
	default:
		return false
	}
}

func extractHostFromCommand(cmd string) string {
	idx := strings.Index(cmd, "https://")
	if idx < 0 {
		idx = strings.Index(cmd, "http://")
	}
	if idx < 0 {
		return ""
	}
	rest := cmd[idx:]
	if end := strings.IndexAny(rest, " \t'\"|&;)"); end > 0 {
		rest = rest[:end]
	}
	if u, err := url.Parse(rest); err == nil && u.Hostname() != "" {
		return u.Hostname()
	}
	return ""
}

func firstNonEmptyStr(vals ...string) string {
	for _, v := range vals {
		if s := strings.TrimSpace(v); s != "" {
			return s
		}
	}
	return ""
}

func installUnsupportedMessage(sp Spec, plan *freshInstallPlan) string {
	if plan != nil && plan.Cap.MissingPrereq != "" {
		return fmt.Sprintf("安装 %s 需要先安装 %s", sp.Label, plan.Cap.MissingPrereq)
	}
	if plan != nil && plan.Cap.Note != "" {
		return plan.Cap.Note
	}
	return fmt.Sprintf("%s 暂不支持自动安装，请按官方说明手动安装", sp.Label)
}

func resolveInstallCap(ctx context.Context, sp Spec, env installEnv) *InstallCapability {
	plan := resolveFreshInstallPlanContext(ctx, sp, env)
	if plan == nil {
		return nil
	}
	cp := plan.Cap
	return &cp
}

func effectiveInstallHint(sp Spec, cap *InstallCapability) string {
	if cap != nil {
		if strings.TrimSpace(cap.Command) != "" {
			return cap.Command
		}
		if strings.TrimSpace(cap.Note) != "" {
			return cap.Note
		}
	}
	return sp.InstallHint
}
