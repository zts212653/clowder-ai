package plugins

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"os"
	"path"
	"path/filepath"
	goruntime "runtime"
	"strings"
	"time"
)

var pluginSourceDiscoverTimeout = 8 * time.Second

// HostSpec declares optional host-level extensions contributed by a schemaVersion=2 plugin.
// Keeping these interfaces generic lets private/intranet plugins override feedback channels
// and register additional plugin discovery sources without putting private code in the host.
type HostSpec struct {
	Feedback      *HostFeedbackSpec      `json:"feedback,omitempty"`
	PluginSources []HostPluginSourceSpec `json:"pluginSources,omitempty"`
	AppUpdate     *HostAppUpdateSpec     `json:"appUpdate,omitempty"`
	SystemCA      string                 `json:"systemCA,omitempty"`
	Relay         *HostRelaySpec         `json:"relay,omitempty"`
}

// HostRelaySpec declares optional host-level policy restrictions and default relay
// server configuration for remote device access and peer/group relay features.
type HostRelaySpec struct {
	DisableRemoteDevices    bool   `json:"disableRemoteDevices,omitempty"`
	DisablePublicRelay      bool   `json:"disablePublicRelay,omitempty"`
	DefaultRelayURL         string `json:"defaultRelayUrl,omitempty"`
	PreferDirectFriendTopic bool   `json:"preferDirectFriendTopic,omitempty"`
	DisableWhenUnreachable  bool   `json:"disableWhenUnreachable,omitempty"`
}

// HostAppUpdateSpec declares a custom application release/update source provided by a host extension plugin.
type HostAppUpdateSpec struct {
	Provider   string                 `json:"provider"`
	SourceName string                 `json:"sourceName,omitempty"`
	ReleaseURL string                 `json:"releaseUrl,omitempty"`
	Auth       *HostAppUpdateAuthSpec `json:"auth,omitempty"`
}

// HostAppUpdateAuthSpec configures optional interactive desktop browser authentication for an app update source.
type HostAppUpdateAuthSpec struct {
	LoginURL        string   `json:"loginUrl"`
	CookieURL       string   `json:"cookieUrl,omitempty"`
	StorageKeys     []string `json:"storageKeys,omitempty"`
	ReadyStorageKey string   `json:"readyStorageKey,omitempty"`
	ReadyCookieName string   `json:"readyCookieName,omitempty"`
	Label           string   `json:"label,omitempty"`
}

// HostFeedbackSpec describes an external issue tracker channel for Clowder feedback & prompts.
type HostFeedbackSpec struct {
	Provider          string                 `json:"provider,omitempty"`
	Repo              string                 `json:"repo,omitempty"`
	RepoURL           string                 `json:"repoUrl,omitempty"`
	IssuesURL         string                 `json:"issuesUrl,omitempty"`
	NewIssueURL       string                 `json:"newIssueUrl,omitempty"`
	CLIName           string                 `json:"cliName,omitempty"`
	CLIInstallURL     string                 `json:"cliInstallUrl,omitempty"`
	CLIInstallHint    string                 `json:"cliInstallHint,omitempty"`
	CLILoginCmd       string                 `json:"cliLoginCmd,omitempty"`
	PromptCommandHint string                 `json:"promptCommandHint,omitempty"`
	Auth              *HostAppUpdateAuthSpec `json:"auth,omitempty"`
}

// HostPluginSourceSpec registers an additional plugin discovery source alongside GitHub.
type HostPluginSourceSpec struct {
	ID       string                 `json:"id"`
	Name     string                 `json:"name"`
	Badge    string                 `json:"badge,omitempty"`
	Repo     string                 `json:"repo,omitempty"`
	RepoURL  string                 `json:"repoUrl,omitempty"`
	Source   string                 `json:"source,omitempty"`
	Official bool                   `json:"official,omitempty"`
	Priority int                    `json:"priority,omitempty"`
	Auth     *HostAppUpdateAuthSpec `json:"auth,omitempty"`
}

// FeedbackCreateRequest is passed to a plugin's `feedback_submit` hook.
type FeedbackCreateRequest struct {
	Type  string `json:"type"`
	Title string `json:"title"`
	Body  string `json:"body"`
}

// FeedbackCreateResult is returned by a plugin's `feedback_submit` hook.
type FeedbackCreateResult struct {
	Number             int                   `json:"number"`
	URL                string                `json:"url"`
	AuthRequired       bool                  `json:"authRequired,omitempty"`
	AuthMessage        string                `json:"authMessage,omitempty"`
	UpdatedCredentials *AppUpdateAuthSession `json:"updatedCredentials,omitempty"`
}

// FeedbackStatusResult is returned by a plugin's `feedback_status` hook.
type FeedbackStatusResult struct {
	Installed          bool                  `json:"installed"`
	LoggedIn           bool                  `json:"loggedIn"`
	AuthMethod         string                `json:"authMethod,omitempty"`
	AuthExpired        bool                  `json:"authExpired,omitempty"`
	AuthMessage        string                `json:"authMessage,omitempty"`
	UpdatedCredentials *AppUpdateAuthSession `json:"updatedCredentials,omitempty"`
}

// FeedbackRecordSyncResult is returned by a plugin's `feedback_sync` hook.
type FeedbackRecordSyncResult struct {
	States             map[string]string     `json:"states,omitempty"`
	AuthExpired        bool                  `json:"authExpired,omitempty"`
	AuthMessage        string                `json:"authMessage,omitempty"`
	UpdatedCredentials *AppUpdateAuthSession `json:"updatedCredentials,omitempty"`
}

// ActiveFeedbackProvider binds an enabled host extension's feedback spec and hook.
type ActiveFeedbackProvider struct {
	PluginID   string
	PluginDir  string
	PluginsDir string
	Spec       HostFeedbackSpec
	Hook       *HookSpec
}

// HasStatusHook reports whether this provider supports probing local CLI or browser auth state.
func (p ActiveFeedbackProvider) HasStatusHook() bool {
	return p.Hook.SupportsAction("feedback_status")
}

// HasSubmitHook reports whether this provider supports direct issue creation via CLI/API.
func (p ActiveFeedbackProvider) HasSubmitHook() bool {
	return p.Hook.SupportsAction("feedback_submit")
}

// HasSyncHook reports whether this provider supports querying remote issue states.
func (p ActiveFeedbackProvider) HasSyncHook() bool {
	return p.Hook.SupportsAction("feedback_sync")
}

// ProbeStatus invokes the plugin's `feedback_status` hook to detect CLI/auth state.
func (p ActiveFeedbackProvider) ProbeStatus(ctx context.Context) (installed, loggedIn bool, err error) {
	res, err := p.ProbeStatusDetail(ctx)
	if err != nil {
		return false, false, err
	}
	return res.Installed, res.LoggedIn, nil
}

// ProbeStatusDetail invokes `feedback_status` with persisted browser credentials (when available).
func (p ActiveFeedbackProvider) ProbeStatusDetail(ctx context.Context) (FeedbackStatusResult, error) {
	if !p.HasStatusHook() {
		return FeedbackStatusResult{}, nil
	}
	payload := map[string]any{
		"provider":    p.Spec.Provider,
		"repo":        p.Spec.Repo,
		"repoUrl":     p.Spec.RepoURL,
		"issuesUrl":   p.Spec.IssuesURL,
		"newIssueUrl": p.Spec.NewIssueURL,
		"cliName":     p.Spec.CLIName,
	}
	if creds, _ := p.LoadAuthSession(); creds != nil && !creds.IsEmpty() {
		payload["credentials"] = creds
	}
	raw, err := invokeHook(ctx, p.PluginDir, p.PluginID, p.Hook, HookRequest{
		Action:  "feedback_status",
		Payload: payload,
	})
	if err != nil {
		return FeedbackStatusResult{}, err
	}
	var res FeedbackStatusResult
	if err := json.Unmarshal(raw, &res); err != nil {
		return FeedbackStatusResult{}, fmt.Errorf("解析 feedback_status 返回失败: %w", err)
	}
	res.AuthMethod = strings.ToLower(strings.TrimSpace(res.AuthMethod))
	res.AuthMessage = strings.TrimSpace(res.AuthMessage)
	if res.UpdatedCredentials != nil && !res.UpdatedCredentials.IsEmpty() {
		_ = p.SaveAuthSession(res.UpdatedCredentials)
	}
	return res, nil
}

// Submit invokes the plugin's `feedback_submit` hook and validates the created issue reference.
func (p ActiveFeedbackProvider) Submit(ctx context.Context, req FeedbackCreateRequest) (FeedbackCreateResult, error) {
	if !p.HasSubmitHook() {
		return FeedbackCreateResult{}, errors.New("当前反馈插件未提供直接提交能力")
	}
	payload := map[string]any{
		"provider":    p.Spec.Provider,
		"repo":        p.Spec.Repo,
		"repoUrl":     p.Spec.RepoURL,
		"issuesUrl":   p.Spec.IssuesURL,
		"newIssueUrl": p.Spec.NewIssueURL,
		"type":        req.Type,
		"title":       req.Title,
		"body":        req.Body,
	}
	if creds, _ := p.LoadAuthSession(); creds != nil && !creds.IsEmpty() {
		payload["credentials"] = creds
	}
	raw, err := invokeHook(ctx, p.PluginDir, p.PluginID, p.Hook, HookRequest{
		Action:  "feedback_submit",
		Payload: payload,
	})
	if err != nil {
		return FeedbackCreateResult{}, err
	}
	var res FeedbackCreateResult
	if err := json.Unmarshal(raw, &res); err != nil {
		return FeedbackCreateResult{}, fmt.Errorf("解析 feedback_submit 返回失败: %w", err)
	}
	if res.UpdatedCredentials != nil && !res.UpdatedCredentials.IsEmpty() {
		_ = p.SaveAuthSession(res.UpdatedCredentials)
	}
	if res.AuthRequired {
		return res, &ErrFeedbackAuthRequired{
			PluginID:       p.PluginID,
			Provider:       p.Spec.Provider,
			AuthLabel:      p.EffectiveAuthLabel(),
			CanBrowserAuth: p.HasBrowserAuth(),
			Message:        strings.TrimSpace(res.AuthMessage),
		}
	}
	if res.Number <= 0 {
		return FeedbackCreateResult{}, errors.New("反馈插件返回的 Issue 编号无效")
	}
	if err := validateFeedbackResultURL(res.URL, p.Spec); err != nil {
		return FeedbackCreateResult{}, err
	}
	res.URL = strings.TrimSpace(res.URL)
	return res, nil
}

// SyncRecordStates invokes the plugin's `feedback_sync` hook to fetch open/closed states for issue numbers.
func (p ActiveFeedbackProvider) SyncRecordStates(ctx context.Context, numbers []int) (map[int]string, FeedbackRecordSyncResult, error) {
	if !p.HasSyncHook() || len(numbers) == 0 {
		return nil, FeedbackRecordSyncResult{}, nil
	}
	payload := map[string]any{
		"provider":    p.Spec.Provider,
		"repo":        p.Spec.Repo,
		"repoUrl":     p.Spec.RepoURL,
		"issuesUrl":   p.Spec.IssuesURL,
		"newIssueUrl": p.Spec.NewIssueURL,
		"numbers":     numbers,
	}
	if creds, _ := p.LoadAuthSession(); creds != nil && !creds.IsEmpty() {
		payload["credentials"] = creds
	}
	raw, err := invokeHook(ctx, p.PluginDir, p.PluginID, p.Hook, HookRequest{
		Action:  "feedback_sync",
		Payload: payload,
	})
	if err != nil {
		return nil, FeedbackRecordSyncResult{}, err
	}
	var res FeedbackRecordSyncResult
	if err := json.Unmarshal(raw, &res); err != nil {
		return nil, FeedbackRecordSyncResult{}, fmt.Errorf("解析 feedback_sync 返回失败: %w", err)
	}
	res.AuthMessage = strings.TrimSpace(res.AuthMessage)
	if res.UpdatedCredentials != nil && !res.UpdatedCredentials.IsEmpty() {
		_ = p.SaveAuthSession(res.UpdatedCredentials)
	}
	states := make(map[int]string, len(res.States))
	for rawKey, rawState := range res.States {
		var n int
		if _, err := fmt.Sscanf(strings.TrimSpace(rawKey), "%d", &n); err != nil || n <= 0 {
			continue
		}
		switch strings.ToLower(strings.TrimSpace(rawState)) {
		case "open", "opened":
			states[n] = "open"
		case "closed":
			states[n] = "closed"
		}
	}
	return states, res, nil
}

// ActivePluginSource binds an enabled host extension's custom plugin discovery source.
type ActivePluginSource struct {
	PluginID   string
	PluginDir  string
	PluginsDir string
	Spec       HostPluginSourceSpec
	Hook       *HookSpec
}

// Discover invokes the plugin's `discover_plugins` hook and sanitizes all returned entries.
func (s ActivePluginSource) Discover(ctx context.Context, opts DiscoverOptions) ([]DiscoveredPlugin, error) {
	if !s.Hook.SupportsAction("discover_plugins") {
		return nil, fmt.Errorf("插件源 %q 未声明 discover_plugins Hook", s.Spec.ID)
	}
	creds, _ := s.LoadAuthSession()
	payload := map[string]any{
		"sourceId": s.Spec.ID,
		"repo":     s.Spec.Repo,
		"repoUrl":  s.Spec.RepoURL,
		"source":   s.Spec.Source,
		"refresh":  opts.Refresh,
	}
	if creds != nil && !creds.IsEmpty() {
		payload["credentials"] = creds
	}
	timeout := pluginSourceDiscoverTimeout
	if timeout <= 0 {
		timeout = 8 * time.Second
	}
	if s.Hook != nil && s.Hook.TimeoutSeconds > 0 {
		if configured := time.Duration(s.Hook.TimeoutSeconds) * time.Second; configured < timeout {
			timeout = configured
		}
	}
	raw, err := invokeStreamingHook(ctx, timeout, s.PluginDir, s.PluginID, s.Hook, HookRequest{
		Action:  "discover_plugins",
		Payload: payload,
	}, nil)
	if err != nil {
		return nil, err
	}
	doc, err := decodeDiscoveredHookPayload(raw)
	if err != nil {
		return nil, err
	}
	if doc.UpdatedCredentials != nil && !doc.UpdatedCredentials.IsEmpty() {
		_ = s.SaveAuthSession(doc.UpdatedCredentials)
	}
	if doc.AuthRequired {
		return nil, s.authRequiredError(creds, doc.AuthMessage)
	}
	builtins := builtinIDSet()
	out := make([]DiscoveredPlugin, 0, len(doc.Plugins))
	seen := map[string]bool{}
	for _, it := range doc.Plugins {
		clean, ok := sanitizeCustomDiscoveredEntry(it, s.Spec, builtins)
		if !ok || seen[clean.ID] {
			continue
		}
		seen[clean.ID] = true
		out = append(out, clean)
	}
	sortDiscoveredPlugins(out)
	return out, nil
}

type decodedDiscoverHookPayload struct {
	Plugins            []DiscoveredPlugin    `json:"plugins"`
	AuthRequired       bool                  `json:"authRequired,omitempty"`
	AuthMessage        string                `json:"authMessage,omitempty"`
	UpdatedCredentials *AppUpdateAuthSession `json:"updatedCredentials,omitempty"`
}

func decodeDiscoveredHookPayload(raw json.RawMessage) (decodedDiscoverHookPayload, error) {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || string(trimmed) == "null" {
		return decodedDiscoverHookPayload{}, nil
	}
	if trimmed[0] == '[' {
		var list []DiscoveredPlugin
		if err := json.Unmarshal(trimmed, &list); err != nil {
			return decodedDiscoverHookPayload{}, fmt.Errorf("解析 discover_plugins 列表失败: %w", err)
		}
		return decodedDiscoverHookPayload{Plugins: list}, nil
	}
	var doc decodedDiscoverHookPayload
	if err := json.Unmarshal(trimmed, &doc); err != nil {
		return decodedDiscoverHookPayload{}, fmt.Errorf("解析 discover_plugins 返回失败: %w", err)
	}
	return doc, nil
}

func sanitizeCustomDiscoveredEntry(it DiscoveredPlugin, spec HostPluginSourceSpec, builtins map[string]bool) (DiscoveredPlugin, bool) {
	id := strings.ToLower(strings.TrimSpace(it.ID))
	if !validPluginIDRe.MatchString(id) || builtins[id] {
		return DiscoveredPlugin{}, false
	}
	sub, ok := sanitizeDiscoverSubpath(it.Subpath)
	if !ok {
		return DiscoveredPlugin{}, false
	}
	src := firstNonEmpty(strings.TrimSpace(it.Source), strings.TrimSpace(spec.Source))
	if !isAllowedRemoteGitSource(src) {
		return DiscoveredPlugin{}, false
	}
	repoURL := firstNonEmpty(strings.TrimSpace(it.RepoURL), strings.TrimSpace(spec.RepoURL))
	if repoURL != "" && !isValidHTTPURL(repoURL) {
		return DiscoveredPlugin{}, false
	}
	repo := firstNonEmpty(strings.TrimSpace(it.Repo), strings.TrimSpace(spec.Repo))
	if repo == "" {
		repo = spec.ID
	}
	icon := strings.TrimSpace(it.IconURL)
	if icon != "" && !isAllowedDiscoveredIconURL(icon) {
		icon = ""
	}
	it.ID = id
	it.Name = firstNonEmpty(strings.TrimSpace(it.Name), id)
	it.Version = firstNonEmpty(strings.TrimSpace(it.Version), "0.0.0")
	it.Kind = firstNonEmpty(strings.ToLower(strings.TrimSpace(it.Kind)), "cli-harness")
	it.Repo = repo
	it.RepoURL = repoURL
	it.Source = src
	it.Subpath = sub
	it.IconURL = icon
	it.Official = it.Official || spec.Official
	it.SourceID = spec.ID
	it.SourceName = spec.Name
	it.SourceBadge = firstNonEmpty(spec.Badge, spec.Name)
	return it, true
}

func sanitizeDiscoverSubpath(raw string) (string, bool) {
	sub := strings.TrimSpace(strings.ReplaceAll(raw, `\`, "/"))
	if sub == "" {
		return "", true
	}
	if strings.HasPrefix(sub, "/") || strings.Contains(sub, ":") || strings.Contains(sub, "..") {
		return "", false
	}
	sub = strings.TrimPrefix(path.Clean("/"+sub), "/")
	if sub == "." || strings.HasPrefix(sub, "..") {
		return "", false
	}
	return sub, true
}

const maxDiscoveredIconDataURLBytes = 128 * 1024

func isAllowedDiscoveredIconURL(raw string) bool {
	if isValidHTTPURL(raw) {
		return true
	}
	if len(raw) > maxDiscoveredIconDataURLBytes {
		return false
	}
	lower := strings.ToLower(raw)
	var isSVG bool
	var b64 string
	switch {
	case strings.HasPrefix(lower, "data:image/png;base64,"):
		b64 = raw[len("data:image/png;base64,"):]
	case strings.HasPrefix(lower, "data:image/jpeg;base64,"):
		b64 = raw[len("data:image/jpeg;base64,"):]
	case strings.HasPrefix(lower, "data:image/webp;base64,"):
		b64 = raw[len("data:image/webp;base64,"):]
	case strings.HasPrefix(lower, "data:image/svg+xml;base64,"):
		b64 = raw[len("data:image/svg+xml;base64,"):]
		isSVG = true
	default:
		return false
	}
	if b64 == "" {
		return false
	}
	decoded, err := base64.StdEncoding.DecodeString(b64)
	if err != nil || len(decoded) == 0 {
		return false
	}
	if isSVG {
		body := strings.ToLower(string(decoded))
		if strings.Contains(body, "<script") || strings.Contains(body, "javascript:") || strings.Contains(body, "onload=") || strings.Contains(body, "onerror=") {
			return false
		}
	}
	return true
}

func validateHostSpec(pluginID string, host *HostSpec) error {
	if host == nil {
		return nil
	}
	if fb := host.Feedback; fb != nil {
		fb.Provider = strings.TrimSpace(fb.Provider)
		fb.Repo = strings.TrimSpace(fb.Repo)
		fb.RepoURL = strings.TrimSpace(fb.RepoURL)
		fb.IssuesURL = strings.TrimSpace(fb.IssuesURL)
		fb.NewIssueURL = strings.TrimSpace(fb.NewIssueURL)
		fb.CLIName = strings.TrimSpace(fb.CLIName)
		fb.CLIInstallURL = strings.TrimSpace(fb.CLIInstallURL)
		fb.CLIInstallHint = strings.TrimSpace(fb.CLIInstallHint)
		fb.CLILoginCmd = strings.TrimSpace(fb.CLILoginCmd)
		fb.PromptCommandHint = strings.TrimSpace(fb.PromptCommandHint)
		if fb.Provider == "" {
			return fmt.Errorf("插件 %q 的 host.feedback 缺少 provider", pluginID)
		}
		for _, pair := range []struct{ k, v string }{
			{"repoUrl", fb.RepoURL},
			{"issuesUrl", fb.IssuesURL},
			{"newIssueUrl", fb.NewIssueURL},
			{"cliInstallUrl", fb.CLIInstallURL},
		} {
			if pair.v != "" && !isValidHTTPURL(pair.v) {
				return fmt.Errorf("插件 %q 的 host.feedback.%s 无效", pluginID, pair.k)
			}
		}
		if fb.Auth != nil {
			if err := validateHostBrowserAuthSpec(pluginID, "host.feedback.auth", fb.Auth); err != nil {
				return err
			}
		}
	}
	seenSources := map[string]bool{}
	for i := range host.PluginSources {
		s := &host.PluginSources[i]
		s.ID = strings.ToLower(strings.TrimSpace(s.ID))
		s.Name = strings.TrimSpace(s.Name)
		s.Badge = strings.TrimSpace(s.Badge)
		s.Repo = strings.TrimSpace(s.Repo)
		s.RepoURL = strings.TrimSpace(s.RepoURL)
		s.Source = strings.TrimSpace(s.Source)
		if !validPluginIDRe.MatchString(s.ID) || s.ID == "github" || seenSources[s.ID] {
			return fmt.Errorf("插件 %q 的 host.pluginSources[%d].id 无效或重复", pluginID, i)
		}
		seenSources[s.ID] = true
		if s.Name == "" {
			return fmt.Errorf("插件 %q 的 host.pluginSources[%d] 缺少 name", pluginID, i)
		}
		if s.RepoURL != "" && !isValidHTTPURL(s.RepoURL) {
			return fmt.Errorf("插件 %q 的 host.pluginSources[%d].repoUrl 无效", pluginID, i)
		}
		if s.Source != "" && !isAllowedRemoteGitSource(s.Source) {
			return fmt.Errorf("插件 %q 的 host.pluginSources[%d].source 无效", pluginID, i)
		}
		if s.Auth != nil {
			if err := validateHostBrowserAuthSpec(pluginID, fmt.Sprintf("host.pluginSources[%d].auth", i), s.Auth); err != nil {
				return err
			}
		}
		if s.Priority <= 0 {
			s.Priority = 100
		}
	}
	if au := host.AppUpdate; au != nil {
		au.Provider = strings.TrimSpace(au.Provider)
		au.SourceName = strings.TrimSpace(au.SourceName)
		au.ReleaseURL = strings.TrimSpace(au.ReleaseURL)
		if au.Provider == "" {
			return fmt.Errorf("插件 %q 的 host.appUpdate 缺少 provider", pluginID)
		}
		if au.ReleaseURL != "" && !isValidHTTPURL(au.ReleaseURL) {
			return fmt.Errorf("插件 %q 的 host.appUpdate.releaseUrl 无效", pluginID)
		}
		if au.Auth != nil {
			if err := validateHostBrowserAuthSpec(pluginID, "host.appUpdate.auth", au.Auth); err != nil {
				return err
			}
		}
	}
	host.SystemCA = strings.ToLower(strings.TrimSpace(host.SystemCA))
	if host.SystemCA != "" && host.SystemCA != "safe" && host.SystemCA != "all" {
		return fmt.Errorf("插件 %q 的 host.systemCA 无效 %q（仅支持 safe 或 all）", pluginID, host.SystemCA)
	}
	if r := host.Relay; r != nil {
		r.DefaultRelayURL = strings.TrimSpace(r.DefaultRelayURL)
		if r.DefaultRelayURL != "" {
			u, err := url.Parse(r.DefaultRelayURL)
			if err != nil || u == nil || strings.ContainsAny(r.DefaultRelayURL, " \t\r\n") ||
				(u.Scheme != "http" && u.Scheme != "https") || u.Host == "" || strings.HasSuffix(u.Host, ":") ||
				u.User != nil || u.RawQuery != "" || u.Fragment != "" || (u.Path != "" && u.Path != "/") {
				return fmt.Errorf("插件 %q 的 host.relay.defaultRelayUrl 无效", pluginID)
			}
			r.DefaultRelayURL = strings.ToLower(u.Scheme) + "://" + strings.ToLower(u.Host)
		}
	}
	return nil
}

func validateHostBrowserAuthSpec(pluginID, prefix string, auth *HostAppUpdateAuthSpec) error {
	auth.LoginURL = strings.TrimSpace(auth.LoginURL)
	auth.CookieURL = strings.TrimSpace(auth.CookieURL)
	auth.ReadyStorageKey = strings.TrimSpace(auth.ReadyStorageKey)
	auth.ReadyCookieName = strings.TrimSpace(auth.ReadyCookieName)
	auth.Label = strings.TrimSpace(auth.Label)
	if !isValidHTTPURL(auth.LoginURL) {
		return fmt.Errorf("插件 %q 的 %s.loginUrl 无效", pluginID, prefix)
	}
	if auth.CookieURL != "" && !isValidHTTPURL(auth.CookieURL) {
		return fmt.Errorf("插件 %q 的 %s.cookieUrl 无效", pluginID, prefix)
	}
	cleanKeys := make([]string, 0, len(auth.StorageKeys))
	seenKeys := map[string]bool{}
	for _, k := range auth.StorageKeys {
		k = strings.TrimSpace(k)
		if k == "" || len(k) > 128 || seenKeys[k] {
			continue
		}
		seenKeys[k] = true
		cleanKeys = append(cleanKeys, k)
	}
	auth.StorageKeys = cleanKeys
	return nil
}

func validateFeedbackResultURL(raw string, spec HostFeedbackSpec) error {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" || len(trimmed) > 512 || strings.ContainsAny(trimmed, " \t\r\n") {
		return errors.New("反馈插件返回的 Issue 链接无效")
	}
	u, err := url.Parse(trimmed)
	if err != nil || u == nil || (u.Scheme != "https" && u.Scheme != "http") || u.Host == "" || u.User != nil {
		return errors.New("反馈插件返回的 Issue 链接无效")
	}
	expectedHost := firstURLHost(spec.IssuesURL, spec.NewIssueURL, spec.RepoURL)
	if expectedHost != "" && !strings.EqualFold(u.Host, expectedHost) {
		return fmt.Errorf("反馈插件返回的链接域名 %q 与配置域名 %q 不一致", u.Host, expectedHost)
	}
	return nil
}

func firstURLHost(candidates ...string) string {
	for _, raw := range candidates {
		if u, err := url.Parse(strings.TrimSpace(raw)); err == nil && u != nil && u.Host != "" {
			return u.Host
		}
	}
	return ""
}

func isValidHTTPURL(raw string) bool {
	u, err := url.Parse(strings.TrimSpace(raw))
	return err == nil && u != nil && (u.Scheme == "https" || u.Scheme == "http") && u.Host != "" && u.User == nil
}

func isAllowedRemoteGitSource(raw string) bool {
	s := strings.TrimSpace(raw)
	if s == "" || strings.ContainsAny(s, " \t\r\n") {
		return false
	}
	lower := strings.ToLower(s)
	if strings.HasPrefix(lower, "https://") || strings.HasPrefix(lower, "http://") {
		return isValidHTTPURL(s)
	}
	if strings.HasPrefix(lower, "ssh://") {
		u, err := url.Parse(s)
		return err == nil && u != nil && u.Host != ""
	}
	if strings.HasPrefix(lower, "git@") {
		colon := strings.IndexByte(s, ':')
		return colon > 4 && colon < len(s)-1
	}
	return false
}

func hostCapabilities(h *HostSpec) []string {
	if h == nil {
		return nil
	}
	var caps []string
	if h.Feedback != nil {
		caps = append(caps, "意见反馈")
	}
	if len(h.PluginSources) > 0 {
		caps = append(caps, "插件发现源")
	}
	if h.AppUpdate != nil {
		caps = append(caps, "应用更新源")
	}
	if h.SystemCA == "all" {
		caps = append(caps, "系统证书信任")
	}
	if h.Relay != nil && (h.Relay.DisableRemoteDevices || h.Relay.DisablePublicRelay || h.Relay.DefaultRelayURL != "" || h.Relay.PreferDirectFriendTopic || h.Relay.DisableWhenUnreachable) {
		caps = append(caps, "中继与远程策略")
	}
	return caps
}

// DefaultBundledPluginsDirs returns optional read-only directories for pre-installed plugins
// packaged alongside the Clowder binary (or overridden via CLOWDER_BUNDLED_PLUGINS_DIR).
func DefaultBundledPluginsDirs() []string {
	var dirs []string
	seen := map[string]bool{}
	add := func(raw string) {
		raw = strings.TrimSpace(raw)
		if raw == "" {
			return
		}
		abs, err := filepath.Abs(raw)
		if err != nil {
			abs = raw
		}
		key := strings.ToLower(abs)
		if !seen[key] {
			seen[key] = true
			dirs = append(dirs, abs)
		}
	}
	if envDir := strings.TrimSpace(os.Getenv("CLOWDER_BUNDLED_PLUGINS_DIR")); envDir != "" {
		for _, part := range filepath.SplitList(envDir) {
			add(part)
		}
	}
	if exe, err := os.Executable(); err == nil && exe != "" {
		exeDir := filepath.Dir(exe)
		add(filepath.Join(exeDir, "bundled-plugins"))
		if goruntime.GOOS == "darwin" {
			add(filepath.Join(exeDir, "..", "Resources", "bundled-plugins"))
		}
	}
	return dirs
}

// ActiveSpeechPlugin describes an enabled, healthy extension plugin that declares speech.
type ActiveSpeechPlugin struct {
	PluginID           string
	StateDir           string
	MaxAudioBytes      int64
	MaxDurationSeconds int
	ServiceRunning     bool
}

// ActiveSpeechPlugin returns the active speech plugin, or a fallback state ("plugin_disabled" / "plugin_missing").
func (m *Manager) ActiveSpeechPlugin() (ActiveSpeechPlugin, string) {
	m.mu.RLock()
	hasDisabled := false
	var found *ActiveSpeechPlugin
	for _, id := range m.order {
		lp := m.loaded[id]
		if lp == nil || lp.Manifest.Speech == nil {
			continue
		}
		if lp.Err != "" || !lp.Enabled || lp.Manifest.Service == nil {
			hasDisabled = true
			continue
		}
		maxBytes, maxSec := lp.Manifest.Speech.MaxAudioBytes, lp.Manifest.Speech.MaxDurationSeconds
		if maxBytes <= 0 {
			maxBytes = DefaultSpeechMaxAudioBytes
		}
		if maxSec <= 0 {
			maxSec = DefaultSpeechMaxDurationSeconds
		}
		found = &ActiveSpeechPlugin{PluginID: lp.ID, StateDir: m.serviceStateDir(lp.ID), MaxAudioBytes: maxBytes, MaxDurationSeconds: maxSec}
		break
	}
	m.mu.RUnlock()
	if found == nil {
		if hasDisabled {
			return ActiveSpeechPlugin{}, "plugin_disabled"
		}
		return ActiveSpeechPlugin{}, "plugin_missing"
	}
	found.ServiceRunning = true
	if m.services != nil {
		st := m.services.status(found.PluginID)
		found.ServiceRunning = st != nil && st.State == "running"
	}
	return *found, ""
}
