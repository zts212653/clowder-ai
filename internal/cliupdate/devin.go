package cliupdate

import (
	"archive/zip"
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"strings"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
)

type devinManifest struct {
	Version   string
	Platforms map[string]struct{ URL, SHA256 string }
}

const devinPublicManifest = "https://static.devin.ai/cli/current/manifest.json"

func fetchDevinManifest(ctx context.Context, c *http.Client, endpoint string) (devinManifest, error) {
	var m devinManifest
	data, err := httpGetSmall(ctx, c, endpoint, 1<<20)
	if err != nil {
		return m, err
	}
	if err = json.Unmarshal(data, &m); err != nil {
		return m, err
	}
	if m.Version == "" {
		return m, errors.New("missing Devin version")
	}
	return m, nil
}

func fetchDevinLatest(ctx context.Context, c *http.Client) (string, error) {
	m, err := fetchDevinManifest(ctx, c, devinPublicManifest)
	return m.Version, err
}

func configureDevin(p *InstallPlan, bin, installed string) {
	root := filepath.Dir(filepath.Dir(bin))
	marker, err := os.ReadFile(filepath.Join(root, "distribution"))
	if os.IsNotExist(err) && filepath.Base(filepath.Dir(root)) == "_versions" {
		marker, err = os.ReadFile(filepath.Join(root, "..", "..", "distribution"))
	}
	endpoint := devinPublicManifest
	display := "irm https://cli.devin.ai/install.ps1 | iex"
	switch strings.TrimSpace(string(marker)) {
	case "curl-bash", "irm-iex", "":
	case "curl-bash-enterprise", "irm-iex-enterprise":
		endpoint = "https://static.devinenterprise.com/cli/current/manifest-enterprise.json"
		display = "irm https://cli.devinenterprise.com/install.ps1 | iex"
	case "curl-bash-windsurfcom", "irm-iex-windsurfcom":
		endpoint = "https://static.windsurf.com/cli/current/manifest-windsurfcom.json"
		display = "irm https://static.windsurf.com/cli/setup-windsurfcom.ps1 | iex"
	default:
		p.LatestFn = nil
		return // Federal, portal and unknown channels have no public manifest.
	}
	if err != nil && !os.IsNotExist(err) {
		p.LatestFn = nil
		return
	}
	if endpoint != devinPublicManifest {
		p.LatestFn = func(ctx context.Context, c *http.Client) (string, error) {
			m, err := fetchDevinManifest(ctx, c, endpoint)
			return m.Version, err
		}
	}
	if !strings.HasSuffix(strings.ToLower(filepath.ToSlash(bin)), "/devin/cli/bin/devin.exe") {
		return
	}
	p.Cmd = nil
	p.DisplayCmd = display
	p.UpgradeFn = func(ctx context.Context, c *http.Client, report func(string, int)) error {
		m, err := fetchDevinManifest(ctx, c, endpoint)
		if err != nil {
			return err
		}
		if installed != "" && !Newer(m.Version, installed) {
			return nil
		}
		return upgradeDevinWindows(ctx, c, root, m, report)
	}
}

func upgradeDevinWindows(ctx context.Context, c *http.Client, root string, m devinManifest, report func(string, int)) error {
	arch := map[string]string{"amd64": "x86_64", "arm64": "aarch64"}[runtime.GOARCH]
	asset := m.Platforms[arch+"-pc-windows"]
	if asset.URL == "" || len(asset.SHA256) != 64 {
		return fmt.Errorf("invalid Devin bundle for %s", runtime.GOARCH)
	}
	stage, err := os.MkdirTemp(root, ".upgrade-")
	if err != nil {
		return err
	}
	defer procutil.RemoveAll(stage)
	file := filepath.Join(stage, "bundle.zip")
	if err = downloadFileWithSHA256(ctx, c, asset.URL, file, 0, asset.SHA256, func(n, total int64) {
		pct := 0
		if total > 0 {
			pct = int(n * 85 / total)
		}
		report("下载 Devin…", pct)
	}); err != nil {
		return err
	}
	z, err := zip.OpenReader(file)
	if err != nil {
		return err
	}
	defer z.Close()
	for _, f := range z.File {
		if !filepath.IsLocal(f.Name) || strings.Contains(f.Name, "\\") || f.Mode()&os.ModeSymlink != 0 {
			return fmt.Errorf("unsafe Devin entry %q", f.Name)
		}
	}
	report("解压 Devin…", 90)
	unpack := filepath.Join(stage, "bundle")
	if err = os.CopyFS(unpack, &z.Reader); err != nil {
		return err
	}
	entries, err := os.ReadDir(filepath.Join(unpack, "libexec"))
	if err != nil && !os.IsNotExist(err) {
		return err
	}
	var names []string
	for _, e := range entries {
		if e.Type().IsRegular() {
			names = append(names, filepath.Join("libexec", e.Name()))
		}
	}
	names = append(names, filepath.Join("bin", "devin.exe"))
	if err = ctx.Err(); err != nil {
		return err
	}
	report("替换 Devin…", 95)
	return replaceDevinFiles(root, unpack, names)
}

// Publish the entry point last. Keep backups until the whole bundle is live.
func replaceDevinFiles(root, unpack string, names []string) (err error) {
	for _, name := range names {
		dst := filepath.Join(root, name)
		src := filepath.Join(unpack, name)
		info, e := os.Stat(src)
		if e != nil {
			return e
		}
		if !info.Mode().IsRegular() {
			return fmt.Errorf("invalid Devin file %s", name)
		}
		if err = os.MkdirAll(filepath.Dir(dst), 0755); err != nil {
			return err
		}
		// A running Windows process may still hold a previous backup.
		dir, base := filepath.Split(dst)
		stale, _ := os.ReadDir(dir)
		for _, entry := range stale {
			if entry.Type().IsRegular() && (entry.Name() == base+".old" || strings.HasPrefix(entry.Name(), base+".old.")) {
				_ = procutil.Remove(filepath.Join(dir, entry.Name()))
			}
		}
		backup := dst + ".old." + rand.Text()
		e = procutil.RenameWithRetry(dst, backup)
		if e != nil && !os.IsNotExist(e) {
			return e
		}
		hadOld := e == nil
		defer func() {
			if err == nil {
				_ = procutil.Remove(backup)
				return
			}
			if removeErr := procutil.Remove(dst); removeErr != nil && !os.IsNotExist(removeErr) {
				err = errors.Join(err, removeErr)
			}
			if hadOld {
				err = errors.Join(err, procutil.RenameWithRetry(backup, dst))
			}
		}()
		if err = procutil.RenameWithRetry(src, dst); err != nil {
			return err
		}
	}
	return nil
}
