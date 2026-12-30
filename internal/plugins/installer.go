package plugins

import (
	"archive/tar"
	"archive/zip"
	"compress/gzip"
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/netproxy"
	"github.com/meow-club/clowder-ai-air/internal/procutil"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
)

// InstallRequest describes where and how to install one or more plugins.
type InstallRequest struct {
	// Source may be a local directory path, a Git URL (https://, ssh://, git@..., github.com/owner/repo, or owner/repo),
	// or a direct .tar.gz / .tgz / .zip URL.
	Source string `json:"source"`
	// Subpath optionally selects a single plugin subdirectory inside a multi-plugin repository.
	Subpath string `json:"subpath,omitempty"`
	// Ref optionally specifies a git branch, tag, or commit.
	Ref string `json:"ref,omitempty"`
	// Only optionally restricts installation to specific plugin IDs when installing a multi-plugin repository.
	Only []string `json:"only,omitempty"`
}

// InstallResult reports the plugins installed or upgraded by an operation.
type InstallResult struct {
	Installed []PluginInfo `json:"installed"`
	Skipped   []string     `json:"skipped,omitempty"`
}

// UpdateCheckItem reports remote update availability for one installed plugin.
type UpdateCheckItem struct {
	Checkable       bool   `json:"checkable"`
	ChangeType      string `json:"changeType"`
	ID              string `json:"id"`
	CurrentVersion  string `json:"currentVersion"`
	CurrentCommit   string `json:"currentCommit,omitempty"`
	LatestVersion   string `json:"latestVersion,omitempty"`
	LatestCommit    string `json:"latestCommit,omitempty"`
	UpdateAvailable bool   `json:"updateAvailable"`
	SourceType      string `json:"sourceType"`
	Source          string `json:"source,omitempty"`
	Error           string `json:"error,omitempty"`
	PluginSourceAuthHint
}

type discoveredPlugin struct {
	Manifest Manifest
	Dir      string
	Subpath  string
}

// Install fetches, validates, installs (or updates) one or more plugins, then reloads active registries.
func (m *Manager) Install(ctx context.Context, req InstallRequest) (InstallResult, error) {
	if procutil.IsUNCOrDevicePath(req.Source) {
		return InstallResult{}, fmt.Errorf("不支持 UNC、设备或远端 file:// 插件源路径：%s", strings.TrimSpace(req.Source))
	}
	srcType, src := normalizeSource(req.Source)
	if src == "" {
		return InstallResult{}, errors.New("请提供插件源地址（Git 仓库 URL、压缩包 URL 或本地路径）")
	}

	tmpDir, err := os.MkdirTemp("", "clowder-plugin-fetch-*")
	if err != nil {
		return InstallResult{}, err
	}
	defer procutil.RemoveAll(tmpDir)

	rootDir, commit, err := m.fetchPluginSourceDir(ctx, srcType, src, strings.TrimSpace(req.Subpath), strings.TrimSpace(req.Ref), tmpDir)
	if err != nil {
		return InstallResult{}, err
	}
	discovered, err := discoverPluginsInDir(rootDir, strings.TrimSpace(req.Subpath))
	if err != nil {
		return InstallResult{}, err
	}
	if len(discovered) == 0 {
		return InstallResult{}, fmt.Errorf("未在源目录中找到有效的 %s", ManifestFileName)
	}

	commits, skipped, err := m.commitInstalledPlugins(discovered, req.Only, srcType, src, strings.TrimSpace(req.Ref), commit)
	if err != nil {
		return InstallResult{Skipped: skipped}, err
	}
	if err := m.runInstallLifecycleHooks(ctx, commits); err != nil {
		return InstallResult{Skipped: skipped}, err
	}
	m.Reload()
	installedIDs := make([]string, 0, len(commits))
	for _, c := range commits {
		installedIDs = append(installedIDs, c.ID)
	}
	return InstallResult{Installed: m.collectPluginInfos(installedIDs), Skipped: skipped}, nil
}

func (m *Manager) fetchPluginSourceDir(ctx context.Context, srcType, src, subpath, ref, tmpDir string) (string, string, error) {
	switch srcType {
	case "local":
		res, err := procutil.ValidateLocalDir(src, procutil.LocalDirOptions{
			ExpandHome:    true,
			AllowRelative: true,
		})
		if err != nil {
			switch {
			case errors.Is(err, procutil.ErrPathUNCOrDevice):
				return "", "", fmt.Errorf("不支持 UNC、设备或远端 file:// 插件源路径：%s", strings.TrimSpace(src))
			case errors.Is(err, procutil.ErrPathNotDir):
				return "", "", fmt.Errorf("本地插件路径必须是目录: %s", src)
			case errors.Is(err, procutil.ErrPathIsRoot):
				return "", "", fmt.Errorf("本地插件路径不能是文件系统或盘符根目录: %s", src)
			default:
				return "", "", fmt.Errorf("本地插件路径不存在: %w", err)
			}
		}
		return res.Path, "", nil
	case "git":
		if ps, ok := m.matchPluginSourceForURL(src); ok && ps.HasFetchHook() {
			return m.fetchFromActivePluginSource(ctx, ps, src, subpath, ref, tmpDir)
		}
		rootDir := filepath.Join(tmpDir, "repo")
		commit, err := fetchGitSource(ctx, src, ref, rootDir)
		return rootDir, commit, err
	case "archive":
		rootDir := filepath.Join(tmpDir, "extract")
		if err := downloadAndExtractArchive(ctx, src, rootDir); err != nil {
			return "", "", err
		}
		return rootDir, "", nil
	default:
		return "", "", fmt.Errorf("不支持的插件来源类型: %s", srcType)
	}
}

func (m *Manager) commitInstalledPlugins(discovered []discoveredPlugin, only []string, srcType, src, ref, commit string) ([]installedPluginCommit, []string, error) {
	onlySet := map[string]bool{}
	for _, id := range only {
		if s := strings.ToLower(strings.TrimSpace(id)); s != "" {
			onlySet[s] = true
		}
	}
	builtins := builtinIDSet()

	m.mu.Lock()
	defer m.mu.Unlock()
	reg := m.readRegistryLocked()
	var commits []installedPluginCommit
	var skipped []string
	now := time.Now().UTC().Format(time.RFC3339)

	for _, dp := range discovered {
		id := dp.Manifest.ID
		if len(onlySet) > 0 && !onlySet[id] {
			continue
		}
		if builtins[id] {
			skipped = append(skipped, fmt.Sprintf("%s（与内置 CLI 同名，已跳过）", id))
			continue
		}
		if err := installPluginDirAtomic(m.dir, id, dp.Dir); err != nil {
			return nil, nil, fmt.Errorf("安装插件 %q 失败: %w", id, err)
		}
		prev, existed := reg.Plugins[id]
		installedAt, enabled := now, true
		if existed {
			if prev.InstalledAt != "" {
				installedAt = prev.InstalledAt
			}
			enabled = prev.Enabled
		}
		reg.Plugins[id] = RegistryEntry{
			ID: id, Enabled: enabled, SourceType: srcType, Source: src, Subpath: dp.Subpath,
			Ref: ref, Commit: commit, InstalledVersion: dp.Manifest.Version,
			InstalledAt: installedAt, UpdatedAt: now,
		}
		delete(reg.DismissedBundled, id)
		commits = append(commits, installedPluginCommit{
			ID:          id,
			Manifest:    dp.Manifest,
			Existed:     existed,
			PrevEntry:   prev,
			PrevVersion: prev.InstalledVersion,
		})
	}
	if len(commits) == 0 {
		if len(skipped) > 0 {
			return nil, skipped, fmt.Errorf("没有可安装的插件: %s", strings.Join(skipped, "; "))
		}
		return nil, nil, errors.New("未匹配到任何可安装的插件")
	}
	if err := m.writeRegistryLocked(reg); err != nil {
		return nil, nil, err
	}
	return commits, skipped, nil
}

func (m *Manager) collectPluginInfos(ids []string) []PluginInfo {
	all := m.List()
	byID := make(map[string]PluginInfo, len(all))
	for _, info := range all {
		byID[info.ID] = info
	}
	out := make([]PluginInfo, 0, len(ids))
	for _, id := range ids {
		if info, ok := byID[id]; ok {
			out = append(out, info)
		}
	}
	return out
}

// Overridable GitHub endpoints for unit tests.
var (
	githubCodeloadBase = "https://codeload.github.com"
	githubHTTPSBase    = "https://github.com"
)

func isHTTPURL(raw string) bool {
	lower := strings.ToLower(strings.TrimSpace(raw))
	return strings.HasPrefix(lower, "http://") || strings.HasPrefix(lower, "https://")
}

func isFullHexSHA(s string) bool {
	s = strings.TrimSpace(s)
	if len(s) != 40 {
		return false
	}
	for i := 0; i < len(s); i++ {
		c := s[i]
		if !((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f') || (c >= 'A' && c <= 'F')) {
			return false
		}
	}
	return true
}

func parseGitHubHTTPSRepo(repoURL string) (owner, repo string, ok bool) {
	u, err := url.Parse(strings.TrimSpace(repoURL))
	if err != nil || u == nil || u.User != nil {
		return "", "", false
	}
	scheme := strings.ToLower(u.Scheme)
	if scheme != "https" && scheme != "http" {
		return "", "", false
	}
	allowedHost := "github.com"
	if baseURL, err := url.Parse(strings.TrimSpace(githubHTTPSBase)); err == nil && baseURL != nil && baseURL.Host != "" {
		allowedHost = baseURL.Host
	}
	if !strings.EqualFold(u.Host, "github.com") && !strings.EqualFold(u.Host, allowedHost) {
		return "", "", false
	}
	trimmed := strings.Trim(u.Path, "/")
	parts := strings.Split(trimmed, "/")
	if len(parts) != 2 {
		return "", "", false
	}
	owner = strings.TrimSpace(parts[0])
	repo = strings.TrimSuffix(strings.TrimSpace(parts[1]), ".git")
	if owner == "" || repo == "" || strings.Contains(owner, "..") || strings.Contains(repo, "..") ||
		strings.ContainsAny(owner, " \t\r\n?#\\") || strings.ContainsAny(repo, " \t\r\n?#\\") {
		return "", "", false
	}
	return owner, repo, true
}

func gitCommandEnv(repoURL string) []string {
	env := os.Environ()
	if isHTTPURL(repoURL) {
		env = netproxy.ApplyProxyEnv(env, repoURL)
	}
	return procutil.WithNonInteractiveGitEnv(env)
}

func newNonInteractiveGitCmd(ctx context.Context, repoURL string, args ...string) *exec.Cmd {
	cmd := procutil.CommandContextTree(ctx, "git", procutil.NonInteractiveGitArgs(args...)...)
	cmd.Env = gitCommandEnv(repoURL)
	return cmd
}

func gitCloneArgs(repoURL, ref, destDir string, shallow bool) []string {
	args := []string{"clone", "-c", "core.autocrlf=false", "-c", "core.eol=lf"}
	if shallow {
		args = append(args, "--depth", "1")
		if ref != "" {
			args = append(args, "--branch", ref)
		}
	}
	return append(args, repoURL, destDir)
}

// fetchGitSource downloads a git repository source. For public GitHub HTTPS repos it
// prefers direct HTTP tarball download (honoring netproxy / system proxy and requiring
// no local git binary), falling back to proxy-aware git clone on error (e.g. private repos).
func fetchGitSource(ctx context.Context, repoURL, ref, destDir string) (string, error) {
	if owner, repo, ok := parseGitHubHTTPSRepo(repoURL); ok {
		commit, httpErr := fetchGitHubArchive(ctx, repoURL, owner, repo, ref, destDir)
		if httpErr == nil {
			return commit, nil
		}
		_ = procutil.RemoveAll(destDir)
		if _, lookErr := exec.LookPath("git"); lookErr != nil {
			return "", fmt.Errorf("下载 GitHub 插件失败: %w（本机未安装 git，无法回退 git clone）", httpErr)
		}
		commit, gitErr := gitCloneShallow(ctx, repoURL, ref, destDir)
		if gitErr == nil {
			return commit, nil
		}
		return "", fmt.Errorf("下载 GitHub 插件失败（HTTP 下载: %v；git clone 回退: %v）", httpErr, gitErr)
	}
	return gitCloneShallow(ctx, repoURL, ref, destDir)
}

func fetchGitHubArchive(ctx context.Context, repoURL, owner, repo, ref, destDir string) (string, error) {
	ref = strings.TrimSpace(ref)
	var commit string
	if isFullHexSHA(ref) {
		commit = strings.ToLower(ref)
	} else if c, err := httpGitLSRemote(ctx, repoURL, ref); err == nil && c != "" {
		commit = c
	}

	tarRef := commit
	if tarRef == "" {
		tarRef = ref
	}
	if tarRef == "" {
		tarRef = "HEAD"
	}
	tarURL := strings.TrimRight(githubCodeloadBase, "/") + "/" + url.PathEscape(owner) + "/" + url.PathEscape(repo) + "/tar.gz/" + url.PathEscape(tarRef)
	if err := downloadAndExtractArchiveFormat(ctx, tarURL, destDir, "tar.gz"); err != nil {
		return "", err
	}
	return commit, nil
}

// resolveRemoteGitHead resolves the remote commit SHA for update checks, preferring
// Git Smart HTTP (proxy-aware, zero git dependency) for HTTP(S) repositories.
func resolveRemoteGitHead(ctx context.Context, repoURL, ref string) (string, error) {
	ref = strings.TrimSpace(ref)
	if isFullHexSHA(ref) {
		return strings.ToLower(ref), nil
	}
	if isHTTPURL(repoURL) {
		commit, httpErr := httpGitLSRemote(ctx, repoURL, ref)
		if httpErr == nil && commit != "" {
			return commit, nil
		}
		if _, lookErr := exec.LookPath("git"); lookErr != nil {
			if httpErr != nil {
				return "", httpErr
			}
			return "", errors.New("检查远端更新失败: 未能解析远端 commit 且本机未安装 git")
		}
		if commit, gitErr := gitLSRemoteHead(ctx, repoURL, ref); gitErr == nil {
			return commit, nil
		} else if httpErr != nil {
			return "", fmt.Errorf("检查远端更新失败（HTTP: %v；git 回退: %v）", httpErr, gitErr)
		} else {
			return "", gitErr
		}
	}
	return gitLSRemoteHead(ctx, repoURL, ref)
}

func httpGitLSRemote(ctx context.Context, repoURL, ref string) (string, error) {
	tctx, cancel := context.WithTimeout(ctx, 20*time.Second)
	defer cancel()

	endpoint := strings.TrimRight(strings.TrimSpace(repoURL), "/") + "/info/refs?service=git-upload-pack"
	client := netproxy.NewHTTPClient(20 * time.Second)
	req, err := http.NewRequestWithContext(tctx, http.MethodGet, endpoint, nil)
	if err != nil {
		return "", err
	}
	req.Header.Set("User-Agent", "git/2.40.0")
	resp, err := client.Do(req)
	if err != nil {
		return "", fmt.Errorf("请求远端仓库信息失败: %w", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return "", fmt.Errorf("远端仓库返回 HTTP %d", resp.StatusCode)
	}
	body, err := io.ReadAll(io.LimitReader(resp.Body, 4*1024*1024))
	if err != nil {
		return "", err
	}
	refs := parseGitPktLineRefs(body)
	if len(refs) == 0 {
		return "", errors.New("未解析到远端 Git 引用")
	}
	target := strings.TrimSpace(ref)
	if target == "" || strings.EqualFold(target, "HEAD") {
		if sha := refs["HEAD"]; sha != "" {
			return sha, nil
		}
		return "", errors.New("远端仓库缺少 HEAD 引用")
	}
	for _, candidate := range []string{
		target,
		"refs/heads/" + target,
		"refs/tags/" + target + "^{}",
		"refs/tags/" + target,
	} {
		if sha := refs[candidate]; sha != "" {
			return sha, nil
		}
	}
	return "", fmt.Errorf("远端仓库未找到引用 %q", target)
}

func parseGitPktLineRefs(data []byte) map[string]string {
	refs := map[string]string{}
	i := 0
	for i+4 <= len(data) {
		n, err := strconv.ParseInt(string(data[i:i+4]), 16, 32)
		if err != nil {
			break
		}
		i += 4
		if n == 0 {
			continue // flush-pkt
		}
		if n < 4 {
			break
		}
		payloadLen := int(n) - 4
		if i+payloadLen > len(data) {
			break
		}
		line := string(data[i : i+payloadLen])
		i += payloadLen
		if strings.HasPrefix(line, "#") {
			continue
		}
		if nul := strings.IndexByte(line, 0); nul >= 0 {
			line = line[:nul]
		}
		line = strings.TrimSpace(line)
		fields := strings.Fields(line)
		if len(fields) >= 2 && isFullHexSHA(fields[0]) {
			refs[fields[1]] = strings.ToLower(fields[0])
		}
	}
	return refs
}

func gitCloneShallow(ctx context.Context, repoURL, ref, destDir string) (string, error) {
	tctx, cancel := context.WithTimeout(ctx, 90*time.Second)
	defer cancel()

	cmd := newNonInteractiveGitCmd(tctx, repoURL, gitCloneArgs(repoURL, ref, destDir, true)...)
	if out, err := cmd.CombinedOutput(); err != nil {
		// Fallback when ref is a commit SHA (shallow --branch does not accept raw commit hash).
		if ref != "" {
			_ = procutil.RemoveAll(destDir)
			c2 := newNonInteractiveGitCmd(tctx, repoURL, gitCloneArgs(repoURL, "", destDir, false)...)
			if out2, err2 := c2.CombinedOutput(); err2 != nil {
				return "", fmt.Errorf("git clone 失败: %s", strings.TrimSpace(string(out2)))
			}
			co := newNonInteractiveGitCmd(tctx, repoURL, "-C", destDir, "checkout", ref)
			if out3, err3 := co.CombinedOutput(); err3 != nil {
				return "", fmt.Errorf("git checkout %s 失败: %s", ref, strings.TrimSpace(string(out3)))
			}
		} else {
			return "", fmt.Errorf("git clone 失败: %s", strings.TrimSpace(string(out)))
		}
	}

	revCmd := newNonInteractiveGitCmd(tctx, repoURL, "-C", destDir, "rev-parse", "HEAD")
	revOut, err := revCmd.Output()
	if err != nil {
		return "", nil
	}
	return strings.TrimSpace(string(revOut)), nil
}

func gitLSRemoteHead(ctx context.Context, repoURL, ref string) (string, error) {
	tctx, cancel := context.WithTimeout(ctx, 20*time.Second)
	defer cancel()
	target := ref
	if target == "" {
		target = "HEAD"
	}
	cmd := newNonInteractiveGitCmd(tctx, repoURL, "ls-remote", repoURL, target)
	out, err := cmd.CombinedOutput()
	if err != nil {
		return "", fmt.Errorf("检查远端更新失败: %s", strings.TrimSpace(string(out)))
	}
	for _, line := range strings.Split(strings.TrimSpace(string(out)), "\n") {
		fields := strings.Fields(line)
		if len(fields) >= 1 && len(fields[0]) >= 7 {
			return fields[0], nil
		}
	}
	return "", nil
}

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
		lower := strings.ToLower(rawURL)
		if strings.HasSuffix(lower, ".zip") {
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
		lower := strings.ToLower(archivePath)
		useZip = strings.HasSuffix(lower, ".zip")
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
		if err := os.MkdirAll(filepath.Dir(target), 0o755); err != nil {
			return err
		}
		rc, err := f.Open()
		if err != nil {
			return err
		}
		out, err := os.OpenFile(target, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, f.Mode()&0o755|0o644)
		if err != nil {
			rc.Close()
			return err
		}
		_, copyErr := io.Copy(out, io.LimitReader(rc, 32*1024*1024))
		out.Close()
		rc.Close()
		if copyErr != nil {
			return copyErr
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
			if err := os.MkdirAll(filepath.Dir(target), 0o755); err != nil {
				return err
			}
			out, err := os.OpenFile(target, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, os.FileMode(hdr.Mode)&0o755|0o644)
			if err != nil {
				return err
			}
			_, copyErr := io.Copy(out, io.LimitReader(tr, 32*1024*1024))
			out.Close()
			if copyErr != nil {
				return copyErr
			}
		}
	}
	return nil
}

func installPluginDirAtomic(pluginsDir, id, srcDir string) error {
	if err := os.MkdirAll(pluginsDir, 0o755); err != nil {
		return err
	}
	stageDir, err := os.MkdirTemp(pluginsDir, ".stage-"+id+"-*")
	if err != nil {
		return err
	}
	cleanupStage := true
	defer func() {
		if cleanupStage {
			_ = procutil.RemoveAll(stageDir)
		}
	}()

	if err := copyDirRecursive(srcDir, stageDir); err != nil {
		return err
	}
	// Verify copied directory still parses cleanly.
	if _, err := ParseManifest(stageDir); err != nil {
		return err
	}

	finalDir := filepath.Join(pluginsDir, id)
	backupDir := filepath.Join(pluginsDir, ".backup-"+id+"-"+fmt.Sprintf("%d", time.Now().UnixNano()))
	hadOld := false
	if _, err := os.Stat(finalDir); err == nil {
		if err := procutil.RenameWithRetry(finalDir, backupDir); err != nil {
			return err
		}
		hadOld = true
	}
	if err := procutil.RenameWithRetry(stageDir, finalDir); err != nil {
		if hadOld {
			_ = procutil.RenameWithRetry(backupDir, finalDir)
		}
		return err
	}
	cleanupStage = false
	if hadOld {
		_ = procutil.RemoveAll(backupDir)
	}
	return nil
}

func walkPluginFiles(src string, visit func(string, string, os.DirEntry) error) error {
	return filepath.WalkDir(src, func(p string, d os.DirEntry, err error) error {
		if err != nil {
			return err
		}
		rel, err := filepath.Rel(src, p)
		if err != nil {
			return err
		}
		if rel == "." {
			return nil
		}
		// Skip .git metadata and macOS clutter.
		base := d.Name()
		if base == ".git" || base == ".DS_Store" {
			if d.IsDir() {
				return filepath.SkipDir
			}
			return nil
		}
		if d.Type()&os.ModeSymlink != 0 {
			return nil
		}
		return visit(p, rel, d)
	})
}

func copyDirRecursive(src, dst string) error {
	return walkPluginFiles(src, func(p, rel string, d os.DirEntry) error {
		target := filepath.Join(dst, rel)
		if d.IsDir() {
			return os.MkdirAll(target, 0o755)
		}
		info, err := d.Info()
		if err != nil {
			return err
		}
		if err := os.MkdirAll(filepath.Dir(target), 0o755); err != nil {
			return err
		}
		in, err := os.Open(p)
		if err != nil {
			return err
		}
		defer in.Close()
		out, err := os.OpenFile(target, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, info.Mode()&0o755|0o644)
		if err != nil {
			return err
		}
		_, copyErr := io.Copy(out, in)
		closeErr := out.Close()
		if copyErr != nil {
			return copyErr
		}
		return closeErr
	})
}

func builtinIDSet() map[string]bool {
	m := map[string]bool{}
	for _, sp := range runtime.BuiltinSpecs() {
		m[strings.ToLower(strings.TrimSpace(sp.ID))] = true
	}
	m["mock"] = true
	return m
}

func shortCommit(c string) string {
	c = strings.TrimSpace(c)
	if len(c) > 7 {
		return c[:7]
	}
	return c
}
