package plugins

import (
	"archive/tar"
	"archive/zip"
	"compress/gzip"
	"context"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/netproxy"
	"github.com/meow-club/clowder-ai-air/internal/procutil"
)

const maxArchiveEntryBytes = 32 * 1024 * 1024

func downloadAndExtractArchive(ctx context.Context, rawURL, destDir string) error {
	return downloadAndExtractArchiveFormat(ctx, rawURL, destDir, "")
}

func downloadAndExtractArchiveFormat(ctx context.Context, rawURL, destDir, format string) error {
	tctx, cancel := context.WithTimeout(ctx, 90*time.Second)
	defer cancel()
	client := netproxy.NewHTTPClient(90 * time.Second)
	req, err := http.NewRequestWithContext(tctx, http.MethodGet, rawURL, nil)
	if err != nil {
		return err
	}
	resp, err := client.Do(req)
	if err != nil {
		return fmt.Errorf("下载插件压缩包失败: %w", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return fmt.Errorf("下载插件压缩包失败: HTTP %d", resp.StatusCode)
	}

	tmpFile, err := os.CreateTemp("", "clowder-plugin-arc-*")
	if err != nil {
		return err
	}
	tmpPath := tmpFile.Name()
	defer procutil.Remove(tmpPath)
	if _, err := io.Copy(tmpFile, io.LimitReader(resp.Body, 64*1024*1024)); err != nil {
		tmpFile.Close()
		return err
	}
	tmpFile.Close()

	if format == "" {
		if strings.HasSuffix(strings.ToLower(rawURL), ".zip") {
			format = "zip"
		} else {
			format = "tar.gz"
		}
	}
	return extractArchiveAndUnwrap(tmpPath, destDir, format)
}

func extractArchiveAndUnwrap(archivePath, destDir, format string) error {
	if err := os.MkdirAll(destDir, 0o755); err != nil {
		return err
	}
	useZip := strings.EqualFold(format, "zip")
	if format == "" {
		useZip = strings.HasSuffix(strings.ToLower(archivePath), ".zip")
	}
	if useZip {
		if err := extractZipSafe(archivePath, destDir); err != nil {
			return err
		}
	} else {
		if err := extractTarGzSafe(archivePath, destDir); err != nil {
			return err
		}
	}

	// Unwrap single top-level directory (common in GitHub / GitLab tarballs/zips).
	entries, err := os.ReadDir(destDir)
	if err == nil && len(entries) == 1 && entries[0].IsDir() {
		inner := filepath.Join(destDir, entries[0].Name())
		tmpInner := filepath.Join(destDir, fmt.Sprintf(".clowder-unwrap-%d", time.Now().UnixNano()))
		if procutil.RenameWithRetry(inner, tmpInner) == nil {
			inner = tmpInner
		}
		subEntries, _ := os.ReadDir(inner)
		for _, se := range subEntries {
			_ = procutil.RenameWithRetry(filepath.Join(inner, se.Name()), filepath.Join(destDir, se.Name()))
		}
		_ = procutil.RemoveAll(inner)
	}
	return nil
}

func writeExtractedFile(target string, mode os.FileMode, r io.Reader) error {
	if err := os.MkdirAll(filepath.Dir(target), 0o755); err != nil {
		return err
	}
	out, err := os.OpenFile(target, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, mode&0o755|0o644)
	if err != nil {
		return err
	}
	_, copyErr := io.Copy(out, io.LimitReader(r, maxArchiveEntryBytes))
	closeErr := out.Close()
	if copyErr != nil {
		return copyErr
	}
	return closeErr
}

func extractZipSafe(zipPath, destDir string) error {
	zr, err := zip.OpenReader(zipPath)
	if err != nil {
		return err
	}
	defer zr.Close()
	absDest, err := filepath.Abs(destDir)
	if err != nil {
		return err
	}
	for _, f := range zr.File {
		target := filepath.Join(absDest, filepath.FromSlash(f.Name))
		if !procutil.HasPathPrefix(target, absDest) {
			return fmt.Errorf("压缩包路径越界: %s", f.Name)
		}
		if f.FileInfo().IsDir() {
			if err := os.MkdirAll(target, 0o755); err != nil {
				return err
			}
			continue
		}
		rc, err := f.Open()
		if err != nil {
			return err
		}
		writeErr := writeExtractedFile(target, f.Mode(), rc)
		rc.Close()
		if writeErr != nil {
			return writeErr
		}
	}
	return nil
}

func extractTarGzSafe(tgzPath, destDir string) error {
	f, err := os.Open(tgzPath)
	if err != nil {
		return err
	}
	defer f.Close()
	gr, err := gzip.NewReader(f)
	if err != nil {
		return err
	}
	defer gr.Close()
	tr := tar.NewReader(gr)
	absDest, err := filepath.Abs(destDir)
	if err != nil {
		return err
	}
	for {
		hdr, err := tr.Next()
		if err == io.EOF {
			break
		}
		if err != nil {
			return err
		}
		target := filepath.Join(absDest, filepath.FromSlash(hdr.Name))
		if !procutil.HasPathPrefix(target, absDest) {
			return fmt.Errorf("压缩包路径越界: %s", hdr.Name)
		}
		switch hdr.Typeflag {
		case tar.TypeDir:
			if err := os.MkdirAll(target, 0o755); err != nil {
				return err
			}
		case tar.TypeReg:
			if err := writeExtractedFile(target, os.FileMode(hdr.Mode), tr); err != nil {
				return err
			}
		}
	}
	return nil
}
