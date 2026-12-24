package updater

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"time"
)

func downloadDesktopPackageAndVerify(opts DesktopReleaseOptions, rel *Release, asset, sumAsset *Asset, tmpDir string, ctx context.Context, startedAt time.Time) (string, int64, error) {
	pkgPath := filepath.Join(tmpDir, asset.Name)
	expectedSum := strings.TrimSpace(asset.SHA256)

	if opts.DownloadAsset != nil {
		emitPhaseProgress(opts.OnProgress, UpdateTargetDesktop, UpdatePhaseDownloading, startedAt, 0, 0)
		dlSum, err := opts.DownloadAsset(rel, asset, pkgPath)
		if err != nil {
			return "", 0, fmt.Errorf("desktop package download failed (%s): %w", asset.Name, err)
		}
		if strings.TrimSpace(dlSum) != "" {
			expectedSum = strings.TrimSpace(dlSum)
		}
		if expectedSum == "" && sumAsset != nil {
			emitPhaseProgress(opts.OnProgress, UpdateTargetDesktop, UpdatePhaseChecksum, startedAt, 0, 0)
			sumPath := filepath.Join(tmpDir, sumAsset.Name)
			if _, err := opts.DownloadAsset(rel, sumAsset, sumPath); err != nil {
				return "", 0, fmt.Errorf("checksum download failed: %w", err)
			}
			var err error
			expectedSum, err = readChecksumEntry(sumPath, asset.Name)
			if err != nil {
				return "", 0, err
			}
		}
	} else {
		sumPath := filepath.Join(tmpDir, sumAsset.Name)
		if err := DownloadToFileWithProgress(ctx, sumAsset.BrowserDownloadURL, sumPath, opts.CurrentVersion, DownloadOptions{
			Target:     UpdateTargetDesktop,
			IsChecksum: true,
			StartedAt:  startedAt,
			OnProgress: opts.OnProgress,
		}); err != nil {
			return "", 0, fmt.Errorf("checksum download failed: %w", err)
		}
		if err := DownloadToFileWithProgress(ctx, asset.BrowserDownloadURL, pkgPath, opts.CurrentVersion, DownloadOptions{
			Target:     UpdateTargetDesktop,
			IsChecksum: false,
			StartedAt:  startedAt,
			OnProgress: opts.OnProgress,
		}); err != nil {
			return "", 0, fmt.Errorf("desktop package download failed (%s): %w", asset.Name, err)
		}
		var err error
		expectedSum, err = readChecksumEntry(sumPath, asset.Name)
		if err != nil {
			return "", 0, err
		}
	}

	var pkgSize int64
	if fi, statErr := os.Stat(pkgPath); statErr == nil {
		pkgSize = fi.Size()
	}
	if expectedSum != "" {
		emitPhaseProgress(opts.OnProgress, UpdateTargetDesktop, UpdatePhaseVerifying, startedAt, pkgSize, pkgSize)
		if err := VerifyFileSHA256(pkgPath, expectedSum); err != nil {
			return "", 0, err
		}
	}
	return pkgPath, pkgSize, nil
}

func readChecksumEntry(sumPath, assetName string) (string, error) {
	sumBytes, err := os.ReadFile(sumPath)
	if err != nil {
		return "", err
	}
	checksums := ParseChecksums(string(sumBytes))
	expectedSum, ok := checksums[assetName]
	if !ok {
		expectedSum, ok = checksums[""]
	}
	if !ok || expectedSum == "" {
		return "", fmt.Errorf("校验文件中缺少 %s 的 SHA-256 校验值", assetName)
	}
	return expectedSum, nil
}
