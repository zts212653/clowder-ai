package updater

import (
	"archive/tar"
	"archive/zip"
	"compress/gzip"
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
)

// CLIReleaseOptions configures updating a standalone clowder CLI binary from GitHub Releases.
type CLIReleaseOptions struct {
	TargetBin      string
	CurrentVersion string
	TargetVersion  string
	Channel        ReleaseChannel    // stable (default) | beta
	Release        *Release          // optional pre-fetched release payload
	DownloadAsset  AssetDownloadFunc // optional custom asset downloader (plugin update source)
	Repo           string
	APIBase        string
	GOOS           string
	GOARCH         string
	Force          bool
	DesktopInstall *DesktopInstall // optional companion desktop app to update alongside CLI
	Context        context.Context
	StartedAt      time.Time
	OnProgress     func(UpdateProgress)
	Out            io.Writer
	SmokeTest      func(binPath string) error
}

// BinaryFilename returns the CLI binary filename for goos.
func BinaryFilename(goos string) string {
	if goos == "windows" {
		return "clowder.exe"
	}
	return "clowder"
}

// ReleaseAssetName returns the GitHub Release archive name for the CLI binary.
func ReleaseAssetName(tag, goos, goarch string) string {
	ext := ".tar.gz"
	if goos == "windows" {
		ext = ".zip"
	}
	return fmt.Sprintf("clowder_%s_%s_%s%s", tag, goos, goarch, ext)
}

// ExtractBinaryFromArchive extracts wantName from a .tar.gz or .zip release archive into destPath.
func ExtractBinaryFromArchive(archivePath, destPath, wantName string) error {
	if strings.HasSuffix(strings.ToLower(archivePath), ".zip") {
		return extractCLIFromZip(archivePath, destPath, wantName)
	}
	return extractCLIFromTarGz(archivePath, destPath, wantName)
}

func extractCLIFromZip(archivePath, destPath, wantName string) error {
	zr, err := zip.OpenReader(archivePath)
	if err != nil {
		return err
	}
	defer zr.Close()

	for _, f := range zr.File {
		if f.FileInfo().IsDir() {
			continue
		}
		base := filepath.Base(f.Name)
		if !strings.EqualFold(base, wantName) && !strings.EqualFold(base, "clowder.exe") && base != "clowder" {
			continue
		}
		rc, err := f.Open()
		if err != nil {
			return err
		}
		out, err := os.OpenFile(destPath, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o755)
		if err != nil {
			_ = rc.Close()
			return err
		}
		_, copyErr := io.Copy(out, io.LimitReader(rc, 256<<20))
		closeOutErr := out.Close()
		_ = rc.Close()
		if copyErr != nil {
			return copyErr
		}
		return closeOutErr
	}
	return fmt.Errorf("压缩包中未找到 %s 可执行文件", wantName)
}

func extractCLIFromTarGz(archivePath, destPath, wantName string) error {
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

	tr := tar.NewReader(gz)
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
		if base != wantName && base != "clowder" {
			continue
		}
		out, err := os.OpenFile(destPath, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o755)
		if err != nil {
			return err
		}
		_, copyErr := io.Copy(out, io.LimitReader(tr, 256<<20))
		closeErr := out.Close()
		if copyErr != nil {
			return copyErr
		}
		return closeErr
	}
	return fmt.Errorf("压缩包中未找到 %s 可执行文件", wantName)
}

// SmokeTestBinary verifies a freshly extracted CLI executable responds cleanly to `version`.
func SmokeTestBinary(binPath string) error {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, binPath, "version")
	procutil.HideWindow(cmd)
	out, err := cmd.CombinedOutput()
	if err != nil {
		return fmt.Errorf("%w (%s)", err, strings.TrimSpace(string(out)))
	}
	return nil
}

// UpdateCLIFromGitHubRelease downloads, SHA-256 verifies, smoke-tests, and atomically
// replaces TargetBin (and optionally DesktopInstall) from GitHub Releases.
// Returns (installedTag, desktopUpdated, error).
func UpdateCLIFromGitHubRelease(opts CLIReleaseOptions) (string, bool, error) {
	if strings.TrimSpace(opts.TargetBin) == "" {
		return "", false, errors.New("target binary path is empty")
	}
	goos, goarch := resolveCLIPlatform(opts)
	repo, apiBase := ResolveRepoAndAPIBase(opts.Repo, opts.APIBase)

	startedAt := opts.StartedAt
	if startedAt.IsZero() {
		startedAt = time.Now()
	}
	opts.StartedAt = startedAt
	if opts.Context == nil {
		opts.Context = context.Background()
	}

	rel := opts.Release
	if rel == nil {
		emitPhaseProgress(opts.OnProgress, UpdateTargetCLI, UpdatePhaseRelease, startedAt, 0, 0)
		var err error
		rel, err = FetchReleaseForChannel(apiBase, repo, opts.TargetVersion, opts.CurrentVersion, opts.Channel)
		if err != nil {
			return "", false, err
		}
	}
	tag := strings.TrimSpace(rel.TagName)
	if tag == "" {
		return "", false, errors.New("release tag_name is empty")
	}
	if !opts.Force && !IsNewerVersion(opts.CurrentVersion, tag) && NormalizeVersionTag(opts.CurrentVersion) == NormalizeVersionTag(tag) {
		return "", false, nil
	}

	tmpDir, err := os.MkdirTemp("", "clowder-update-*")
	if err != nil {
		return "", false, err
	}
	defer procutil.RemoveAll(tmpDir)

	newBinPath, err := downloadAndVerifyCLIBinary(opts, rel, tag, goos, goarch, tmpDir)
	if err != nil {
		return "", false, err
	}
	if err := MaybeSignStandaloneMacCLI(newBinPath, opts.Out); err != nil {
		return "", false, err
	}
	// Verify both packages before replacing either installed binary.
	installDesktop, err := prepareDesktopAlongsideCLI(opts, rel, tmpDir, goos, goarch)
	if err != nil {
		return "", false, fmt.Errorf("update desktop alongside cli: %w", err)
	}
	if err := opts.Context.Err(); err != nil {
		return "", false, err
	}
	emitCLIArchiveProgress(opts, UpdatePhaseInstalling, filepath.Join(tmpDir, ReleaseAssetName(tag, goos, goarch)))
	if err := ReplaceFileAtomic(opts.TargetBin, newBinPath); err != nil {
		return "", false, fmt.Errorf("替换可执行文件 %s 失败（若需权限请检查目录写权限）: %w", opts.TargetBin, err)
	}
	if opts.Out != nil {
		fmt.Fprintf(opts.Out, "已成功更新二进制至 %s（%s）\n", tag, opts.TargetBin)
	}

	if installDesktop == nil {
		return tag, false, nil
	}
	if err := installDesktop(); err != nil {
		return "", false, fmt.Errorf("update desktop alongside cli: %w", err)
	}
	return tag, true, nil
}

func resolveCLIPlatform(opts CLIReleaseOptions) (string, string) {
	goos := opts.GOOS
	if goos == "" {
		goos = runtime.GOOS
	}
	goarch := opts.GOARCH
	if goarch == "" {
		goarch = runtime.GOARCH
	}
	return goos, goarch
}

func downloadAndVerifyCLIBinary(opts CLIReleaseOptions, rel *Release, tag, goos, goarch, tmpDir string) (string, error) {
	assetName := ReleaseAssetName(tag, goos, goarch)
	archiveAsset := rel.FindAsset(assetName)
	checksumAsset := rel.FindAsset("checksums.txt")
	if checksumAsset == nil {
		checksumAsset = rel.FindAsset(assetName + ".sha256")
	}
	if archiveAsset == nil {
		return "", fmt.Errorf("未在 %s 中找到匹配当前平台的安装包 %s", tag, assetName)
	}
	if opts.DownloadAsset == nil && checksumAsset == nil {
		return "", fmt.Errorf("未在 %s 中找到校验文件 checksums.txt（拒绝无校验安装）", tag)
	}
	if opts.Out != nil {
		fmt.Fprintf(opts.Out, "正在下载 %s (%s/%s)...\n", tag, goos, goarch)
	}
	archivePath := filepath.Join(tmpDir, assetName)
	expectedSum := strings.TrimSpace(archiveAsset.SHA256)
	if opts.DownloadAsset != nil {
		emitPhaseProgress(opts.OnProgress, UpdateTargetCLI, UpdatePhaseDownloading, opts.StartedAt, 0, 0)
		dlSum, err := opts.DownloadAsset(rel, archiveAsset, archivePath)
		if err != nil {
			return "", fmt.Errorf("download %s: %w", assetName, err)
		}
		if strings.TrimSpace(dlSum) != "" {
			expectedSum = strings.TrimSpace(dlSum)
		}
		if expectedSum == "" && checksumAsset != nil {
			emitPhaseProgress(opts.OnProgress, UpdateTargetCLI, UpdatePhaseChecksum, opts.StartedAt, 0, 0)
			checksumsPath := filepath.Join(tmpDir, checksumAsset.Name)
			if _, err := opts.DownloadAsset(rel, checksumAsset, checksumsPath); err != nil {
				return "", fmt.Errorf("download checksums.txt: %w", err)
			}
			csBytes, err := os.ReadFile(checksumsPath)
			if err != nil {
				return "", err
			}
			checksums := ParseChecksums(string(csBytes))
			var ok bool
			expectedSum, ok = checksums[assetName]
			if !ok {
				expectedSum, ok = checksums[""]
			}
			if !ok || expectedSum == "" {
				return "", fmt.Errorf("missing SHA-256 entry for %s in checksums.txt", assetName)
			}
		}
	} else {
		checksumsPath := filepath.Join(tmpDir, checksumAsset.Name)
		if err := DownloadToFileWithProgress(opts.Context, checksumAsset.BrowserDownloadURL, checksumsPath, opts.CurrentVersion, DownloadOptions{
			Target:     UpdateTargetCLI,
			IsChecksum: true,
			StartedAt:  opts.StartedAt,
			OnProgress: opts.OnProgress,
		}); err != nil {
			return "", fmt.Errorf("download checksums.txt: %w", err)
		}
		if err := DownloadToFileWithProgress(opts.Context, archiveAsset.BrowserDownloadURL, archivePath, opts.CurrentVersion, DownloadOptions{
			Target:     UpdateTargetCLI,
			IsChecksum: false,
			StartedAt:  opts.StartedAt,
			OnProgress: opts.OnProgress,
		}); err != nil {
			return "", fmt.Errorf("download %s: %w", assetName, err)
		}
		csBytes, err := os.ReadFile(checksumsPath)
		if err != nil {
			return "", err
		}
		checksums := ParseChecksums(string(csBytes))
		var ok bool
		expectedSum, ok = checksums[assetName]
		if !ok {
			expectedSum, ok = checksums[""]
		}
		if !ok || expectedSum == "" {
			return "", fmt.Errorf("missing SHA-256 entry for %s in checksums.txt", assetName)
		}
	}

	if expectedSum != "" {
		emitCLIArchiveProgress(opts, UpdatePhaseVerifying, archivePath)
		if err := VerifyFileSHA256(archivePath, expectedSum); err != nil {
			return "", err
		}
	}

	newBinPath := filepath.Join(tmpDir, BinaryFilename(goos))
	if err := ExtractBinaryFromArchive(archivePath, newBinPath, BinaryFilename(goos)); err != nil {
		return "", fmt.Errorf("解压安装包失败: %w", err)
	}
	smokeFn := opts.SmokeTest
	if smokeFn == nil {
		smokeFn = SmokeTestBinary
	}
	if err := smokeFn(newBinPath); err != nil {
		return "", fmt.Errorf("新二进制自检失败: %w", err)
	}
	return newBinPath, nil
}

func emitCLIArchiveProgress(opts CLIReleaseOptions, phase UpdateProgressPhase, archivePath string) {
	var size int64
	if fi, err := os.Stat(archivePath); err == nil {
		size = fi.Size()
	}
	emitPhaseProgress(opts.OnProgress, UpdateTargetCLI, phase, opts.StartedAt, size, size)
}

func prepareDesktopAlongsideCLI(opts CLIReleaseOptions, rel *Release, tmpDir, goos, goarch string) (func() error, error) {
	if opts.DesktopInstall == nil {
		return nil, nil
	}
	tag := strings.TrimSpace(rel.TagName)
	name := DesktopAssetName(tag, goos, goarch)
	asset := rel.FindAsset(name)
	if asset == nil {
		if opts.Out != nil {
			fmt.Fprintf(opts.Out, "提示：Release %s 未包含桌面安装包 %s，本次仅更新 CLI。\n", tag, name)
		}
		return nil, nil
	}
	// Keep identically named checksum files and plugin downloads separate.
	dir := filepath.Join(tmpDir, "desktop")
	if err := os.Mkdir(dir, 0o700); err != nil {
		return nil, err
	}
	return prepareDesktopInstall(DesktopReleaseOptions{
		Install:        opts.DesktopInstall,
		CurrentVersion: opts.CurrentVersion,
		DownloadAsset:  opts.DownloadAsset,
		Context:        opts.Context,
		StartedAt:      opts.StartedAt,
		OnProgress:     opts.OnProgress,
		Out:            opts.Out,
	}, rel, asset, dir)
}
