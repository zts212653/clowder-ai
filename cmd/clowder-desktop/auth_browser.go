package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"runtime"
	"strings"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/opener"
	"github.com/meow-club/clowder-ai-air/internal/plugins"
)

func supportsPluginAuthBrowserPlatform() bool {
	return runtime.GOOS == "windows" || runtime.GOOS == "darwin"
}

const authBrowserDefaultTimeout = 5 * time.Minute

var (
	errAuthBrowserCancelled   = plugins.ErrAppUpdateAuthCancelled
	errAuthBrowserUnsupported = errors.New("当前系统暂不支持内置浏览器登录")
)

type authBrowserRequest struct {
	Title            string
	LoginURL         string
	CookieURL        string
	StorageKeys      []string
	ReadyStorageKey  string
	ReadyCookieName  string
	StaleCookieValue string
}

type authProbeResult struct {
	Origin  string            `json:"origin"`
	Matched bool              `json:"matched"`
	Ready   bool              `json:"ready"`
	Storage map[string]string `json:"storage"`
}

func normalizeAuthBrowserRequest(req authBrowserRequest) (authBrowserRequest, string, string, error) {
	loginURL, err := opener.ValidateURL(strings.TrimSpace(req.LoginURL))
	if err != nil {
		return authBrowserRequest{}, "", "", fmt.Errorf("登录地址无效: %w", err)
	}
	loginParsed, err := url.Parse(loginURL)
	if err != nil || loginParsed == nil || (loginParsed.Scheme != "http" && loginParsed.Scheme != "https") || loginParsed.Host == "" {
		return authBrowserRequest{}, "", "", errors.New("登录地址必须为有效的 HTTP(S) URL")
	}
	cookieURL := strings.TrimSpace(req.CookieURL)
	if cookieURL == "" {
		cookieURL = loginParsed.Scheme + "://" + loginParsed.Host + "/"
	} else {
		cookieURL, err = opener.ValidateURL(cookieURL)
		if err != nil {
			return authBrowserRequest{}, "", "", fmt.Errorf("凭据域地址无效: %w", err)
		}
	}
	cookieParsed, err := url.Parse(cookieURL)
	if err != nil || cookieParsed == nil || (cookieParsed.Scheme != "http" && cookieParsed.Scheme != "https") || cookieParsed.Host == "" {
		return authBrowserRequest{}, "", "", errors.New("凭据域地址必须为有效的 HTTP(S) URL")
	}
	targetOrigin := strings.ToLower(cookieParsed.Scheme + "://" + cookieParsed.Host)
	targetHost := strings.ToLower(cookieParsed.Hostname())

	keys := make([]string, 0, len(req.StorageKeys)+1)
	seen := map[string]bool{}
	for _, k := range req.StorageKeys {
		k = strings.TrimSpace(k)
		if k == "" || seen[k] {
			continue
		}
		seen[k] = true
		keys = append(keys, k)
	}
	readyKey := strings.TrimSpace(req.ReadyStorageKey)
	if readyKey != "" && !seen[readyKey] {
		keys = append(keys, readyKey)
	}

	out := authBrowserRequest{
		Title:            strings.TrimSpace(req.Title),
		LoginURL:         loginURL,
		CookieURL:        cookieURL,
		StorageKeys:      keys,
		ReadyStorageKey:  readyKey,
		ReadyCookieName:  strings.TrimSpace(req.ReadyCookieName),
		StaleCookieValue: strings.TrimSpace(req.StaleCookieValue),
	}
	if out.Title == "" {
		out.Title = dt("登录更新源 · Clowder AI", "Sign In to Update Source · Clowder AI")
	}
	return out, targetOrigin, targetHost, nil
}

func buildAuthProbeJS(targetOrigin string, storageKeys []string, readyStorageKey string) string {
	originJSON, _ := json.Marshal(strings.ToLower(strings.TrimSpace(targetOrigin)))
	keysJSON, _ := json.Marshal(storageKeys)
	readyJSON, _ := json.Marshal(strings.TrimSpace(readyStorageKey))
	return fmt.Sprintf(`(() => {
  try {
    const origin = String(window.location && window.location.origin || "");
    const matched = origin.toLowerCase() === %s;
    const loaded = !window.document || window.document.readyState === "complete";
    const storage = {};
    if (matched && window.localStorage) {
      for (const k of %s) {
        try {
          const v = window.localStorage.getItem(k);
          if (typeof v === "string" && v.length > 0) storage[k] = v;
        } catch {}
      }
    }
    const readyKey = %s;
    const ready = matched && loaded && (!readyKey || Boolean(storage[readyKey]));
    return { origin, matched, ready, storage };
  } catch {
    return { origin: "", matched: false, ready: false, storage: {} };
  }
})()`, string(originJSON), string(keysJSON), string(readyJSON))
}

func hasRequiredAuthCookie(cookies []plugins.AppUpdateCookie, requiredName string) bool {
	return hasFreshRequiredAuthCookie(cookies, requiredName, "")
}

func hasFreshRequiredAuthCookie(cookies []plugins.AppUpdateCookie, requiredName, staleValue string) bool {
	want := strings.TrimSpace(requiredName)
	if want == "" {
		return len(cookies) > 0
	}
	stale := strings.TrimSpace(staleValue)
	for _, c := range cookies {
		val := strings.TrimSpace(c.Value)
		if strings.EqualFold(strings.TrimSpace(c.Name), want) && val != "" {
			if stale != "" && val == stale {
				continue
			}
			return true
		}
	}
	return false
}

func extractAuthCookieValue(sess *plugins.AppUpdateAuthSession, cookieName string) string {
	want := strings.TrimSpace(cookieName)
	if sess == nil || want == "" {
		return ""
	}
	for _, c := range sess.Cookies {
		if strings.EqualFold(strings.TrimSpace(c.Name), want) && strings.TrimSpace(c.Value) != "" {
			return strings.TrimSpace(c.Value)
		}
	}
	return ""
}

func cookieMatchesHost(cookieDomain, targetHost string) bool {
	d := strings.TrimPrefix(strings.ToLower(strings.TrimSpace(cookieDomain)), ".")
	h := strings.ToLower(strings.TrimSpace(targetHost))
	if d == "" || h == "" {
		return false
	}
	return h == d || strings.HasSuffix(h, "."+d)
}

// captureAppUpdateAuth opens the desktop built-in browser to perform interactive login
// and returns the captured cookies and localStorage values for prov.
func captureAppUpdateAuth(ctx context.Context, prov plugins.ActiveAppUpdateProvider) (*plugins.AppUpdateAuthSession, error) {
	if prov.Spec.Auth == nil {
		return nil, errors.New("当前更新源未配置浏览器登录方式")
	}
	prev, _ := prov.LoadAuthSession()
	stale := extractAuthCookieValue(prev, prov.Spec.Auth.ReadyCookieName)
	return captureHostBrowserAuth(ctx, prov.EffectiveSourceName(), prov.Spec.Auth, prov.EffectiveCookieURL(), stale)
}

// capturePluginSourceAuth opens the desktop built-in browser to perform interactive login
// and returns the captured cookies and localStorage values for src.
func capturePluginSourceAuth(ctx context.Context, src plugins.ActivePluginSource) (*plugins.AppUpdateAuthSession, error) {
	if src.Spec.Auth == nil {
		return nil, errors.New("当前插件源未配置浏览器登录方式")
	}
	prev, _ := src.LoadAuthSession()
	stale := extractAuthCookieValue(prev, src.Spec.Auth.ReadyCookieName)
	return captureHostBrowserAuth(ctx, src.Spec.Name, src.Spec.Auth, src.EffectiveCookieURL(), stale)
}

// captureFeedbackAuth opens the desktop built-in browser to perform interactive login
// and returns the captured cookies and localStorage values for prov.
func captureFeedbackAuth(ctx context.Context, prov plugins.ActiveFeedbackProvider) (*plugins.AppUpdateAuthSession, error) {
	if prov.Spec.Auth == nil {
		return nil, errors.New("当前反馈通道未配置浏览器登录方式")
	}
	prev, _ := prov.LoadAuthSession()
	stale := extractAuthCookieValue(prev, prov.Spec.Auth.ReadyCookieName)
	return captureHostBrowserAuth(ctx, prov.Spec.Provider, prov.Spec.Auth, prov.EffectiveCookieURL(), stale)
}

func captureHostBrowserAuth(
	ctx context.Context,
	sourceName string,
	auth *plugins.HostAppUpdateAuthSpec,
	cookieURL string,
	staleCookieValue string,
) (*plugins.AppUpdateAuthSession, error) {
	if ctx == nil {
		var cancel context.CancelFunc
		ctx, cancel = context.WithTimeout(context.Background(), authBrowserDefaultTimeout)
		defer cancel()
	}
	name := strings.TrimSpace(sourceName)
	title := dt("登录 · Clowder AI", "Sign In · Clowder AI")
	if name != "" {
		title = dt("登录 · "+name, "Sign In · "+name)
	}
	req := authBrowserRequest{
		Title:            title,
		LoginURL:         auth.LoginURL,
		CookieURL:        cookieURL,
		StorageKeys:      auth.StorageKeys,
		ReadyStorageKey:  auth.ReadyStorageKey,
		ReadyCookieName:  auth.ReadyCookieName,
		StaleCookieValue: staleCookieValue,
	}
	return captureAuthSessionNative(ctx, req)
}
