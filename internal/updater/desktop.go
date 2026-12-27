package updater

import (
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"path"
	"path/filepath"
	"runtime"
	"strings"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
)

const (
	MacAppName          = "Clowder AI.app"
	DesktopKindMacApp   = "macos-app"
	DesktopKindWinDir   = "windows-dir"
	DesktopKindLinuxBin = "linux-bin"
)

// DesktopInstall describes a locally installed Clowder AI desktop application.
type DesktopInstall struct {
	Kind       string // DesktopKindMacApp | DesktopKindWinDir | DesktopKindLinuxBin
	Path       string // .app bundle path on macOS, or clowder-desktop(.exe) path on Windows/Linux
	CLIBinPath string // Companion clowder(.exe) path bundled with the desktop app
}

// DesktopReleaseOptions configures updating a desktop installation from GitHub Releases
// or a custom plugin update source.
type DesktopReleaseOptions struct {
	Install        *DesktopInstall
	CurrentVersion string
	TargetVersion  string            // empty for latest in Channel
	Channel        ReleaseChannel    // stable (default) | beta
	Release        *Release          // optional pre-fetched release payload to avoid duplicate API calls
	DownloadAsset  AssetDownloadFunc // optional custom asset downloader (plugin update source)
	Repo           string
	APIBase        string
	GOOS           string
	GOARCH         string
	Force          bool
	Context        context.Context
	StartedAt      time.Time
	OnProgress     func(UpdateProgress)
	Out            io.Writer
}

// DesktopSourceOptions configures building and replacing a desktop installation from local source.
type DesktopSourceOptions struct {
	Install    *DesktopInstall
	RepoRoot   string
	CLIBinPath string // already-built clowder CLI binary to bundle inside the desktop app
	Version    string
	Commit     string
	BuildDate  string
	Out        io.Writer
}

// DesktopAssetName returns the GitHub Release archive/DMG filename for the desktop app.
func DesktopAssetName(tag, goos, goarch string) string {
	switch goos {
	case "darwin":
		return fmt.Sprintf("Clowder-AI_%s_darwin_%s.dmg", tag, goarch)
	case "windows":
		return fmt.Sprintf("Clowder-AI_%s_windows_%s.zip", tag, goarch)
	default:
		return fmt.Sprintf("Clowder-AI_%s_%s_%s.tar.gz", tag, goos, goarch)
	}
}

func macAppInstall(appPath string) *DesktopInstall {
	return &DesktopInstall{
		Kind:       DesktopKindMacApp,
		Path:       appPath,
		CLIBinPath: filepath.Join(appPath, "Contents", "Resources", "bin", "clowder"),
	}
}

func dirDesktopInstall(kind, exePath, cliName string) *DesktopInstall {
	return &DesktopInstall{
		Kind:       kind,
		Path:       exePath,
		CLIBinPath: filepath.Join(filepath.Dir(exePath), cliName),
	}
}

// DetectCurrentDesktopInstall detects the desktop installation owning the current
// running executable (used inside cmd/clowder-desktop).
func DetectCurrentDesktopInstall() (*DesktopInstall, bool) {
	exe, err := os.Executable()
	if err != nil || exe == "" {
		return nil, false
	}
	if resolved, err := procutil.EvalPath(exe); err == nil && resolved != "" {
		exe = resolved
	}
	return desktopInstallFromExecutable(exe, runtime.GOOS)
}

func desktopInstallFromExecutable(exe, goos string) (*DesktopInstall, bool) {
	switch goos {
	case "darwin":
		clean := path.Clean(strings.ReplaceAll(exe, `\`, "/"))
		// Inside <path>/Clowder AI.app/Contents/MacOS/clowder-desktop
		const marker = ".app/Contents/MacOS/"
		if idx := strings.Index(clean, marker); idx >= 0 {
			appPath := clean[:idx+len(".app")]
			return &DesktopInstall{
				Kind:       DesktopKindMacApp,
				Path:       appPath,
				CLIBinPath: path.Join(appPath, "Contents", "Resources", "bin", "clowder"),
			}, true
		}
		return nil, false
	case "windows":
		clean := filepath.Clean(exe)
		base := clean
		dir := ""
		if idx := strings.LastIndexAny(clean, `/\`); idx >= 0 {
			base = clean[idx+1:]
			dir = clean[:idx]
		}
		if strings.EqualFold(base, "clowder-desktop.exe") {
			cliPath := "clowder.exe"
			if dir != "" {
				sep := `\`
				if !strings.Contains(dir, `\`) && strings.Contains(dir, "/") {
					sep = "/"
				}
				cliPath = dir + sep + "clowder.exe"
			}
			return &DesktopInstall{
				Kind:       DesktopKindWinDir,
				Path:       clean,
				CLIBinPath: cliPath,
			}, true
		}
		return nil, false
	default:
		clean := path.Clean(strings.ReplaceAll(exe, `\`, "/"))
		if path.Base(clean) == "clowder-desktop" {
			return &DesktopInstall{
				Kind:       DesktopKindLinuxBin,
				Path:       clean,
				CLIBinPath: path.Join(path.Dir(clean), "clowder"),
			}, true
		}
		return nil, false
	}
}

// DetectDesktopInstall locates an installed desktop app on this machine.
// If explicitPath is non-empty, it constructs a DesktopInstall targeting that path
// (even if it does not yet exist, allowing initial installation).
func DetectDesktopInstall(explicitPath string) (*DesktopInstall, bool) {
	if p := strings.TrimSpace(explicitPath); p != "" {
		if abs, err := filepath.Abs(p); err == nil {
			p = abs
		}
		switch runtime.GOOS {
		case "darwin":
			if !strings.HasSuffix(p, ".app") {
				p = filepath.Join(p, MacAppName)
			}
			return macAppInstall(p), true
		case "windows":
			if !strings.HasSuffix(strings.ToLower(p), ".exe") {
				p = filepath.Join(p, "clowder-desktop.exe")
			}
			return dirDesktopInstall(DesktopKindWinDir, p, "clowder.exe"), true
		default:
			if fi, err := os.Stat(p); err == nil && fi.IsDir() {
				p = filepath.Join(p, "clowder-desktop")
			}
			return dirDesktopInstall(DesktopKindLinuxBin, p, "clowder"), true
		}
	}

	makeInstall, wantDir, candidates := defaultDesktopCandidates()
	for _, c := range candidates {
		if fi, err := os.Stat(c); err == nil && fi.IsDir() == wantDir {
			return makeInstall(c), true
		}
	}
	return nil, false
}

func defaultDesktopCandidates() (makeInstall func(string) *DesktopInstall, wantDir bool, candidates []string) {
	home, _ := os.UserHomeDir()
	switch runtime.GOOS {
	case "darwin":
		candidates = []string{filepath.Join("/Applications", MacAppName)}
		if home != "" {
			candidates = append(candidates, filepath.Join(home, "Applications", MacAppName))
		}
		return macAppInstall, true, candidates
	case "windows":
		if localAppData := strings.TrimSpace(os.Getenv("LOCALAPPDATA")); localAppData != "" {
			candidates = []string{
				filepath.Join(localAppData, "Programs", "ClowderAI", "clowder-desktop.exe"),
				filepath.Join(localAppData, "Programs", "Clowder AI", "clowder-desktop.exe"),
			}
		}
		return func(p string) *DesktopInstall { return dirDesktopInstall(DesktopKindWinDir, p, "clowder.exe") }, false, candidates
	default:
		if home != "" {
			candidates = append(candidates, filepath.Join(home, ".local", "bin", "clowder-desktop"))
		}
		candidates = append(candidates, "/usr/local/bin/clowder-desktop")
		return func(p string) *DesktopInstall { return dirDesktopInstall(DesktopKindLinuxBin, p, "clowder") }, false, candidates
	}
}

// BuildAndInstallDesktopFromSource compiles cmd/clowder-desktop from repoRoot
// (assuming internal/server/webdist is already up to date) and atomically replaces
// the target desktop installation.
func BuildAndInstallDesktopFromSource(opts DesktopSourceOptions) error {
	if opts.Install == nil {
		return errors.New("desktop install target is nil")
	}
	var buildFn func(DesktopSourceOptions, string, string, string) error
	switch opts.Install.Kind {
	case DesktopKindMacApp:
		buildFn = buildMacDesktopFromSource
	case DesktopKindWinDir:
		buildFn = buildWinDesktopFromSource
	case DesktopKindLinuxBin:
		buildFn = buildLinuxDesktopFromSource
	default:
		return fmt.Errorf("unsupported desktop install kind: %s", opts.Install.Kind)
	}

	tmpDir, err := os.MkdirTemp("", "clowder-desktop-src-*")
	if err != nil {
		return err
	}
	defer procutil.RemoveAll(tmpDir)

	ver, ldflags := resolveDesktopBuildLDFlags(opts)
	if opts.Out != nil {
		fmt.Fprintf(opts.Out, "正在从源码构建桌面版（%s）...\n", opts.Install.Path)
	}
	if err := buildFn(opts, tmpDir, ver, ldflags); err != nil {
		return err
	}
	if opts.Out != nil {
		fmt.Fprintf(opts.Out, "已同步更新桌面版至 %s（%s）\n", ver, opts.Install.Path)
	}
	return nil
}

func resolveDesktopBuildLDFlags(opts DesktopSourceOptions) (ver, ldflags string) {
	ver = strings.TrimSpace(opts.Version)
	if ver == "" {
		ver = "dev"
	}
	commit := strings.TrimSpace(opts.Commit)
	if commit == "" {
		commit = "none"
	}
	buildDate := strings.TrimSpace(opts.BuildDate)
	if buildDate == "" {
		buildDate = time.Now().UTC().Format("2006-01-02T15:04:05Z")
	}
	ldflags = fmt.Sprintf("-s -w -X main.version=%s -X main.commit=%s -X main.buildDate=%s", ver, commit, buildDate)
	return ver, ldflags
}

func buildMacDesktopFromSource(opts DesktopSourceOptions, tmpDir, ver, ldflags string) error {
	desktopBin := filepath.Join(tmpDir, "clowder-desktop")
	cmd := procutil.Command("go", "build", "-tags", "production", "-trimpath", "-ldflags", ldflags, "-o", desktopBin, "./cmd/clowder-desktop")
	cmd.Dir = opts.RepoRoot
	cmd.Env = append(os.Environ(),
		"MACOSX_DEPLOYMENT_TARGET=13.0",
		"CGO_CFLAGS=-mmacosx-version-min=13.0",
		"CGO_LDFLAGS=-mmacosx-version-min=13.0",
	)
	cmd.Stdout = opts.Out
	cmd.Stderr = opts.Out
	if err := cmd.Run(); err != nil {
		return fmt.Errorf("构建桌面版二进制失败: %w", err)
	}

	stagedApp := filepath.Join(tmpDir, MacAppName)
	if err := assembleMacAppBundle(stagedApp, opts.RepoRoot, desktopBin, opts.CLIBinPath, ver, opts.Out); err != nil {
		return err
	}
	if err := ReplaceMacAppBundleAtomic(opts.Install.Path, stagedApp); err != nil {
		return fmt.Errorf("替换 %s 失败: %w", opts.Install.Path, err)
	}
	return nil
}

func buildLinuxDesktopFromSource(opts DesktopSourceOptions, tmpDir, ver, ldflags string) error {
	desktopBin := filepath.Join(tmpDir, "clowder-desktop")
	cmd := procutil.Command("go", "build", "-tags", "production", "-trimpath", "-ldflags", ldflags, "-o", desktopBin, "./cmd/clowder-desktop")
	cmd.Dir = opts.RepoRoot
	cmd.Stdout = opts.Out
	cmd.Stderr = opts.Out
	if err := cmd.Run(); err != nil {
		// Fall back to purego build if GTK4 development headers are not installed locally.
		cmd2 := procutil.Command("go", "build", "-tags", "production,purego", "-trimpath", "-ldflags", ldflags, "-o", desktopBin, "./cmd/clowder-desktop")
		cmd2.Dir = opts.RepoRoot
		cmd2.Env = append(os.Environ(), "CGO_ENABLED=0")
		cmd2.Stdout = opts.Out
		cmd2.Stderr = opts.Out
		if err2 := cmd2.Run(); err2 != nil {
			return fmt.Errorf("构建 Linux 桌面版失败: %w", err)
		}
	}
	if err := ReplaceFileAtomic(opts.Install.Path, desktopBin); err != nil {
		return fmt.Errorf("替换 %s 失败（若需权限请检查目录写权限）: %w", opts.Install.Path, err)
	}
	if opts.CLIBinPath != "" && opts.Install.CLIBinPath != "" && !sameAbsPath(opts.CLIBinPath, opts.Install.CLIBinPath) {
		if err := ReplaceFileAtomic(opts.Install.CLIBinPath, opts.CLIBinPath); err != nil {
			return fmt.Errorf("同步更新同目录 CLI %s 失败: %w", opts.Install.CLIBinPath, err)
		}
	}
	return nil
}

func assembleMacAppBundle(appPath, repoRoot, desktopBin, cliBin, ver string, out io.Writer) error {
	macOSDir := filepath.Join(appPath, "Contents", "MacOS")
	resBinDir := filepath.Join(appPath, "Contents", "Resources", "bin")
	if err := os.MkdirAll(macOSDir, 0o755); err != nil {
		return err
	}
	if err := os.MkdirAll(resBinDir, 0o755); err != nil {
		return err
	}

	plistTmpl, err := os.ReadFile(filepath.Join(repoRoot, "build", "desktop", "darwin", "Info.plist"))
	if err != nil {
		return fmt.Errorf("read Info.plist template: %w", err)
	}
	appVer := ExtractNumericVersion(ver)
	plistContent := strings.ReplaceAll(string(plistTmpl), "__VERSION__", appVer)
	if err := os.WriteFile(filepath.Join(appPath, "Contents", "Info.plist"), []byte(plistContent), 0o644); err != nil {
		return err
	}

	iconSrc := filepath.Join(repoRoot, "build", "desktop", "darwin", "icons.icns")
	if err := copySingleFile(iconSrc, filepath.Join(appPath, "Contents", "Resources", "icons.icns"), 0o644); err != nil {
		return fmt.Errorf("copy icons.icns: %w", err)
	}
	if err := copySingleFile(desktopBin, filepath.Join(macOSDir, "clowder-desktop"), 0o755); err != nil {
		return fmt.Errorf("copy clowder-desktop: %w", err)
	}
	if strings.TrimSpace(cliBin) != "" {
		if err := copySingleFile(cliBin, filepath.Join(resBinDir, "clowder"), 0o755); err != nil {
			return fmt.Errorf("copy companion clowder cli: %w", err)
		}
	}

	return SignMacAppBundle(appPath, out)
}

func absOrRaw(p string) string {
	p = strings.TrimSpace(p)
	if p == "" {
		return ""
	}
	if a, err := filepath.Abs(p); err == nil {
		return a
	}
	return p
}

func sameAbsPath(a, b string) bool {
	return procutil.SamePath(absOrRaw(a), absOrRaw(b))
}
