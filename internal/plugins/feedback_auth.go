package plugins

import (
	"fmt"
	"net/url"
	"path/filepath"
	"strings"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/netproxy"
)

// ErrFeedbackAuthRequired signals that the active feedback provider needs fresh browser/account auth.
type ErrFeedbackAuthRequired struct {
	PluginID       string `json:"pluginId"`
	Provider       string `json:"provider,omitempty"`
	AuthLabel      string `json:"authLabel,omitempty"`
	CanBrowserAuth bool   `json:"canBrowserAuth,omitempty"`
	Message        string `json:"message,omitempty"`
}

func (e *ErrFeedbackAuthRequired) Error() string {
	if strings.TrimSpace(e.Message) != "" {
		return strings.TrimSpace(e.Message)
	}
	if strings.TrimSpace(e.Provider) != "" {
		return fmt.Sprintf("需要登录 %s 后才能直接提交反馈", strings.TrimSpace(e.Provider))
	}
	return "需要登录后才能直接提交反馈"
}

// HasBrowserAuth reports whether this feedback provider declares desktop built-in browser authentication.
func (p ActiveFeedbackProvider) HasBrowserAuth() bool {
	return p.Spec.Auth != nil && strings.TrimSpace(p.Spec.Auth.LoginURL) != ""
}

// EffectiveAuthLabel returns the user-facing sign-in button label for this feedback provider.
func (p ActiveFeedbackProvider) EffectiveAuthLabel() string {
	if p.Spec.Auth != nil && strings.TrimSpace(p.Spec.Auth.Label) != "" {
		return strings.TrimSpace(p.Spec.Auth.Label)
	}
	if name := strings.TrimSpace(p.Spec.Provider); name != "" {
		return "登录 " + name
	}
	return "登录反馈通道"
}

// EffectiveCookieURL returns the target URL used for reading cookies after browser login.
func (p ActiveFeedbackProvider) EffectiveCookieURL() string {
	return effectiveAuthCookieURL(p.Spec.Auth)
}

func effectiveAuthCookieURL(auth *HostAppUpdateAuthSpec) string {
	if auth == nil {
		return ""
	}
	if u := strings.TrimSpace(auth.CookieURL); u != "" {
		return u
	}
	parsed, err := url.Parse(strings.TrimSpace(auth.LoginURL))
	if err != nil || parsed == nil || parsed.Scheme == "" || parsed.Host == "" {
		return strings.TrimSpace(auth.LoginURL)
	}
	return parsed.Scheme + "://" + parsed.Host + "/"
}

func effectiveAuthCookieHost(auth *HostAppUpdateAuthSpec) string {
	u, err := url.Parse(effectiveAuthCookieURL(auth))
	if err != nil || u == nil {
		return ""
	}
	return strings.ToLower(strings.TrimSpace(u.Hostname()))
}

// FeedbackAuthSessionPath resolves the private 0600 auth session path for a feedback provider.
func FeedbackAuthSessionPath(pluginsDir, pluginID string) string {
	dir := strings.TrimSpace(pluginsDir)
	pid := strings.ToLower(strings.TrimSpace(pluginID))
	if dir == "" || !validPluginIDRe.MatchString(pid) {
		return ""
	}
	return filepath.Join(dir, ".auth", pid+"--feedback.json")
}

// AuthSessionPath returns the private 0600 file path storing captured credentials for this feedback provider.
func (p ActiveFeedbackProvider) AuthSessionPath() string {
	return FeedbackAuthSessionPath(p.PluginsDir, p.PluginID)
}

func parseSessionCapturedAt(raw string) time.Time {
	t, err := time.Parse(time.RFC3339, strings.TrimSpace(raw))
	if err != nil {
		return time.Time{}
	}
	return t
}

// LoadAuthSession returns the merged browser session shared across this extension plugin.
func (p ActiveFeedbackProvider) LoadAuthSession() (*AppUpdateAuthSession, error) {
	extra := append([]string{p.AuthSessionPath()}, p.SiblingAuthPaths...)
	return loadPluginSharedAuthSession(p.PluginsDir, p.PluginID, extra...)
}

// SaveAuthSession atomically merges and persists captured browser credentials with mode 0600
// across the extension plugin so users only sign in once per SSO domain.
func (p ActiveFeedbackProvider) SaveAuthSession(sess *AppUpdateAuthSession) error {
	extra := append([]string{p.AuthSessionPath()}, p.SiblingAuthPaths...)
	return savePluginSharedAuthSession(p.PluginsDir, p.PluginID, sess, extra...)
}

// ClearAuthSession removes stored browser credentials across this extension plugin
// so an expired cookie cannot be re-read immediately.
func (p ActiveFeedbackProvider) ClearAuthSession() error {
	extra := append([]string{p.AuthSessionPath()}, p.SiblingAuthPaths...)
	return clearPluginSharedAuthSession(p.PluginsDir, p.PluginID, extra...)
}

// LoadActiveFeedbackProvider loads the active feedback provider from dataPath (plus bundled plugins).
// Used by desktop native auth capture so browser login URLs always come from validated on-disk manifests.
func LoadActiveFeedbackProvider(dataPath, pluginID string) (ActiveFeedbackProvider, bool) {
	if strings.TrimSpace(dataPath) == "" {
		return ActiveFeedbackProvider{}, false
	}
	pid := strings.ToLower(strings.TrimSpace(pluginID))
	pm := NewManager(DefaultPluginsDir(dataPath), nil)
	pm.SetBundledDirs(DefaultBundledPluginsDirs()...)
	pm.SetSystemCASyncer(netproxy.InstallSystemCAEnv)
	pm.Reload()
	prov, ok := pm.ActiveFeedbackProvider()
	if !ok {
		return ActiveFeedbackProvider{}, false
	}
	if pid != "" && prov.PluginID != pid {
		return ActiveFeedbackProvider{}, false
	}
	return prov, true
}
