package updater

import (
	"archive/tar"
	"archive/zip"
	"compress/gzip"
	"context"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"os/exec"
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
		abs, err := filepath.Abs(p)
		if err == nil {
			p = abs
		}
		switch runtime.GOOS {
		case "darwin":
			if !strings.HasSuffix(p, ".app") {
				p = filepath.Join(p, MacAppName)
			}
			return &DesktopInstall{
				Kind:       DesktopKindMacApp,
				Path:       p,
				CLIBinPath: filepath.Join(p, "Contents", "Resources", "bin", "clowder"),
			}, true
		case "windows":
			if !strings.HasSuffix(strings.ToLower(p), ".exe") {
				p = filepath.Join(p, "clowder-desktop.exe")
			}
			return &DesktopInstall{
				Kind:       DesktopKindWinDir,
				Path:       p,
				CLIBinPath: filepath.Join(filepath.Dir(p), "clowder.exe"),
			}, true
		default:
			if fi, err := os.Stat(p); err == nil && fi.IsDir() {
				p = filepath.Join(p, "clowder-desktop")
			}
			return &DesktopInstall{
				Kind:       DesktopKindLinuxBin,
				Path:       p,
				CLIBinPath: filepath.Join(filepath.Dir(p), "clowder"),
			}, true
		}
	}

	home, _ := os.UserHomeDir()
	switch runtime.GOOS {
	case "darwin":
		candidates := []string{
			filepath.Join("/Applications", MacAppName),
		}
		if home != "" {
			candidates = append(candidates, filepath.Join(home, "Applications", MacAppName))
		}
		for _, c := range candidates {
			if fi, err := os.Stat(c); err == nil && fi.IsDir() {
				return &DesktopInstall{
					Kind:       DesktopKindMacApp,
					Path:       c,
					CLIBinPath: filepath.Join(c, "Contents", "Resources", "bin", "clowder"),
				}, true
			}
		}
	case "windows":
		localAppData := strings.TrimSpace(os.Getenv("LOCALAPPDATA"))
		var candidates []string
		if localAppData != "" {
			candidates = append(candidates,
				filepath.Join(localAppData, "Programs", "ClowderAI", "clowder-desktop.exe"),
				filepath.Join(localAppData, "Programs", "Clowder AI", "clowder-desktop.exe"),
			)
		}
		for _, c := range candidates {
			if fi, err := os.Stat(c); err == nil && !fi.IsDir() {
				return &DesktopInstall{
					Kind:       DesktopKindWinDir,
					Path:       c,
					CLIBinPath: filepath.Join(filepath.Dir(c), "clowder.exe"),
				}, true
			}
		}
	default:
		var candidates []string
		if home != "" {
			candidates = append(candidates, filepath.Join(home, ".local", "bin", "clowder-desktop"))
		}
		candidates = append(candidates, "/usr/local/bin/clowder-desktop")
		for _, c := range candidates {
			if fi, err := os.Stat(c); err == nil && !fi.IsDir() {
				return &DesktopInstall{
					Kind:       DesktopKindLinuxBin,
					Path:       c,
					CLIBinPath: filepath.Join(filepath.Dir(c), "clowder"),
				}, true
			}
		}
	}
	return nil, false
}

// BuildAndInstallDesktopFromSource compiles cmd/clowder-desktop from repoRoot
// (assuming internal/server/webdist is already up to date) and atomically replaces
// the target desktop installation.
func BuildAndInstallDesktopFromSource(opts DesktopSourceOptions) error {
	if opts.Install == nil {
		return errors.New("desktop install target is nil")
	}
	tmpDir, err := os.MkdirTemp("", "clowder-desktop-src-*")
	if err != nil {
		return err
	}
	defer procutil.RemoveAll(tmpDir)

	ver, ldflags := resolveDesktopBuildLDFlags(opts)
	switch opts.Install.Kind {
	case DesktopKindMacApp:
		return buildMacDesktopFromSource(opts, tmpDir, ver, ldflags)
	case DesktopKindWinDir:
		return buildWinDesktopFromSource(opts, tmpDir, ver, ldflags)
	case DesktopKindLinuxBin:
		return buildLinuxDesktopFromSource(opts, tmpDir, ver, ldflags)
	default:
		return fmt.Errorf("unsupported desktop install kind: %s", opts.Install.Kind)
	}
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
	if opts.Out != nil {
		fmt.Fprintf(opts.Out, "正在从源码构建桌面版（%s）...\n", opts.Install.Path)
	}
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
	if opts.Out != nil {
		fmt.Fprintf(opts.Out, "已同步更新桌面版至 %s（%s）\n", ver, opts.Install.Path)
	}
	return nil
}

func buildLinuxDesktopFromSource(opts DesktopSourceOptions, tmpDir, ver, ldflags string) error {
	if opts.Out != nil {
		fmt.Fprintf(opts.Out, "正在从源码构建桌面版（%s）...\n", opts.Install.Path)
	}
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
	if opts.CLIBinPath != "" && opts.Install.CLIBinPath != "" && !sameCleanPath(opts.CLIBinPath, opts.Install.CLIBinPath) {
		if err := ReplaceFileAtomic(opts.Install.CLIBinPath, opts.CLIBinPath); err != nil {
			return fmt.Errorf("同步更新同目录 CLI %s 失败: %w", opts.Install.CLIBinPath, err)
		}
	}
	if opts.Out != nil {
		fmt.Fprintf(opts.Out, "已同步更新桌面版至 %s（%s）\n", ver, opts.Install.Path)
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

func installMacAppFromDMG(dmgPath, targetAppPath string, out io.Writer) error {
	mountDir, err := os.MkdirTemp("", "clowder-dmg-mount-*")
	if err != nil {
		return err
	}
	defer procutil.RemoveAll(mountDir)

	if out, err := exec.Command("hdiutil", "attach", "-nobrowse", "-readonly", "-mountpoint", mountDir, dmgPath).CombinedOutput(); err != nil {
		return fmt.Errorf("挂载 DMG 失败: %w (%s)", err, strings.TrimSpace(string(out)))
	}
	defer func() {
		_ = exec.Command("hdiutil", "detach", "-force", mountDir).Run()
	}()

	mountedApp := filepath.Join(mountDir, MacAppName)
	if fi, err := os.Stat(mountedApp); err != nil || !fi.IsDir() {
		// Search top-level entries for any .app bundle.
		entries, _ := os.ReadDir(mountDir)
		mountedApp = ""
		for _, e := range entries {
			if e.IsDir() && strings.HasSuffix(e.Name(), ".app") {
				mountedApp = filepath.Join(mountDir, e.Name())
				break
			}
		}
		if mountedApp == "" {
			return errors.New("DMG 中未找到 Clowder AI.app")
		}
	}
	return replaceMacAppBundleAtomic(targetAppPath, mountedApp, true, out)
}

func installDesktopFromZip(zipPath string, install *DesktopInstall) error {
	zr, err := zip.OpenReader(zipPath)
	if err != nil {
		return err
	}
	defer zr.Close()

	tmpDir, err := os.MkdirTemp("", "clowder-zip-extract-*")
	if err != nil {
		return err
	}
	defer procutil.RemoveAll(tmpDir)

	var desktopExtracted, cliExtracted string
	for _, f := range zr.File {
		if f.FileInfo().IsDir() {
			continue
		}
		base := filepath.Base(f.Name)
		switch {
		case strings.EqualFold(base, "clowder-desktop.exe") || base == "clowder-desktop":
			dst := filepath.Join(tmpDir, base)
			if err := extractZipEntry(f, dst); err != nil {
				return err
			}
			desktopExtracted = dst
		case strings.EqualFold(base, "clowder.exe") || base == "clowder":
			dst := filepath.Join(tmpDir, base)
			if err := extractZipEntry(f, dst); err != nil {
				return err
			}
			cliExtracted = dst
		}
	}
	if desktopExtracted == "" {
		return errors.New("压缩包中未找到 clowder-desktop 可执行文件")
	}
	items := []fileReplace{{target: install.Path, src: desktopExtracted}}
	if cliExtracted != "" && install.CLIBinPath != "" {
		items = append(items, fileReplace{target: install.CLIBinPath, src: cliExtracted})
	}
	if err := replaceFilesAtomic(items); err != nil {
		return err
	}
	notifyWindowsShellIconUpdated(install.Path)
	return nil
}

func installDesktopFromTarGz(archivePath string, install *DesktopInstall) error {
	f, err := os.Open(archivePath)
	if err != nil {
		return err
	}
	defer f.Close()
	gz, err := gzip.NewReader(f)
	if err != nil {
		return err
	}
	defer gz.Close()

	tmpDir, err := os.MkdirTemp("", "clowder-tar-extract-*")
	if err != nil {
		return err
	}
	defer procutil.RemoveAll(tmpDir)

	tr := tar.NewReader(gz)
	var desktopExtracted, cliExtracted string
	for {
		hdr, err := tr.Next()
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			return err
		}
		if hdr.Typeflag != tar.TypeReg {
			continue
		}
		base := filepath.Base(hdr.Name)
		switch base {
		case "clowder-desktop":
			dst := filepath.Join(tmpDir, base)
			if err := writeStreamToFile(tr, dst, 0o755); err != nil {
				return err
			}
			desktopExtracted = dst
		case "clowder":
			dst := filepath.Join(tmpDir, base)
			if err := writeStreamToFile(tr, dst, 0o755); err != nil {
				return err
			}
			cliExtracted = dst
		}
	}
	if desktopExtracted == "" {
		return errors.New("压缩包中未找到 clowder-desktop 可执行文件")
	}
	items := []fileReplace{{target: install.Path, src: desktopExtracted}}
	if cliExtracted != "" && install.CLIBinPath != "" {
		items = append(items, fileReplace{target: install.CLIBinPath, src: cliExtracted})
	}
	return replaceFilesAtomic(items)
}

// ReplaceMacAppBundleAtomic copies newAppPath onto the same filesystem as targetAppPath,
// swaps it into place with rollback protection, and safely retires the previous bundle
// (keeping it in `.clowder-old/` while a running instance still executes from it so macOS
// syspolicyd does not block child processes during hot handover).
func ReplaceMacAppBundleAtomic(targetAppPath, newAppPath string) error {
	return replaceMacAppBundleAtomic(targetAppPath, newAppPath, false, nil)
}

func replaceMacAppBundleAtomic(targetAppPath, newAppPath string, resignAdHoc bool, out io.Writer) error {
	parent := filepath.Dir(targetAppPath)
	if err := os.MkdirAll(parent, 0o755); err != nil {
		return err
	}
	suffix := fmt.Sprintf("%d", time.Now().UnixNano())
	stagedNew := filepath.Join(parent, ".clowder-app-new-"+suffix+".app")
	cleanupNew := true
	defer func() {
		if cleanupNew {
			_ = procutil.RemoveAll(stagedNew)
		}
	}()

	if err := copyDirPreserve(newAppPath, stagedNew); err != nil {
		return fmt.Errorf("stage app bundle: %w", err)
	}
	if runtime.GOOS == "darwin" {
		_ = exec.Command("xattr", "-cr", stagedNew).Run()
		if resignAdHoc {
			if err := MaybeResignAdHocMacAppBundle(stagedNew, out); err != nil {
				return fmt.Errorf("resign staged app bundle: %w", err)
			}
		}
	}

	var retiredOld string
	if _, err := os.Stat(targetAppPath); err == nil {
		if runtime.GOOS == "darwin" {
			retiredOld, err = RetireMacAppBundle(targetAppPath)
			if err != nil {
				return fmt.Errorf("retire previous app aside: %w", err)
			}
		} else {
			stagedOld := filepath.Join(parent, ".clowder-app-old-"+suffix+".app")
			if err := procutil.RenameWithRetry(targetAppPath, stagedOld); err != nil {
				return fmt.Errorf("move previous app aside: %w", err)
			}
			retiredOld = stagedOld
		}
	}

	if err := procutil.RenameWithRetry(stagedNew, targetAppPath); err != nil {
		if retiredOld != "" {
			_ = procutil.RenameWithRetry(retiredOld, targetAppPath)
			_ = procutil.Remove(filepath.Dir(retiredOld)) // succeeds only when slot dir is empty
		}
		return fmt.Errorf("install new app bundle: %w", err)
	}
	cleanupNew = false
	if retiredOld != "" {
		if runtime.GOOS == "darwin" {
			// Immediately deletes retiredOld if nothing runs from it; otherwise keeps it
			// until the draining old desktop exits.
			RemoveRetiredMacApps(targetAppPath)
		} else {
			_ = procutil.RemoveAll(retiredOld)
		}
	}
	return nil
}

// ReplaceFileAtomic writes newFilePath to a fresh inode in targetPath's directory
// and renames it atomically (handling Windows running .exe via `.clowder-old/`
// retirement and transient lock retry).
func ReplaceFileAtomic(targetPath, newFilePath string) error {
	return replaceFilesAtomic([]fileReplace{{target: targetPath, src: newFilePath}})
}

type fileReplace struct {
	target string
	src    string
}

// replaceFilesAtomic stages every new file first and, on Windows, retires all old
// targets before committing any of them, so a lock on the second binary never leaves
// the first one partially updated.
func replaceFilesAtomic(items []fileReplace) error {
	if runtime.GOOS == "windows" {
		return replaceFilesWindows(items)
	}
	for _, it := range items {
		tmpPath, err := stageReplacement(it.target, it.src)
		if err != nil {
			return err
		}
		if err := procutil.RenameWithRetry(tmpPath, it.target); err != nil {
			_ = procutil.Remove(tmpPath)
			return err
		}
	}
	return nil
}

func replaceTargets(items []fileReplace) []string {
	targets := make([]string, 0, len(items))
	for _, it := range items {
		targets = append(targets, it.target)
	}
	return targets
}

func replaceFilesWindows(items []fileReplace) error {
	if err := EnsureWindowsInstallIntegrity(replaceTargets(items)...); err != nil {
		return err
	}
	staged := make([]string, len(items))
	retired := make([]string, len(items))
	cleanupStaged := func() {
		for _, p := range staged {
			_ = procutil.Remove(p)
		}
	}
	rollback := func(installed int) error {
		var errs []error
		for i, it := range items {
			if retired[i] != "" {
				if err := procutil.RenameWithRetry(retired[i], it.target); err != nil {
					errs = append(errs, fmt.Errorf("恢复旧文件 %s 失败（旧文件仍保留在 %s）: %w", it.target, retired[i], err))
				}
			} else if i < installed {
				if err := procutil.Remove(it.target); err != nil && !errors.Is(err, os.ErrNotExist) {
					errs = append(errs, fmt.Errorf("回滚新文件 %s 失败: %w", it.target, err))
				}
			}
			_ = procutil.Remove(filepath.Join(filepath.Dir(it.target), retiredDirName))
		}
		return errors.Join(errs...)
	}
	fail := func(target string, err error, installed int) error {
		restoreErr := rollback(installed)
		cleanupStaged()
		return replaceFailureError(target, err, restoreErr)
	}
	for i, it := range items {
		CleanRetiredWindowsFiles(filepath.Dir(it.target), filepath.Base(it.target))
		tmp, err := stageReplacement(it.target, it.src)
		if err != nil {
			cleanupStaged()
			return err
		}
		staged[i] = tmp
	}
	for i, it := range items {
		if _, err := os.Stat(it.target); err != nil {
			if errors.Is(err, os.ErrNotExist) {
				continue
			}
			return fail(it.target, err, 0)
		}
		retiredPath, err := retireWindowsBinary(it.target)
		if err != nil {
			return fail(it.target, err, 0)
		}
		retired[i] = retiredPath
	}
	for i, it := range items {
		if err := procutil.RenameWithRetry(staged[i], it.target); err != nil {
			return fail(it.target, err, i)
		}
	}
	if err := EnsureWindowsInstallIntegrity(replaceTargets(items)...); err != nil {
		return err
	}
	for i, it := range items {
		if retired[i] != "" {
			_ = procutil.Remove(retired[i])
			_ = procutil.Remove(filepath.Join(filepath.Dir(it.target), retiredDirName))
		}
	}
	return nil
}

func replaceFailureError(targetPath string, cause, restoreErr error) error {
	wrapped := fmt.Errorf("替换 %s 失败：文件可能正被运行中的程序或安全软件占用，请关闭占用该文件的程序后重试（原始错误: %w）", targetPath, cause)
	if restoreErr == nil {
		return wrapped
	}
	return fmt.Errorf("%w；恢复旧文件失败: %w", wrapped, restoreErr)
}

func stageReplacement(targetPath, newFilePath string) (string, error) {
	dir := filepath.Dir(targetPath)
	if err := os.MkdirAll(dir, 0o755); err != nil {
		if os.IsPermission(err) {
			return "", fmt.Errorf("目录 %s 无写入权限（若安装在 Program Files 等系统目录，请以管理员身份运行或迁至用户目录）: %w", dir, err)
		}
		return "", err
	}
	src, err := os.Open(newFilePath)
	if err != nil {
		return "", err
	}
	defer src.Close()

	tmp, err := os.CreateTemp(dir, ".clowder-update-*")
	if err != nil {
		if os.IsPermission(err) {
			return "", fmt.Errorf("目录 %s 无写入权限（若安装在 Program Files 等系统目录，请以管理员身份运行或迁至用户目录）: %w", dir, err)
		}
		return "", err
	}
	tmpPath := tmp.Name()
	fail := func(err error) (string, error) {
		_ = tmp.Close()
		_ = procutil.Remove(tmpPath)
		return "", err
	}
	if _, err := io.Copy(tmp, src); err != nil {
		return fail(err)
	}
	if err := tmp.Chmod(0o755); err != nil {
		return fail(err)
	}
	if err := tmp.Sync(); err != nil {
		return fail(err)
	}
	if err := tmp.Close(); err != nil {
		_ = procutil.Remove(tmpPath)
		return "", err
	}
	return tmpPath, nil
}

var (
	desktopRunningFn      = isDesktopRunningOS
	desktopGracefulQuitFn = gracefulQuitDesktopOS
	desktopTermFn         = termDesktopOS
	desktopKillFn         = killDesktopOS
	desktopLaunchFn       = launchDesktopAppOS
	desktopPollInterval   = 150 * time.Millisecond
	desktopGracefulWait   = 3 * time.Second
	desktopTermWait       = 3 * time.Second
	desktopKillWait       = 1500 * time.Millisecond
	desktopStartWait      = 3 * time.Second
)

// IsDesktopRunning reports whether a clowder-desktop process appears to be running.
func IsDesktopRunning() bool {
	return desktopRunningFn()
}

func isDesktopRunningOS() bool {
	switch runtime.GOOS {
	case "darwin", "linux":
		return exec.Command("pgrep", "-x", "clowder-desktop").Run() == nil
	case "windows":
		cmd := exec.Command("tasklist", "/FI", "IMAGENAME eq clowder-desktop.exe")
		procutil.HideWindow(cmd)
		out, err := cmd.Output()
		return err == nil && strings.Contains(strings.ToLower(string(out)), "clowder-desktop.exe")
	default:
		return false
	}
}

func gracefulQuitDesktopOS() {
	if runtime.GOOS == "darwin" {
		_ = exec.Command("osascript", "-e", `tell application "Clowder AI" to quit`).Run()
	}
}

func termDesktopOS() {
	switch runtime.GOOS {
	case "darwin", "linux":
		_ = exec.Command("pkill", "-TERM", "-x", "clowder-desktop").Run()
	case "windows":
		cmd := exec.Command("taskkill", "/T", "/IM", "clowder-desktop.exe")
		procutil.HideWindow(cmd)
		_ = cmd.Run()
	}
}

func killDesktopOS() {
	switch runtime.GOOS {
	case "darwin", "linux":
		_ = exec.Command("pkill", "-KILL", "-x", "clowder-desktop").Run()
	case "windows":
		cmd := exec.Command("taskkill", "/F", "/T", "/IM", "clowder-desktop.exe")
		procutil.HideWindow(cmd)
		_ = cmd.Run()
	}
}

func waitDesktopState(wantRunning bool, timeout time.Duration) bool {
	if desktopRunningFn() == wantRunning {
		return true
	}
	interval := desktopPollInterval
	if interval <= 0 {
		interval = 10 * time.Millisecond
	}
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		time.Sleep(interval)
		if desktopRunningFn() == wantRunning {
			return true
		}
	}
	return desktopRunningFn() == wantRunning
}

// StopRunningDesktop stops any running clowder-desktop process and waits until it
// has fully exited (escalating from graceful quit -> SIGTERM -> SIGKILL) so a
// subsequent relaunch never races with the outgoing process's single-instance lock
// or macOS LaunchServices registration.
func StopRunningDesktop() {
	if !desktopRunningFn() {
		return
	}
	desktopGracefulQuitFn()
	if waitDesktopState(false, desktopGracefulWait) {
		return
	}
	desktopTermFn()
	if waitDesktopState(false, desktopTermWait) {
		return
	}
	desktopKillFn()
	_ = waitDesktopState(false, desktopKillWait)
}

// RestartDesktopApp stops any running thin desktop shell cleanly, launches the
// installed desktop app, and verifies that it actually came up (retrying once if
// the OS launcher swallowed the first open during process teardown).
func RestartDesktopApp(install *DesktopInstall) error {
	if install == nil {
		return errors.New("desktop install target is nil")
	}
	StopRunningDesktop()
	var lastErr error
	for attempt := 0; attempt < 2; attempt++ {
		if err := desktopLaunchFn(install); err != nil {
			lastErr = err
			continue
		}
		if waitDesktopState(true, desktopStartWait) {
			return nil
		}
		lastErr = errors.New("桌面端进程未能保持运行")
	}
	return lastErr
}

// ScheduleDesktopRelaunch starts a detached helper that waits for the current
// desktop instance to exit and release its single-instance lock, then launches
// the updated desktop app.
func ScheduleDesktopRelaunch(install *DesktopInstall, delay time.Duration) error {
	if install == nil {
		return errors.New("desktop install target is nil")
	}
	sec := int(delay / time.Second)
	if sec < 1 {
		sec = 1
	}
	switch install.Kind {
	case DesktopKindMacApp:
		script := fmt.Sprintf("sleep %d; i=0; while pgrep -x clowder-desktop >/dev/null 2>&1 && [ $i -lt 40 ]; do sleep 0.25; i=$((i+1)); done; app=$1; shift; open -a \"$app\" --args \"$@\"", sec)
		cmd := exec.Command("/bin/sh", append([]string{"-c", script, "relaunch", install.Path}, os.Args[1:]...)...)
		if err := cmd.Start(); err != nil {
			return err
		}
		_ = cmd.Process.Release()
		return nil
	case DesktopKindWinDir:
		_ = EnsureWindowsInstallIntegrity(install.Path, install.CLIBinPath)
		backupPath := LatestRetiredWindowsBinary(install.Path)
		script := WindowsRelaunchScriptWithArgs(os.Getpid(), sec, install.Path, backupPath, os.Args[1:])
		cmd := exec.Command(resolveWindowsPowerShell(), "-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command", script)
		procutil.HideWindow(cmd)
		if err := cmd.Start(); err != nil {
			return err
		}
		_ = cmd.Process.Release()
		return nil
	default:
		script := fmt.Sprintf("sleep %d; i=0; while pgrep -x clowder-desktop >/dev/null 2>&1 && [ $i -lt 40 ]; do sleep 0.25; i=$((i+1)); done; \"$@\" >/dev/null 2>&1 &", sec)
		cmd := exec.Command("/bin/sh", append([]string{"-c", script, "relaunch", install.Path}, os.Args[1:]...)...)
		if err := cmd.Start(); err != nil {
			return err
		}
		_ = cmd.Process.Release()
		return nil
	}
}

func resolveWindowsPowerShell() string {
	if sysRoot := strings.TrimSpace(os.Getenv("SystemRoot")); sysRoot != "" {
		candidate := filepath.Join(sysRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe")
		if fi, err := os.Stat(candidate); err == nil && !fi.IsDir() {
			return candidate
		}
	}
	if p, err := exec.LookPath("powershell.exe"); err == nil && p != "" {
		return p
	}
	return "powershell"
}

// windowsRelaunchScript builds a PowerShell script that waits for the outgoing
// desktop PID to exit (releasing Wails SingleInstance and the local port) before
// launching the updated binary. Unlike cmd `timeout`, PowerShell Start-Sleep does
// not fail when stdin is redirected or absent in a -H windowsgui desktop process.
func windowsRelaunchScript(pid, delaySec int, exePath string) string {
	return windowsRelaunchScriptWithBackup(pid, delaySec, exePath, "")
}

// windowsRelaunchScriptWithBackup extends windowsRelaunchScript with startup
// verification and automatic rollback: if the newly launched binary exits
// immediately (crash / AV block) and backupPath exists, it restores backupPath
// over exePath and relaunches the previous working build.
func windowsRelaunchScriptWithBackup(pid, delaySec int, exePath, backupPath string) string {
	return WindowsRelaunchScriptWithArgs(pid, delaySec, exePath, backupPath, nil)
}

func WindowsRelaunchScriptWithArgs(pid, delaySec int, exePath, backupPath string, args []string) string {
	escapedExe := strings.ReplaceAll(exePath, "'", "''")
	workDir := exePath
	if idx := strings.LastIndexAny(exePath, `/\`); idx >= 0 {
		workDir = exePath[:idx]
	} else {
		workDir = ""
	}
	launchCmd := fmt.Sprintf("Start-Process -FilePath '%s'", escapedExe)
	if workDir != "" {
		escapedDir := strings.ReplaceAll(workDir, "'", "''")
		launchCmd = fmt.Sprintf("Start-Process -FilePath '%s' -WorkingDirectory '%s'", escapedExe, escapedDir)
	}
	if len(args) > 0 {
		launchCmd += " -ArgumentList '" + strings.ReplaceAll(windowsArgs(args), "'", "''") + "'"
	}
	base := fmt.Sprintf(
		"Start-Sleep -Seconds %d; for ($i=0; $i -lt 120; $i++) { if (-not (Get-Process -Id %d -ErrorAction SilentlyContinue)) { break }; Start-Sleep -Milliseconds 250 }; Start-Sleep -Milliseconds 300; ",
		delaySec, pid,
	)
	if strings.TrimSpace(backupPath) == "" {
		return base + launchCmd
	}
	escapedBackup := strings.ReplaceAll(backupPath, "'", "''")
	return base + fmt.Sprintf(
		"$p = $null; try { $p = %s -PassThru } catch { $p = $null }; Start-Sleep -Seconds 3; if ((-not $p -or $p.HasExited) -and (Test-Path -LiteralPath '%s')) { try { Move-Item -LiteralPath '%s' -Destination '%s' -Force; %s } catch {} }",
		launchCmd, escapedBackup, escapedBackup, escapedExe, launchCmd,
	)
}

// RemoveRetiredWindowsBinaries best-effort cleans `.clowder-old/` slots and legacy
// `.old` files left behind when ReplaceFileAtomic swapped running Windows executables.
func RemoveRetiredWindowsBinaries(install *DesktopInstall) {
	if install == nil || install.Kind != DesktopKindWinDir {
		return
	}
	if strings.TrimSpace(install.Path) != "" {
		CleanRetiredWindowsFiles(filepath.Dir(install.Path), filepath.Base(install.Path))
	}
	if strings.TrimSpace(install.CLIBinPath) != "" {
		CleanRetiredWindowsFiles(filepath.Dir(install.CLIBinPath), filepath.Base(install.CLIBinPath))
	}
}

// LaunchDesktopApp immediately launches the installed desktop application.
func LaunchDesktopApp(install *DesktopInstall) error {
	if install == nil {
		return errors.New("desktop install target is nil")
	}
	return desktopLaunchFn(install)
}

func launchDesktopAppOS(install *DesktopInstall) error {
	switch install.Kind {
	case DesktopKindMacApp:
		out, err := exec.Command("open", "-a", install.Path).CombinedOutput()
		if err != nil {
			msg := strings.TrimSpace(string(out))
			if msg != "" {
				return fmt.Errorf("open -a %q: %w (%s)", install.Path, err, msg)
			}
			return fmt.Errorf("open -a %q: %w", install.Path, err)
		}
		return nil
	case DesktopKindWinDir:
		_ = EnsureWindowsInstallIntegrity(install.Path, install.CLIBinPath)
		return exec.Command(install.Path).Start()
	default:
		return exec.Command(install.Path).Start()
	}
}

func extractZipEntry(f *zip.File, dst string) error {
	rc, err := f.Open()
	if err != nil {
		return err
	}
	defer rc.Close()
	return writeStreamToFile(rc, dst, 0o755)
}

func writeStreamToFile(r io.Reader, dst string, mode fs.FileMode) error {
	out, err := os.OpenFile(dst, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, mode)
	if err != nil {
		return err
	}
	_, copyErr := io.Copy(out, io.LimitReader(r, 512<<20))
	closeErr := out.Close()
	if copyErr != nil {
		return copyErr
	}
	return closeErr
}

func copySingleFile(src, dst string, mode fs.FileMode) error {
	in, err := os.Open(src)
	if err != nil {
		return err
	}
	defer in.Close()
	if err := os.MkdirAll(filepath.Dir(dst), 0o755); err != nil {
		return err
	}
	return writeStreamToFile(in, dst, mode)
}

func copyDirPreserve(src, dst string) error {
	return filepath.WalkDir(src, func(path string, d os.DirEntry, err error) error {
		if err != nil {
			return err
		}
		rel, err := filepath.Rel(src, path)
		if err != nil {
			return err
		}
		target := dst
		if rel != "." {
			target = filepath.Join(dst, rel)
		}
		info, err := os.Lstat(path)
		if err != nil {
			return err
		}
		if linkTarget, isLink := procutil.ReadLink(path); isLink {
			if linkTarget == "" {
				return fmt.Errorf("unreadable link target: %s", path)
			}
			if err := os.MkdirAll(filepath.Dir(target), 0o755); err != nil {
				return err
			}
			return os.Symlink(linkTarget, target)
		}
		if info.IsDir() {
			return os.MkdirAll(target, info.Mode().Perm())
		}
		return copySingleFile(path, target, info.Mode().Perm())
	})
}

func sameCleanPath(a, b string) bool {
	if strings.TrimSpace(a) == "" || strings.TrimSpace(b) == "" {
		return false
	}
	aa, err1 := filepath.Abs(a)
	bb, err2 := filepath.Abs(b)
	if err1 != nil {
		aa = filepath.Clean(a)
	}
	if err2 != nil {
		bb = filepath.Clean(b)
	}
	if runtime.GOOS == "windows" {
		return strings.EqualFold(aa, bb)
	}
	return aa == bb
}
