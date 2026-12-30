package cliupdate

import (
	"context"
	"encoding/json"
	"net/http"
	"os"
	"path/filepath"
	goruntime "runtime"
	"strconv"
	"strings"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
)

// ResolveSpecBinary locates a CLI binary using the Spec's override or standard runtime resolver.
func ResolveSpecBinary(sp Spec) (string, bool) {
	if sp.ResolveBinary != nil {
		return sp.ResolveBinary()
	}
	if sp.Binary != "" {
		return runtime.ResolveCLIBinary(sp.Binary)
	}
	return "", false
}

// resolveRealAndShim resolves symlinks and version-manager shims (mise / asdf) to the real binary path.
func resolveRealAndShim(ctx context.Context, bin string) (realPath string, reshim []string, mgrTag string) {
	slashBin := filepath.ToSlash(bin)
	lowerBin := strings.ToLower(slashBin)
	base := filepath.Base(bin)

	toolName := stripShimExt(base)
	if strings.Contains(lowerBin, "/mise/shims/") {
		if miseBin, ok := runtime.ResolveCLIBinary("mise"); ok {
			reshim = []string{miseBin, "reshim"}
			mgrTag = "mise"
			if out, err := runShortOutput(ctx, miseBin, "which", toolName); err == nil {
				if p := strings.TrimSpace(out); p != "" && fileExists(p) {
					bin = p
				}
			}
		}
	} else if strings.Contains(lowerBin, "/.asdf/shims/") {
		if asdfBin, ok := runtime.ResolveCLIBinary("asdf"); ok {
			reshim = []string{asdfBin, "reshim"}
			mgrTag = "asdf"
			if out, err := runShortOutput(ctx, asdfBin, "which", toolName); err == nil {
				if p := strings.TrimSpace(out); p != "" && fileExists(p) {
					bin = p
				}
			}
		}
	}

	real := bin
	if r, err := procutil.EvalPath(bin); err == nil && r != "" {
		real = r
	}
	if abs, err := filepath.Abs(real); err == nil && abs != "" {
		real = abs
	}

	lowerReal := strings.ToLower(filepath.ToSlash(real))
	if mgrTag == "" {
		switch {
		case strings.Contains(lowerReal, "/mise/installs/"):
			mgrTag = "mise"
			if miseBin, ok := runtime.ResolveCLIBinary("mise"); ok {
				reshim = []string{miseBin, "reshim"}
			}
		case strings.Contains(lowerReal, "/.asdf/installs/"):
			mgrTag = "asdf"
			if asdfBin, ok := runtime.ResolveCLIBinary("asdf"); ok {
				reshim = []string{asdfBin, "reshim"}
			}
		case strings.Contains(lowerReal, "/.nvm/versions/"):
			mgrTag = "nvm"
		case strings.Contains(lowerReal, "/fnm/"):
			mgrTag = "fnm"
		}
	}
	return real, reshim, mgrTag
}

// DetectInstallPlan inspects where bin actually resides and determines how to upgrade it.
// Returns nil when the installation method cannot be safely determined.
func DetectInstallPlan(ctx context.Context, sp Spec, bin string, installedVer string) (realPath string, plan *InstallPlan) {
	realPath, reshim, mgrTag := resolveRealAndShim(ctx, bin)
	realSlash := filepath.ToSlash(realPath)

	if sp.SelfCmd != nil {
		if cmd := sp.SelfCmd(bin, realSlash); len(cmd) > 0 {
			pkg := ""
			if sp.LinePackage != nil && installedVer != "" {
				pkg = sp.LinePackage(installedVer)
			} else if len(sp.NPM) > 0 {
				pkg = sp.NPM[0]
			}
			plan := &InstallPlan{
				Via:      "self",
				ViaLabel: "官方安装",
				Pkg:      pkg,
				Cmd:      cmd,
				LatestFn: sp.LatestFunc,
			}
			if sp.SelfUpgradeFn != nil {
				upgradeFn := sp.SelfUpgradeFn
				resolvedBin := bin
				resolvedReal := realSlash
				plan.UpgradeFn = func(uctx context.Context, client *http.Client, report func(step string, pct int)) error {
					return upgradeFn(uctx, resolvedBin, resolvedReal, client, report)
				}
			}
			if sp.configureSelf != nil {
				sp.configureSelf(plan, realPath, installedVer)
			}
			return realPath, plan
		}
	}

	if m := brewPathRe.FindStringSubmatch(realSlash); m != nil && containsString(sp.Brew, m[2]) {
		if p := planFromBrew(realSlash, m); p != nil {
			return realPath, p
		}
	}

	if len(sp.WinGet) > 0 {
		if p := planFromWinGet(realSlash, sp.WinGet); p != nil {
			return realPath, p
		}
	}

	for _, pkg := range sp.NPM {
		if p := planFromNodeModules(ctx, pkg, sp.Scripts, bin, realSlash, reshim, mgrTag); p != nil {
			return realPath, p
		}
	}

	if sp.PyPI != "" {
		if p := planFromPythonTool(sp.PyPI, bin, realSlash); p != nil {
			return realPath, p
		}
	}

	if sp.SelfUpgradeFn != nil {
		upgradeFn := sp.SelfUpgradeFn
		resolvedBin := bin
		resolvedReal := realSlash
		return realPath, &InstallPlan{
			Via:      "self",
			ViaLabel: "官方安装",
			LatestFn: sp.LatestFunc,
			UpgradeFn: func(uctx context.Context, client *http.Client, report func(step string, pct int)) error {
				return upgradeFn(uctx, resolvedBin, resolvedReal, client, report)
			},
		}
	}

	return realPath, nil
}

// brewPathVersion reads the version from a Homebrew install path (…/Cellar/<name>/<version>/…).
func brewPathVersion(realPath string) string {
	if m := brewPathRe.FindStringSubmatch(filepath.ToSlash(realPath)); m != nil {
		return ParseVersion(m[3])
	}
	return ""
}

func planFromBrew(realSlash string, m []string) *InstallPlan {
	idx := strings.Index(realSlash, m[0])
	if idx < 0 {
		return nil
	}
	prefix := realSlash[:idx]
	brewBin := filepath.FromSlash(prefix + "/bin/brew")
	if !fileExists(brewBin) {
		var ok bool
		if brewBin, ok = runtime.ResolveCLIBinary("brew"); !ok {
			return nil
		}
	}
	cask := m[1] == "Caskroom"
	cmd := []string{brewBin, "upgrade", m[2]}
	label := "Homebrew"
	if cask {
		cmd = []string{brewBin, "upgrade", "--cask", m[2]}
		label = "Homebrew Cask"
	}
	return &InstallPlan{
		Via:      "brew",
		ViaLabel: label,
		Pkg:      m[2],
		Cask:     cask,
		BrewBin:  brewBin,
		Cmd:      cmd,
	}
}

var resolveWinGetBinFn = func() (string, bool) {
	return runtime.ResolveCLIBinary("winget")
}

func planFromWinGet(realSlash string, pkgIDs []string) *InstallPlan {
	lower := strings.ToLower(realSlash)
	const marker = "/microsoft/winget/packages/"
	idx := strings.Index(lower, marker)
	if idx < 0 {
		return nil
	}
	rest := lower[idx+len(marker):]
	for _, id := range pkgIDs {
		idLower := strings.ToLower(strings.TrimSpace(id))
		if idLower == "" {
			continue
		}
		if strings.HasPrefix(rest, idLower+"_") || strings.HasPrefix(rest, idLower+"/") {
			wingetBin, ok := resolveWinGetBinFn()
			if !ok {
				return nil
			}
			return &InstallPlan{
				Via:       "winget",
				ViaLabel:  "WinGet",
				Pkg:       id,
				WinGetBin: wingetBin,
				Cmd: []string{
					wingetBin, "upgrade", "--id", id, "--exact",
					"--accept-package-agreements", "--accept-source-agreements", "--disable-interactivity",
				},
			}
		}
	}
	return nil
}

func planFromNodeModules(ctx context.Context, pkg string, scripts bool, bin, realSlash string, reshim []string, mgrTag string) *InstallPlan {
	mark := "/node_modules/" + pkg + "/"
	realNative := filepath.FromSlash(realSlash)
	modules := ""
	if i := strings.Index(realSlash, mark); i >= 0 {
		modules = realSlash[:i] + "/node_modules"
	} else if cand := findNodeModulesForShim(realNative, pkg); cand != "" {
		modules = cand
	} else if cand := findNodeModulesForShim(bin, pkg); cand != "" {
		modules = cand
	} else if !bunxNamesPackage(realNative, pkg) && !bunxNamesPackage(bin, pkg) {
		return nil
	}

	lower := strings.ToLower(realSlash + "|" + filepath.ToSlash(bin))
	switch {
	case strings.Contains(lower, "/.bun/") || (modules == "" && bunxNamesPackage(bin, pkg)):
		return planFromBun(pkg, scripts, bin)
	case strings.Contains(lower, "/pnpm/") || strings.Contains(lower, "/.pnpm/"):
		return planFromPnpm(pkg, scripts)
	case strings.Contains(lower, "/.volta/") || strings.Contains(lower, "/yarn/") || strings.Contains(lower, "/.yarn/"):
		return nil
	}
	if modules == "" {
		return nil
	}
	return planFromNPM(ctx, pkg, scripts, modules, reshim, mgrTag)
}

func planFromBun(pkg string, scripts bool, bin string) *InstallPlan {
	bunBin := filepath.Join(filepath.Dir(bin), exeName("bun"))
	if !fileExists(bunBin) {
		var ok bool
		if bunBin, ok = runtime.ResolveCLIBinary("bun"); !ok {
			return nil
		}
	}
	cmd := []string{bunBin, "add", "-g"}
	if scripts {
		cmd = append(cmd, "--trust")
	}
	cmd = append(cmd, pkg+"@latest")
	return &InstallPlan{Via: "bun", ViaLabel: "bun", Pkg: pkg, Cmd: cmd}
}

func planFromPnpm(pkg string, scripts bool) *InstallPlan {
	pnpmBin, ok := runtime.ResolveCLIBinary("pnpm")
	if !ok {
		return nil
	}
	cmd := []string{pnpmBin, "add", "-g"}
	if scripts {
		cmd = append(cmd, "--allow-build="+pkg)
	}
	cmd = append(cmd, pkg+"@latest")
	return &InstallPlan{Via: "pnpm", ViaLabel: "pnpm", Pkg: pkg, Cmd: cmd}
}

func planFromNPM(ctx context.Context, pkg string, scripts bool, modules string, reshim []string, mgrTag string) *InstallPlan {
	modDir := filepath.FromSlash(modules)
	prefix := filepath.Dir(modDir)
	npmBin := filepath.Join(prefix, "npm.cmd")
	if goruntime.GOOS != "windows" {
		if filepath.Base(prefix) != "lib" {
			return nil
		}
		prefix = filepath.Dir(prefix)
		npmBin = filepath.Join(prefix, "bin", "npm")
	}
	if !isDirWritable(modDir) {
		return nil
	}
	pathFirst := ""
	if fileExists(npmBin) {
		pathFirst = filepath.Dir(npmBin)
	} else {
		var ok bool
		if npmBin, ok = runtime.ResolveCLIBinary("npm"); !ok {
			return nil
		}
	}

	cmd := []string{npmBin, "install", "-g", "--prefix", prefix}
	if scripts && npmSupportsAllowScripts(ctx, npmBin, pathFirst) {
		cmd = append(cmd, "--allow-scripts="+pkg)
	}
	cmd = append(cmd, pkg+"@latest")

	label := "npm"
	if mgrTag != "" {
		label = "npm · " + mgrTag
	}
	return &InstallPlan{
		Via:       "npm",
		ViaLabel:  label,
		Pkg:       pkg,
		Prefix:    prefix,
		PathFirst: pathFirst,
		Cmd:       cmd,
		ReshimCmd: reshim,
	}
}

func planFromPythonTool(pkg, bin, realSlash string) *InstallPlan {
	lower := strings.ToLower(realSlash + "|" + filepath.ToSlash(bin))
	switch {
	case strings.Contains(lower, "/uv/tools/") || strings.Contains(lower, "/.local/share/uv/"):
		uvBin, ok := runtime.ResolveCLIBinary("uv")
		if !ok {
			return nil
		}
		return &InstallPlan{Via: "uv", ViaLabel: "uv tool", Pkg: pkg, Cmd: []string{uvBin, "tool", "upgrade", pkg}}
	case strings.Contains(lower, "/pipx/venvs/"):
		pipxBin, ok := runtime.ResolveCLIBinary("pipx")
		if !ok {
			return nil
		}
		return &InstallPlan{Via: "pipx", ViaLabel: "pipx", Pkg: pkg, Cmd: []string{pipxBin, "upgrade", pkg}}
	}
	if scriptHasMarker(bin, "/uv/tools/"+pkg+"/") || scriptHasMarker(bin, "\\uv\\tools\\"+pkg+"\\") {
		if uvBin, ok := runtime.ResolveCLIBinary("uv"); ok {
			return &InstallPlan{Via: "uv", ViaLabel: "uv tool", Pkg: pkg, Cmd: []string{uvBin, "tool", "upgrade", pkg}}
		}
	}
	if scriptHasMarker(bin, "/pipx/venvs/"+pkg+"/") {
		if pipxBin, ok := runtime.ResolveCLIBinary("pipx"); ok {
			return &InstallPlan{Via: "pipx", ViaLabel: "pipx", Pkg: pkg, Cmd: []string{pipxBin, "upgrade", pkg}}
		}
	}
	return nil
}

// npmPackageVersion reads the version field from the enclosing package.json when realPath
// resides inside a node_modules/<pkg>/ directory or is a sibling npm bin shim.
func npmPackageVersion(realPath string, pkgs []string) string {
	slash := filepath.ToSlash(realPath)
	for _, pkg := range pkgs {
		mark := "/node_modules/" + pkg + "/"
		var pkgJSON string
		if i := strings.Index(slash, mark); i >= 0 {
			pkgJSON = filepath.FromSlash(slash[:i] + mark + "package.json")
		} else if modDir := findNodeModulesForShim(realPath, pkg); modDir != "" {
			pkgJSON = filepath.Join(filepath.FromSlash(modDir), filepath.FromSlash(pkg), "package.json")
		} else {
			continue
		}
		raw, err := os.ReadFile(pkgJSON)
		if err != nil {
			continue
		}
		var meta struct {
			Version string `json:"version"`
		}
		if json.Unmarshal(raw, &meta) == nil && meta.Version != "" {
			if v := ParseVersion(" " + meta.Version); v != "" {
				return v
			}
		}
	}
	return ""
}

func npmSupportsAllowScripts(ctx context.Context, npmBin, pathFirst string) bool {
	cmd := procutil.CommandContextTree(ctx, npmBin, "--version")
	cmd.Env = procutil.WithNonInteractiveProbeEnv(prependPathEnv(os.Environ(), pathFirst))
	out, err := cmd.Output()
	if err != nil {
		return false
	}
	v := ParseVersion(string(out))
	majorStr, _, _ := strings.Cut(v, ".")
	major, err := strconv.Atoi(majorStr)
	return err == nil && major >= 12
}
