package plugins

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/netproxy"
	"github.com/meow-club/clowder-ai-air/internal/procutil"
)

const (
	pluginSourceFetchTimeout   = 2 * time.Minute
	pluginSourceResolveTimeout = 30 * time.Second
)

// ErrPluginSourceAuthRequired signals that a custom plugin source requires user authentication.
type ErrPluginSourceAuthRequired struct {
	PluginID       string `json:"pluginId"`
	SourceID       string `json:"sourceId"`
	SourceName     string `json:"sourceName,omitempty"`
	AuthLabel      string `json:"authLabel,omitempty"`
	CanBrowserAuth bool   `json:"canBrowserAuth,omitempty"`
	Message        string `json:"message,omitempty"`
}

func (e *ErrPluginSourceAuthRequired) Error() string {
	if strings.TrimSpace(e.Message) != "" {
		return strings.TrimSpace(e.Message)
	}
	if strings.TrimSpace(e.SourceName) != "" {
		return fmt.Sprintf("需要登录后才能访问插件源 %s", strings.TrimSpace(e.SourceName))
	}
	return "需要登录后才能访问该插件源"
}

// PluginSourceAuthHint carries actionable sign-in metadata when a plugin check
// or update fails due to missing or expired plugin-source credentials.
type PluginSourceAuthHint struct {
	AuthRequired   bool   `json:"authRequired,omitempty"`
	AuthPluginID   string `json:"authPluginId,omitempty"`
	AuthSourceID   string `json:"authSourceId,omitempty"`
	AuthSourceName string `json:"authSourceName,omitempty"`
	AuthLabel      string `json:"authLabel,omitempty"`
	CanBrowserAuth bool   `json:"canBrowserAuth,omitempty"`
}

func pluginSourceAuthHintFromError(err error) PluginSourceAuthHint {
	var authErr *ErrPluginSourceAuthRequired
	if !errors.As(err, &authErr) || authErr == nil {
		return PluginSourceAuthHint{}
	}
	return PluginSourceAuthHint{
		AuthRequired:   true,
		AuthPluginID:   authErr.PluginID,
		AuthSourceID:   authErr.SourceID,
		AuthSourceName: authErr.SourceName,
		AuthLabel:      authErr.AuthLabel,
		CanBrowserAuth: authErr.CanBrowserAuth,
	}
}

func (s ActivePluginSource) authRequiredError(creds *AppUpdateAuthSession, message string) *ErrPluginSourceAuthRequired {
	if creds != nil && !creds.IsEmpty() {
		_ = s.ClearAuthSession()
	}
	return &ErrPluginSourceAuthRequired{
		PluginID:       s.PluginID,
		SourceID:       s.Spec.ID,
		SourceName:     s.Spec.Name,
		AuthLabel:      s.EffectiveAuthLabel(),
		CanBrowserAuth: s.Spec.Auth != nil,
		Message:        message,
	}
}

// EffectiveAuthLabel returns the user-facing login button label for this plugin source.
func (s ActivePluginSource) EffectiveAuthLabel() string {
	if s.Spec.Auth != nil && strings.TrimSpace(s.Spec.Auth.Label) != "" {
		return strings.TrimSpace(s.Spec.Auth.Label)
	}
	if name := strings.TrimSpace(s.Spec.Name); name != "" {
		return "登录 " + name
	}
	return "登录插件源"
}

// EffectiveCookieURL returns the target URL used for reading cookies after browser login.
func (s ActivePluginSource) EffectiveCookieURL() string {
	if s.Spec.Auth == nil {
		return ""
	}
	if u := strings.TrimSpace(s.Spec.Auth.CookieURL); u != "" {
		return u
	}
	parsed, err := url.Parse(strings.TrimSpace(s.Spec.Auth.LoginURL))
	if err != nil || parsed == nil || parsed.Scheme == "" || parsed.Host == "" {
		return strings.TrimSpace(s.Spec.Auth.LoginURL)
	}
	return parsed.Scheme + "://" + parsed.Host + "/"
}

// HasFetchHook reports whether this plugin source implements `fetch_plugin_source`.
func (s ActivePluginSource) HasFetchHook() bool {
	return s.Hook.SupportsAction("fetch_plugin_source")
}

// HasResolveRefHook reports whether this plugin source implements `resolve_plugin_ref`.
func (s ActivePluginSource) HasResolveRefHook() bool {
	return s.Hook.SupportsAction("resolve_plugin_ref")
}

// PluginSourceAuthSessionPath resolves the private 0600 auth session path for a plugin source.
func PluginSourceAuthSessionPath(pluginsDir, pluginID, sourceID string) string {
	dir := strings.TrimSpace(pluginsDir)
	pid := strings.ToLower(strings.TrimSpace(pluginID))
	sid := strings.ToLower(strings.TrimSpace(sourceID))
	if dir == "" || !validPluginIDRe.MatchString(pid) || !validPluginIDRe.MatchString(sid) {
		return ""
	}
	return filepath.Join(dir, ".auth", pid+"--source-"+sid+".json")
}

// AuthSessionPath returns the private 0600 file path storing captured credentials for this source.
func (s ActivePluginSource) AuthSessionPath() string {
	return PluginSourceAuthSessionPath(s.PluginsDir, s.PluginID, s.Spec.ID)
}

// LoadAuthSession reads stored browser credentials shared across this extension plugin (nil, nil if missing).
func (s ActivePluginSource) LoadAuthSession() (*AppUpdateAuthSession, error) {
	return loadPluginSharedAuthSession(s.PluginsDir, s.PluginID, s.AuthSessionPath())
}

// SaveAuthSession atomically merges and persists captured browser credentials with mode 0600.
func (s ActivePluginSource) SaveAuthSession(sess *AppUpdateAuthSession) error {
	return savePluginSharedAuthSession(s.PluginsDir, s.PluginID, sess, s.AuthSessionPath())
}

// ClearAuthSession removes stored browser credentials across this extension plugin.
func (s ActivePluginSource) ClearAuthSession() error {
	return clearPluginSharedAuthSession(s.PluginsDir, s.PluginID, s.AuthSessionPath())
}

// MatchesSourceURL reports whether rawURL refers to the repository served by this plugin source.
func (s ActivePluginSource) MatchesSourceURL(rawURL string) bool {
	target := canonicalSourceKey(rawURL)
	if target == "" {
		return false
	}
	for _, cand := range []string{s.Spec.Source, s.Spec.RepoURL} {
		if k := canonicalSourceKey(cand); k != "" && k == target {
			return true
		}
	}
	// Also match when rawURL points at the same repo path on either the Source or RepoURL host.
	if repo := strings.ToLower(strings.Trim(strings.TrimSpace(s.Spec.Repo), "/")); repo != "" {
		if host, repoPath, ok := splitSourceHostAndPath(rawURL); ok && repoPath == repo {
			for _, cand := range []string{s.Spec.Source, s.Spec.RepoURL} {
				if ch, _, cok := splitSourceHostAndPath(cand); cok && ch == host {
					return true
				}
			}
		}
	}
	return false
}

func canonicalSourceKey(raw string) string {
	host, repoPath, ok := splitSourceHostAndPath(raw)
	if !ok {
		return ""
	}
	return host + "/" + repoPath
}

func splitSourceHostAndPath(raw string) (host, repoPath string, ok bool) {
	s := strings.TrimSpace(raw)
	if s == "" {
		return "", "", false
	}
	if strings.HasPrefix(strings.ToLower(s), "git@") {
		rest := s[4:]
		colon := strings.IndexByte(rest, ':')
		if colon <= 0 || colon >= len(rest)-1 {
			return "", "", false
		}
		host = strings.ToLower(strings.TrimSpace(rest[:colon]))
		repoPath = strings.ToLower(strings.TrimSuffix(strings.Trim(strings.TrimSpace(rest[colon+1:]), "/"), ".git"))
		return host, repoPath, host != "" && repoPath != ""
	}
	u, err := url.Parse(s)
	if err != nil || u == nil || u.Host == "" {
		return "", "", false
	}
	host = strings.ToLower(strings.TrimSpace(u.Hostname()))
	repoPath = strings.ToLower(strings.TrimSuffix(strings.Trim(strings.TrimSpace(u.Path), "/"), ".git"))
	return host, repoPath, host != "" && repoPath != ""
}

// PluginSourceFetchRequest is passed to a plugin source's `fetch_plugin_source` hook.
type PluginSourceFetchRequest struct {
	SourceURL   string
	Subpath     string
	Ref         string
	DestDir     string
	ArchivePath string
}

// PluginSourceFetchResult is returned by a plugin source's `fetch_plugin_source` hook.
type PluginSourceFetchResult struct {
	AuthRequired       bool                  `json:"authRequired,omitempty"`
	AuthMessage        string                `json:"authMessage,omitempty"`
	Dir                string                `json:"dir,omitempty"`
	ArchivePath        string                `json:"archivePath,omitempty"`
	ArchiveFormat      string                `json:"archiveFormat,omitempty"`
	Commit             string                `json:"commit,omitempty"`
	UpdatedCredentials *AppUpdateAuthSession `json:"updatedCredentials,omitempty"`
}

// Fetch invokes the plugin source's `fetch_plugin_source` hook to download or clone a repository.
func (s ActivePluginSource) Fetch(ctx context.Context, req PluginSourceFetchRequest) (PluginSourceFetchResult, error) {
	if !s.HasFetchHook() {
		return PluginSourceFetchResult{}, fmt.Errorf("插件源 %q 未声明 fetch_plugin_source Hook", s.Spec.ID)
	}
	creds, _ := s.LoadAuthSession()
	payload := map[string]any{
		"sourceId":    s.Spec.ID,
		"repo":        s.Spec.Repo,
		"repoUrl":     s.Spec.RepoURL,
		"source":      firstNonEmpty(strings.TrimSpace(req.SourceURL), s.Spec.Source),
		"subpath":     strings.TrimSpace(req.Subpath),
		"ref":         strings.TrimSpace(req.Ref),
		"destDir":     req.DestDir,
		"archivePath": req.ArchivePath,
	}
	if creds != nil && !creds.IsEmpty() {
		payload["credentials"] = creds
	}
	raw, err := invokeStreamingHook(ctx, pluginSourceFetchTimeout, s.PluginDir, s.PluginID, s.Hook, HookRequest{
		Action:  "fetch_plugin_source",
		Payload: payload,
	}, nil)
	if err != nil {
		return PluginSourceFetchResult{}, err
	}
	var res PluginSourceFetchResult
	if err := json.Unmarshal(raw, &res); err != nil {
		return PluginSourceFetchResult{}, fmt.Errorf("解析 fetch_plugin_source 返回失败: %w", err)
	}
	if res.UpdatedCredentials != nil && !res.UpdatedCredentials.IsEmpty() {
		_ = s.SaveAuthSession(res.UpdatedCredentials)
	}
	if res.AuthRequired {
		return res, s.authRequiredError(creds, res.AuthMessage)
	}
	return res, nil
}

// PluginSourceResolveRefRequest is passed to a plugin source's `resolve_plugin_ref` hook.
type PluginSourceResolveRefRequest struct {
	SourceURL string
	Ref       string
}

// PluginSourceResolveRefResult is returned by a plugin source's `resolve_plugin_ref` hook.
type PluginSourceResolveRefResult struct {
	AuthRequired       bool                  `json:"authRequired,omitempty"`
	AuthMessage        string                `json:"authMessage,omitempty"`
	Commit             string                `json:"commit,omitempty"`
	UpdatedCredentials *AppUpdateAuthSession `json:"updatedCredentials,omitempty"`
}

// ResolveRef invokes the plugin source's `resolve_plugin_ref` hook to resolve remote commit SHA.
func (s ActivePluginSource) ResolveRef(ctx context.Context, req PluginSourceResolveRefRequest) (PluginSourceResolveRefResult, error) {
	if !s.HasResolveRefHook() {
		return PluginSourceResolveRefResult{}, fmt.Errorf("插件源 %q 未声明 resolve_plugin_ref Hook", s.Spec.ID)
	}
	creds, _ := s.LoadAuthSession()
	payload := map[string]any{
		"sourceId": s.Spec.ID,
		"repo":     s.Spec.Repo,
		"repoUrl":  s.Spec.RepoURL,
		"source":   firstNonEmpty(strings.TrimSpace(req.SourceURL), s.Spec.Source),
		"ref":      strings.TrimSpace(req.Ref),
	}
	if creds != nil && !creds.IsEmpty() {
		payload["credentials"] = creds
	}
	raw, err := invokeStreamingHook(ctx, pluginSourceResolveTimeout, s.PluginDir, s.PluginID, s.Hook, HookRequest{
		Action:  "resolve_plugin_ref",
		Payload: payload,
	}, nil)
	if err != nil {
		return PluginSourceResolveRefResult{}, err
	}
	var res PluginSourceResolveRefResult
	if err := json.Unmarshal(raw, &res); err != nil {
		return PluginSourceResolveRefResult{}, fmt.Errorf("解析 resolve_plugin_ref 返回失败: %w", err)
	}
	if res.UpdatedCredentials != nil && !res.UpdatedCredentials.IsEmpty() {
		_ = s.SaveAuthSession(res.UpdatedCredentials)
	}
	if res.AuthRequired {
		return res, s.authRequiredError(creds, res.AuthMessage)
	}
	return res, nil
}

// matchPluginSourceForURL finds an active plugin source matching rawURL.
func (m *Manager) matchPluginSourceForURL(rawURL string) (ActivePluginSource, bool) {
	for _, s := range m.ActivePluginSources() {
		if s.MatchesSourceURL(rawURL) {
			return s, true
		}
	}
	return ActivePluginSource{}, false
}

// fetchFromActivePluginSource delegates repository download to an active plugin source hook
// and safely unpacks any returned archive into destDir.
func (m *Manager) fetchFromActivePluginSource(ctx context.Context, ps ActivePluginSource, repoURL, subpath, ref, tmpDir string) (string, string, error) {
	destDir := filepath.Join(tmpDir, "repo")
	archivePath := filepath.Join(tmpDir, "source-archive")
	res, err := ps.Fetch(ctx, PluginSourceFetchRequest{
		SourceURL:   repoURL,
		Subpath:     subpath,
		Ref:         ref,
		DestDir:     destDir,
		ArchivePath: archivePath,
	})
	if err != nil {
		return "", "", err
	}
	commit := strings.TrimSpace(res.Commit)
	if ap := strings.TrimSpace(res.ArchivePath); ap != "" {
		if !procutil.SamePath(ap, archivePath) {
			return "", "", errors.New("插件源返回的压缩包路径不受信任")
		}
		if err := extractArchiveAndUnwrap(ap, destDir, strings.TrimSpace(res.ArchiveFormat)); err != nil {
			return "", "", err
		}
		return destDir, commit, nil
	}
	if dir := strings.TrimSpace(res.Dir); dir != "" {
		if !procutil.SamePath(dir, destDir) {
			return "", "", errors.New("插件源返回的目录路径不受信任")
		}
		st, err := os.Stat(destDir)
		if err != nil || !st.IsDir() {
			return "", "", fmt.Errorf("插件源未生成有效的目录: %s", destDir)
		}
		return destDir, commit, nil
	}
	if st, err := os.Stat(destDir); err == nil && st.IsDir() {
		return destDir, commit, nil
	}
	return "", "", fmt.Errorf("插件源 %s 未返回有效的插件源码", ps.Spec.Name)
}

// LoadActivePluginSource loads an enabled plugin source by pluginID and sourceID from dataPath
// (plus bundled plugin directories). Used by desktop native auth capture so browser login URLs
// always come from validated on-disk plugin manifests rather than untrusted frontend input.
func LoadActivePluginSource(dataPath, pluginID, sourceID string) (ActivePluginSource, bool) {
	if strings.TrimSpace(dataPath) == "" {
		return ActivePluginSource{}, false
	}
	pid := strings.ToLower(strings.TrimSpace(pluginID))
	sid := strings.ToLower(strings.TrimSpace(sourceID))
	if sid == "" {
		return ActivePluginSource{}, false
	}
	pm := NewManager(DefaultPluginsDir(dataPath), nil)
	pm.SetBundledDirs(DefaultBundledPluginsDirs()...)
	pm.SetSystemCASyncer(netproxy.InstallSystemCAEnv)
	pm.Reload()
	for _, src := range pm.ActivePluginSources() {
		if src.Spec.ID == sid && (pid == "" || src.PluginID == pid) {
			return src, true
		}
	}
	return ActivePluginSource{}, false
}
