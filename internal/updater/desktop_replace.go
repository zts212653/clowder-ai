package updater

import (
	"archive/tar"
	"archive/zip"
	"compress/gzip"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
)

type extractedDesktopBins struct {
	desktop string
	cli     string
}

func (e *extractedDesktopBins) maybeExtract(tmpDir, entryName string, write func(dst string) error) error {
	base := filepath.Base(entryName)
	var slot *string
	switch {
	case strings.EqualFold(base, "clowder-desktop.exe") || base == "clowder-desktop":
		slot = &e.desktop
	case strings.EqualFold(base, "clowder.exe") || base == "clowder":
		slot = &e.cli
	default:
		return nil
	}
	dst := filepath.Join(tmpDir, base)
	if err := write(dst); err != nil {
		return err
	}
	*slot = dst
	return nil
}

func (e *extractedDesktopBins) commit(install *DesktopInstall) error {
	if e.desktop == "" {
		return errors.New("压缩包中未找到 clowder-desktop 可执行文件")
	}
	items := []fileReplace{{target: install.Path, src: e.desktop}}
	if e.cli != "" && install.CLIBinPath != "" {
		items = append(items, fileReplace{target: install.CLIBinPath, src: e.cli})
	}
	return replaceFilesAtomic(items)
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

	var bins extractedDesktopBins
	for _, f := range zr.File {
		if f.FileInfo().IsDir() {
			continue
		}
		if err := bins.maybeExtract(tmpDir, f.Name, func(dst string) error {
			return extractZipEntry(f, dst)
		}); err != nil {
			return err
		}
	}
	if err := bins.commit(install); err != nil {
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
	var bins extractedDesktopBins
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
		if err := bins.maybeExtract(tmpDir, hdr.Name, func(dst string) error {
			return writeStreamToFile(tr, dst, 0o755)
		}); err != nil {
			return err
		}
	}
	return bins.commit(install)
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

func wrapDirWritePermErr(dir string, err error) error {
	if os.IsPermission(err) {
		return fmt.Errorf("目录 %s 无写入权限（若安装在 Program Files 等系统目录，请以管理员身份运行或迁至用户目录）: %w", dir, err)
	}
	return err
}

func stageReplacement(targetPath, newFilePath string) (string, error) {
	dir := filepath.Dir(targetPath)
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return "", wrapDirWritePermErr(dir, err)
	}
	src, err := os.Open(newFilePath)
	if err != nil {
		return "", err
	}
	defer src.Close()

	tmp, err := os.CreateTemp(dir, ".clowder-update-*")
	if err != nil {
		return "", wrapDirWritePermErr(dir, err)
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

var notifyWindowsShellIconFn = notifyWindowsShellIconUpdated

// RemoveRetiredWindowsBinaries best-effort cleans `.clowder-old/` slots and legacy
// `.old` files left behind when ReplaceFileAtomic swapped running Windows executables.
// When retired binaries from a just-completed update are swept on the first launch of
// the new executable, it also nudges Windows Explorer to refresh cached icons now that
// the outgoing process has exited.
func RemoveRetiredWindowsBinaries(install *DesktopInstall) {
	if install == nil || install.Kind != DesktopKindWinDir {
		return
	}
	removed := false
	for _, p := range []string{install.Path, install.CLIBinPath} {
		if strings.TrimSpace(p) != "" && cleanRetiredWindowsFiles(filepath.Dir(p), filepath.Base(p)) {
			removed = true
		}
	}
	if removed && strings.TrimSpace(install.Path) != "" && notifyWindowsShellIconFn != nil {
		notifyWindowsShellIconFn(install.Path)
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
