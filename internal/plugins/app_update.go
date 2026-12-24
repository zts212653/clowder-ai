package plugins

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/netproxy"
	"github.com/meow-club/clowder-ai-air/internal/procutil"
)

const (
	appUpdateCheckTimeout    = 30 * time.Second
	appUpdateDownloadTimeout = 10 * time.Minute
)

// AppUpdateCookie represents a browser cookie captured for an authenticated app update source.
type AppUpdateCookie struct {
	Name     string `json:"name"`
	Value    string `json:"value"`
	Domain   string `json:"domain,omitempty"`
	Path     string `json:"path,omitempty"`
	Secure   bool   `json:"secure,omitempty"`
	HTTPOnly bool   `json:"httpOnly,omitempty"`
}

// AppUpdateAuthSession stores ephemeral browser credentials captured for a plugin app update source.
// Persisted on disk with mode 0600 and never exposed in status responses or logs.
type AppUpdateAuthSession struct {
	Cookies    []AppUpdateCookie `json:"cookies,omitempty"`
	Storage    map[string]string `json:"storage,omitempty"`
	CapturedAt string            `json:"capturedAt,omitempty"`
}

// IsEmpty reports whether the session contains neither cookies nor storage entries.
func (s *AppUpdateAuthSession) IsEmpty() bool {
	return s == nil || (len(s.Cookies) == 0 && len(s.Storage) == 0)
}

// AppUpdateAsset mirrors a downloadable release asset returned by a plugin update source.
type AppUpdateAsset struct {
	Name               string `json:"name"`
	BrowserDownloadURL string `json:"browser_download_url,omitempty"`
	Size               int64  `json:"size,omitempty"`
	ID                 string `json:"id,omitempty"`
	SHA256             string `json:"sha256,omitempty"`
}

// UnmarshalJSON accepts both string and numeric IDs from plugin update sources.
func (a *AppUpdateAsset) UnmarshalJSON(data []byte) error {
	type alias AppUpdateAsset
	aux := struct {
		ID json.RawMessage `json:"id,omitempty"`
		*alias
	}{alias: (*alias)(a)}
	if err := json.Unmarshal(data, &aux); err != nil {
		return err
	}
	id, err := unmarshalFlexiblePluginJSONID(aux.ID)
	if err != nil {
		return fmt.Errorf("app update asset id: %w", err)
	}
	a.ID = id
	return nil
}

// AppUpdateRelease mirrors a release entry returned by a plugin update source.
type AppUpdateRelease struct {
	TagName     string           `json:"tag_name"`
	Name        string           `json:"name,omitempty"`
	HTMLURL     string           `json:"html_url,omitempty"`
	Body        string           `json:"body,omitempty"`
	PublishedAt string           `json:"published_at,omitempty"`
	Draft       bool             `json:"draft,omitempty"`
	Prerelease  bool             `json:"prerelease,omitempty"`
	ID          string           `json:"id,omitempty"`
	Assets      []AppUpdateAsset `json:"assets,omitempty"`
}

// UnmarshalJSON accepts both string and numeric IDs from plugin update sources.
func (r *AppUpdateRelease) UnmarshalJSON(data []byte) error {
	type alias AppUpdateRelease
	aux := struct {
		ID json.RawMessage `json:"id,omitempty"`
		*alias
	}{alias: (*alias)(r)}
	if err := json.Unmarshal(data, &aux); err != nil {
		return err
	}
	id, err := unmarshalFlexiblePluginJSONID(aux.ID)
	if err != nil {
		return fmt.Errorf("app update release id: %w", err)
	}
	r.ID = id
	return nil
}

func unmarshalFlexiblePluginJSONID(raw json.RawMessage) (string, error) {
	trimmed := strings.TrimSpace(string(raw))
	if trimmed == "" || trimmed == "null" {
		return "", nil
	}
	if trimmed[0] == '"' {
		var s string
		if err := json.Unmarshal(raw, &s); err != nil {
			return "", err
		}
		return s, nil
	}
	if trimmed[0] == '-' || (trimmed[0] >= '0' && trimmed[0] <= '9') {
		dec := json.NewDecoder(strings.NewReader(trimmed))
		dec.UseNumber()
		var num json.Number
		if err := dec.Decode(&num); err != nil {
			return "", err
		}
		return num.String(), nil
	}
	return "", fmt.Errorf("unsupported JSON id value: %s", trimmed)
}

// ErrAppUpdateAuthCancelled signals that the user cancelled an interactive auth flow.
var ErrAppUpdateAuthCancelled = errors.New("已取消登录")

// ErrAppUpdateAuthRequired signals that the plugin update source requires user authentication.
type ErrAppUpdateAuthRequired struct {
	Message string
}

func (e *ErrAppUpdateAuthRequired) Error() string {
	if strings.TrimSpace(e.Message) != "" {
		return strings.TrimSpace(e.Message)
	}
	return "需要登录后才能访问更新源"
}

// ActiveAppUpdateProvider binds an enabled host extension's appUpdate spec and hook.
type ActiveAppUpdateProvider struct {
	PluginID   string
	PluginDir  string
	PluginsDir string
	Spec       HostAppUpdateSpec
	Hook       *HookSpec
}

// HasCheckHook reports whether this provider implements the `app_update_check` hook action.
func (p ActiveAppUpdateProvider) HasCheckHook() bool {
	return p.Hook.SupportsAction("app_update_check")
}

// HasDownloadHook reports whether this provider implements the `app_update_download` hook action.
func (p ActiveAppUpdateProvider) HasDownloadHook() bool {
	return p.Hook.SupportsAction("app_update_download")
}

// EffectiveSourceName returns the user-facing display name for this update source.
func (p ActiveAppUpdateProvider) EffectiveSourceName() string {
	if s := strings.TrimSpace(p.Spec.SourceName); s != "" {
		return s
	}
	return strings.TrimSpace(p.Spec.Provider)
}

// EffectiveAuthLabel returns the user-facing login button label.
func (p ActiveAppUpdateProvider) EffectiveAuthLabel() string {
	if p.Spec.Auth != nil && strings.TrimSpace(p.Spec.Auth.Label) != "" {
		return strings.TrimSpace(p.Spec.Auth.Label)
	}
	if name := p.EffectiveSourceName(); name != "" {
		return "登录 " + name + " 检查更新"
	}
	return "登录检查更新"
}

// EffectiveCookieURL returns the target URL used for reading cookies after login.
func (p ActiveAppUpdateProvider) EffectiveCookieURL() string {
	if p.Spec.Auth == nil {
		return ""
	}
	if u := strings.TrimSpace(p.Spec.Auth.CookieURL); u != "" {
		return u
	}
	parsed, err := url.Parse(strings.TrimSpace(p.Spec.Auth.LoginURL))
	if err != nil || parsed == nil || parsed.Scheme == "" || parsed.Host == "" {
		return strings.TrimSpace(p.Spec.Auth.LoginURL)
	}
	return parsed.Scheme + "://" + parsed.Host + "/"
}

// AuthSessionPath returns the private 0600 file path storing captured credentials for this plugin.
func (p ActiveAppUpdateProvider) AuthSessionPath() string {
	return AppUpdateAuthSessionPath(p.PluginsDir, p.PluginID)
}

// AppUpdateAuthSessionPath resolves the private 0600 auth session file path under pluginsDir.
func AppUpdateAuthSessionPath(pluginsDir, pluginID string) string {
	dir := strings.TrimSpace(pluginsDir)
	id := strings.ToLower(strings.TrimSpace(pluginID))
	if dir == "" || !validPluginIDRe.MatchString(id) {
		return ""
	}
	return filepath.Join(dir, ".auth", id+".json")
}

// LoadAuthSession reads the stored browser credentials for this provider (returns nil, nil if missing).
func (p ActiveAppUpdateProvider) LoadAuthSession() (*AppUpdateAuthSession, error) {
	return LoadAppUpdateAuthSession(p.PluginsDir, p.PluginID)
}

// SaveAuthSession atomically persists captured browser credentials with mode 0600.
func (p ActiveAppUpdateProvider) SaveAuthSession(sess *AppUpdateAuthSession) error {
	return SaveAppUpdateAuthSession(p.PluginsDir, p.PluginID, sess)
}

// ClearAuthSession removes stored credentials for this provider.
func (p ActiveAppUpdateProvider) ClearAuthSession() error {
	return ClearAppUpdateAuthSession(p.PluginsDir, p.PluginID)
}

// LoadAppUpdateAuthSession reads the merged 0600 credential JSON shared by pluginID.
func LoadAppUpdateAuthSession(pluginsDir, pluginID string) (*AppUpdateAuthSession, error) {
	return loadPluginSharedAuthSession(pluginsDir, pluginID)
}

// SaveAppUpdateAuthSession atomically merges and writes captured credentials with mode 0600.
func SaveAppUpdateAuthSession(pluginsDir, pluginID string, sess *AppUpdateAuthSession) error {
	return savePluginSharedAuthSession(pluginsDir, pluginID, sess)
}

// ClearAppUpdateAuthSession deletes all stored credentials for pluginID.
func ClearAppUpdateAuthSession(pluginsDir, pluginID string) error {
	return clearPluginSharedAuthSession(pluginsDir, pluginID)
}

func pluginAuthSessionPaths(pluginsDir, pluginID string, extra ...string) []string {
	primary := AppUpdateAuthSessionPath(pluginsDir, pluginID)
	seen := map[string]bool{}
	var paths []string
	add := func(fp string) {
		fp = strings.TrimSpace(fp)
		if fp == "" {
			return
		}
		key := procutil.PathKey(fp)
		if seen[key] {
			return
		}
		seen[key] = true
		paths = append(paths, fp)
	}
	add(primary)
	for _, fp := range extra {
		add(fp)
	}
	dir := strings.TrimSpace(pluginsDir)
	pid := strings.ToLower(strings.TrimSpace(pluginID))
	if dir != "" && validPluginIDRe.MatchString(pid) {
		authDir := filepath.Join(dir, ".auth")
		prefix := pid + "--"
		if entries, err := os.ReadDir(authDir); err == nil {
			for _, ent := range entries {
				if ent.IsDir() {
					continue
				}
				name := strings.ToLower(ent.Name())
				if strings.HasPrefix(name, prefix) && strings.HasSuffix(name, ".json") {
					add(filepath.Join(authDir, ent.Name()))
				}
			}
		}
	}
	return paths
}

func authCookieKey(c AppUpdateCookie) string {
	domain := strings.ToLower(strings.TrimPrefix(strings.TrimSpace(c.Domain), "."))
	p := strings.TrimSpace(c.Path)
	if p == "" {
		p = "/"
	}
	return domain + "\x00" + p + "\x00" + strings.ToLower(strings.TrimSpace(c.Name))
}

func mergeAuthSessions(base, incoming *AppUpdateAuthSession) *AppUpdateAuthSession {
	if base == nil || base.IsEmpty() {
		if incoming == nil || incoming.IsEmpty() {
			return nil
		}
		cp := *incoming
		cp.Cookies = append([]AppUpdateCookie(nil), incoming.Cookies...)
		if len(incoming.Storage) > 0 {
			cp.Storage = make(map[string]string, len(incoming.Storage))
			for k, v := range incoming.Storage {
				cp.Storage[k] = v
			}
		}
		return &cp
	}
	if incoming == nil || incoming.IsEmpty() {
		return mergeAuthSessions(nil, base)
	}

	cookieIdx := make(map[string]int, len(base.Cookies)+len(incoming.Cookies))
	cookies := make([]AppUpdateCookie, 0, len(base.Cookies)+len(incoming.Cookies))
	upsert := func(c AppUpdateCookie) {
		if strings.TrimSpace(c.Name) == "" {
			return
		}
		k := authCookieKey(c)
		if idx, ok := cookieIdx[k]; ok {
			cookies[idx] = c
		} else {
			cookieIdx[k] = len(cookies)
			cookies = append(cookies, c)
		}
	}
	for _, c := range base.Cookies {
		upsert(c)
	}
	for _, c := range incoming.Cookies {
		upsert(c)
	}

	var storage map[string]string
	if len(base.Storage) > 0 || len(incoming.Storage) > 0 {
		storage = make(map[string]string, len(base.Storage)+len(incoming.Storage))
		for k, v := range base.Storage {
			storage[k] = v
		}
		for k, v := range incoming.Storage {
			storage[k] = v
		}
	}

	capturedAt := strings.TrimSpace(incoming.CapturedAt)
	if capturedAt == "" {
		capturedAt = strings.TrimSpace(base.CapturedAt)
	}
	return &AppUpdateAuthSession{
		Cookies:    cookies,
		Storage:    storage,
		CapturedAt: capturedAt,
	}
}

func loadPluginSharedAuthSession(pluginsDir, pluginID string, extra ...string) (*AppUpdateAuthSession, error) {
	paths := pluginAuthSessionPaths(pluginsDir, pluginID, extra...)
	type datedSession struct {
		sess *AppUpdateAuthSession
		ts   time.Time
		idx  int
	}
	var found []datedSession
	var lastErr error
	for i, fp := range paths {
		sess, err := loadAuthSessionFile(fp)
		if err != nil {
			lastErr = err
			continue
		}
		if sess == nil || sess.IsEmpty() {
			continue
		}
		found = append(found, datedSession{sess: sess, ts: parseSessionCapturedAt(sess.CapturedAt), idx: i})
	}
	if len(found) == 0 {
		return nil, lastErr
	}
	// Merge oldest -> newest so freshest cookies/tokens override stale ones while
	// preserving distinct per-subdomain cookies and storage keys within the same plugin.
	sort.SliceStable(found, func(i, j int) bool {
		if !found[i].ts.Equal(found[j].ts) {
			return found[i].ts.Before(found[j].ts)
		}
		return found[i].idx > found[j].idx
	})
	var merged *AppUpdateAuthSession
	for _, item := range found {
		merged = mergeAuthSessions(merged, item.sess)
	}
	return merged, nil
}

func savePluginSharedAuthSession(pluginsDir, pluginID string, sess *AppUpdateAuthSession, extra ...string) error {
	if sess == nil || sess.IsEmpty() {
		return clearPluginSharedAuthSession(pluginsDir, pluginID, extra...)
	}
	if strings.TrimSpace(sess.CapturedAt) == "" {
		sess.CapturedAt = time.Now().UTC().Format(time.RFC3339)
	}
	existing, _ := loadPluginSharedAuthSession(pluginsDir, pluginID, extra...)
	merged := mergeAuthSessions(existing, sess)
	primary := AppUpdateAuthSessionPath(pluginsDir, pluginID)
	var firstErr error
	if primary != "" {
		if err := saveAuthSessionFile(primary, merged); err != nil {
			firstErr = err
		}
	}
	for _, fp := range extra {
		if fp == "" || (primary != "" && procutil.SamePath(fp, primary)) {
			continue
		}
		if err := saveAuthSessionFile(fp, merged); err != nil && firstErr == nil {
			firstErr = err
		}
	}
	return firstErr
}

func clearPluginSharedAuthSession(pluginsDir, pluginID string, extra ...string) error {
	paths := pluginAuthSessionPaths(pluginsDir, pluginID, extra...)
	var firstErr error
	for _, fp := range paths {
		if err := clearAuthSessionFile(fp); err != nil && firstErr == nil {
			firstErr = err
		}
	}
	return firstErr
}

func loadAuthSessionFile(fp string) (*AppUpdateAuthSession, error) {
	if fp == "" {
		return nil, nil
	}
	raw, err := os.ReadFile(fp)
	if err != nil {
		if os.IsNotExist(err) {
			return nil, nil
		}
		return nil, err
	}
	var sess AppUpdateAuthSession
	if err := json.Unmarshal(raw, &sess); err != nil {
		return nil, err
	}
	if sess.IsEmpty() {
		return nil, nil
	}
	return &sess, nil
}

func saveAuthSessionFile(fp string, sess *AppUpdateAuthSession) error {
	if fp == "" {
		return errors.New("invalid plugin auth session path")
	}
	if sess == nil || sess.IsEmpty() {
		return clearAuthSessionFile(fp)
	}
	if sess.CapturedAt == "" {
		sess.CapturedAt = time.Now().UTC().Format(time.RFC3339)
	}
	authDir := filepath.Dir(fp)
	if err := os.MkdirAll(authDir, 0o700); err != nil {
		return err
	}
	data, err := json.Marshal(sess)
	if err != nil {
		return err
	}
	tmp := fmt.Sprintf("%s.tmp.%d", fp, time.Now().UnixNano())
	if err := os.WriteFile(tmp, data, 0o600); err != nil {
		return err
	}
	_ = os.Chmod(tmp, 0o600)
	if err := procutil.RenameWithRetry(tmp, fp); err != nil {
		_ = procutil.Remove(fp)
		if err2 := procutil.RenameWithRetry(tmp, fp); err2 != nil {
			_ = procutil.Remove(tmp)
			return err2
		}
	}
	_ = os.Chmod(fp, 0o600)
	return nil
}

func clearAuthSessionFile(fp string) error {
	if fp == "" {
		return nil
	}
	if err := procutil.Remove(fp); err != nil && !os.IsNotExist(err) {
		return err
	}
	return nil
}

// AppUpdateCheckRequest is passed to a plugin's `app_update_check` hook.
type AppUpdateCheckRequest struct {
	CurrentVersion string `json:"currentVersion"`
	TargetVersion  string `json:"targetVersion,omitempty"`
	Channel        string `json:"channel,omitempty"`
	RuntimeKind    string `json:"runtimeKind,omitempty"`
	GOOS           string `json:"goos,omitempty"`
	GOARCH         string `json:"goarch,omitempty"`
}

// AppUpdateCheckResult is returned by a plugin's `app_update_check` hook.
type AppUpdateCheckResult struct {
	AuthRequired       bool                  `json:"authRequired,omitempty"`
	AuthMessage        string                `json:"authMessage,omitempty"`
	Release            *AppUpdateRelease     `json:"release,omitempty"`
	Releases           []AppUpdateRelease    `json:"releases,omitempty"`
	UpdatedCredentials *AppUpdateAuthSession `json:"updatedCredentials,omitempty"`
}

// Check invokes the plugin's `app_update_check` hook with any persisted credentials.
func (p ActiveAppUpdateProvider) Check(ctx context.Context, req AppUpdateCheckRequest) (AppUpdateCheckResult, error) {
	if !p.HasCheckHook() {
		return AppUpdateCheckResult{}, fmt.Errorf("应用更新源插件 %q 未声明 app_update_check Hook", p.PluginID)
	}
	creds, _ := p.LoadAuthSession()
	payload := map[string]any{
		"provider":       p.Spec.Provider,
		"sourceName":     p.EffectiveSourceName(),
		"releaseUrl":     p.Spec.ReleaseURL,
		"currentVersion": req.CurrentVersion,
		"targetVersion":  req.TargetVersion,
		"channel":        req.Channel,
		"runtimeKind":    req.RuntimeKind,
		"goos":           req.GOOS,
		"goarch":         req.GOARCH,
	}
	if creds != nil && !creds.IsEmpty() {
		payload["credentials"] = creds
	}
	raw, err := invokeStreamingHook(ctx, appUpdateCheckTimeout, p.PluginDir, p.PluginID, p.Hook, HookRequest{
		Action:  "app_update_check",
		Payload: payload,
	}, nil)
	if err != nil {
		return AppUpdateCheckResult{}, err
	}
	var res AppUpdateCheckResult
	if err := json.Unmarshal(raw, &res); err != nil {
		return AppUpdateCheckResult{}, fmt.Errorf("解析 app_update_check 返回失败: %w", err)
	}
	if res.UpdatedCredentials != nil && !res.UpdatedCredentials.IsEmpty() {
		_ = p.SaveAuthSession(res.UpdatedCredentials)
	}
	if res.AuthRequired {
		return res, &ErrAppUpdateAuthRequired{Message: res.AuthMessage}
	}
	if res.Release != nil && strings.TrimSpace(res.Release.HTMLURL) == "" {
		res.Release.HTMLURL = strings.TrimSpace(p.Spec.ReleaseURL)
	}
	for i := range res.Releases {
		if strings.TrimSpace(res.Releases[i].HTMLURL) == "" {
			res.Releases[i].HTMLURL = strings.TrimSpace(p.Spec.ReleaseURL)
		}
	}
	return res, nil
}

// AppUpdateDownloadRequest is passed to a plugin's `app_update_download` hook.
type AppUpdateDownloadRequest struct {
	Release     AppUpdateRelease `json:"release"`
	Asset       AppUpdateAsset   `json:"asset"`
	DestPath    string           `json:"destPath"`
	RuntimeKind string           `json:"runtimeKind,omitempty"`
	GOOS        string           `json:"goos,omitempty"`
	GOARCH      string           `json:"goarch,omitempty"`
}

// AppUpdateDownloadResult is returned by a plugin's `app_update_download` hook.
type AppUpdateDownloadResult struct {
	AuthRequired       bool                  `json:"authRequired,omitempty"`
	AuthMessage        string                `json:"authMessage,omitempty"`
	FilePath           string                `json:"filePath,omitempty"`
	SHA256             string                `json:"sha256,omitempty"`
	UpdatedCredentials *AppUpdateAuthSession `json:"updatedCredentials,omitempty"`
}

// Download invokes the plugin's `app_update_download` hook to fetch a release asset to req.DestPath.
func (p ActiveAppUpdateProvider) Download(ctx context.Context, req AppUpdateDownloadRequest) (AppUpdateDownloadResult, error) {
	if !p.HasDownloadHook() {
		return AppUpdateDownloadResult{}, fmt.Errorf("应用更新源插件 %q 未声明 app_update_download Hook", p.PluginID)
	}
	destAbs, err := filepath.Abs(strings.TrimSpace(req.DestPath))
	if err != nil || destAbs == "" {
		return AppUpdateDownloadResult{}, errors.New("invalid download destination path")
	}
	creds, _ := p.LoadAuthSession()
	payload := map[string]any{
		"provider":    p.Spec.Provider,
		"sourceName":  p.EffectiveSourceName(),
		"releaseUrl":  p.Spec.ReleaseURL,
		"release":     req.Release,
		"asset":       req.Asset,
		"destPath":    destAbs,
		"runtimeKind": req.RuntimeKind,
		"goos":        req.GOOS,
		"goarch":      req.GOARCH,
	}
	if creds != nil && !creds.IsEmpty() {
		payload["credentials"] = creds
	}
	raw, err := invokeStreamingHook(ctx, appUpdateDownloadTimeout, p.PluginDir, p.PluginID, p.Hook, HookRequest{
		Action:  "app_update_download",
		Payload: payload,
	}, nil)
	if err != nil {
		return AppUpdateDownloadResult{}, err
	}
	var res AppUpdateDownloadResult
	if err := json.Unmarshal(raw, &res); err != nil {
		return AppUpdateDownloadResult{}, fmt.Errorf("解析 app_update_download 返回失败: %w", err)
	}
	if res.UpdatedCredentials != nil && !res.UpdatedCredentials.IsEmpty() {
		_ = p.SaveAuthSession(res.UpdatedCredentials)
	}
	if res.AuthRequired {
		return res, &ErrAppUpdateAuthRequired{Message: res.AuthMessage}
	}
	st, err := os.Stat(destAbs)
	if err != nil || st.IsDir() || st.Size() == 0 {
		return AppUpdateDownloadResult{}, fmt.Errorf("应用更新源插件未生成有效下载文件: %s", filepath.Base(destAbs))
	}
	res.FilePath = destAbs
	res.SHA256 = strings.ToLower(strings.TrimSpace(res.SHA256))
	return res, nil
}

// DownloadWithAuth executes Download and, when onAuthRequired is non-nil and the
// provider reports ErrAppUpdateAuthRequired, captures a fresh auth session once
// and retries the download.
func (p ActiveAppUpdateProvider) DownloadWithAuth(
	ctx context.Context,
	req AppUpdateDownloadRequest,
	onAuthRequired func(ctx context.Context, prov ActiveAppUpdateProvider) (*AppUpdateAuthSession, error),
) (AppUpdateDownloadResult, error) {
	res, err := p.Download(ctx, req)
	var authErr *ErrAppUpdateAuthRequired
	if onAuthRequired != nil && errors.As(err, &authErr) {
		sess, capErr := onAuthRequired(ctx, p)
		if capErr != nil {
			if errors.Is(capErr, ErrAppUpdateAuthCancelled) {
				_ = p.ClearAuthSession()
				return AppUpdateDownloadResult{}, authErr
			}
			return AppUpdateDownloadResult{}, capErr
		}
		if saveErr := p.SaveAuthSession(sess); saveErr != nil {
			return AppUpdateDownloadResult{}, saveErr
		}
		res, err = p.Download(ctx, req)
	}
	if errors.As(err, &authErr) {
		_ = p.ClearAuthSession()
	}
	return res, err
}

// LoadActiveAppUpdateProvider loads the first enabled plugin declaring host.appUpdate
// from the user's plugins directory (plus bundled plugins directories).
func LoadActiveAppUpdateProvider(dataPath string) (ActiveAppUpdateProvider, bool) {
	if strings.TrimSpace(dataPath) == "" {
		return ActiveAppUpdateProvider{}, false
	}
	pm := NewManager(DefaultPluginsDir(dataPath), nil)
	pm.SetBundledDirs(DefaultBundledPluginsDirs()...)
	pm.SetSystemCASyncer(netproxy.InstallSystemCAEnv)
	pm.Reload()
	return pm.ActiveAppUpdateProvider()
}
