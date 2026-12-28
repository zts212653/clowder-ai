package accounts

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"net/http"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"time"

	clowderruntime "github.com/meow-club/clowder-ai-air/internal/runtime"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
)

type grokDriver struct{}

func (grokDriver) ID() string { return AdapterGrok }

func (grokDriver) Capability(spec clowderruntime.AdapterSpec, installed bool) AdapterCapability {
	cap := platformAccountCapability(spec, installed)
	cap.CanTokenAdd = true
	cap.TokenLabel = "API Key"
	cap.TokenPlaceholder = "xai-..."
	cap.TokenHint = "粘贴 xAI API Key（或使用上方官方 OAuth / 设备码登录）。"
	return cap
}

func parseGrokAuthRaw(raw []byte) (email string, expired bool, ok bool) {
	type entry struct {
		Key         string `json:"key"`
		AccessToken string `json:"access_token"`
		Token       string `json:"token"`
		Email       string `json:"email"`
		ExpiresAt   string `json:"expires_at"`
	}
	check := func(e entry) (string, bool, bool) {
		tok := firstNonEmptyStr(e.Key, e.AccessToken, e.Token)
		if tok == "" {
			return "", false, false
		}
		exp := false
		if e.ExpiresAt != "" {
			if t, err := time.Parse(time.RFC3339, e.ExpiresAt); err == nil && time.Now().After(t) {
				exp = true
			}
		}
		return strings.TrimSpace(e.Email), exp, true
	}
	var flat entry
	if json.Unmarshal(raw, &flat) == nil {
		if em, exp, valid := check(flat); valid {
			return em, exp, true
		}
	}
	var nested map[string]entry
	if json.Unmarshal(raw, &nested) == nil {
		keys := make([]string, 0, len(nested))
		for k := range nested {
			keys = append(keys, k)
		}
		sort.Strings(keys)
		for _, k := range keys {
			if em, exp, valid := check(nested[k]); valid {
				return em, exp, true
			}
		}
	}
	return "", false, false
}

func (grokDriver) ReadLive(_ context.Context, m *Manager) ([]Account, string) {
	home := m.grokHomeFn()
	if home == "" {
		return nil, ""
	}
	raw, err := os.ReadFile(filepath.Join(home, "auth.json"))
	if err != nil || len(bytes.TrimSpace(raw)) == 0 {
		return nil, ""
	}
	email, expired, ok := parseGrokAuthRaw(raw)
	if !ok {
		return nil, ""
	}
	user := email
	if user == "" {
		user = "grok-" + shortHash(raw)
	}
	lapsed := ""
	if expired {
		lapsed = "登录已过期，请重新登录"
	}
	accID := stableAccountID(AdapterGrok, user)
	return []Account{{
		ID:       accID,
		Adapter:  AdapterGrok,
		User:     user,
		Email:    emailIfContainsAt(email),
		Source:   "live",
		AuthKind: AuthKindOAuth,
		InPool:   true,
		Lapsed:   lapsed,
		SeenAt:   time.Now().UTC(),
		Auth:     bytes.TrimSpace(raw),
	}}, accID
}

func (grokDriver) WriteLive(_ context.Context, m *Manager, acc Account) error {
	home := m.grokHomeFn()
	if home == "" {
		return errors.New("未找到 Grok 配置目录")
	}
	return writeFileAtomic(filepath.Join(home, "auth.json"), append(bytes.TrimSpace(acc.Auth), '\n'), 0o600)
}

func (grokDriver) PrepareIsolatedLogin(_ *Manager) (string, map[string]string, []string, error) {
	dir, err := os.MkdirTemp("", "clowder-grok-login-*")
	if err != nil {
		return "", nil, nil, err
	}
	return dir, map[string]string{"GROK_HOME": dir}, []string{"XAI_API_KEY"}, nil
}

func (grokDriver) ImportFromIsolatedDir(_ context.Context, _ *Manager, dir, alias string) (Account, error) {
	raw, err := os.ReadFile(filepath.Join(dir, "auth.json"))
	if err != nil || len(bytes.TrimSpace(raw)) == 0 {
		return Account{}, errors.New("未检测到 Grok 登录凭证")
	}
	email, _, ok := parseGrokAuthRaw(raw)
	if !ok {
		return Account{}, errors.New("无法解析 Grok 凭证")
	}
	user := email
	if user == "" {
		user = "grok-" + shortHash(raw)
	}
	return Account{
		ID:       stableAccountID(AdapterGrok, user),
		Adapter:  AdapterGrok,
		User:     user,
		Email:    emailIfContainsAt(email),
		Alias:    strings.TrimSpace(alias),
		Source:   "oauth",
		AuthKind: AuthKindOAuth,
		InPool:   true,
		SeenAt:   time.Now().UTC(),
		Auth:     bytes.TrimSpace(raw),
	}, nil
}

func (grokDriver) AddToken(_ context.Context, _ *Manager, token, alias string) (Account, error) {
	tok, err := validateAPIKey(token, 8)
	if err != nil {
		return Account{}, errors.New("无效的 Grok API Key（不能包含换行、空白或控制字符）")
	}
	authBytes, _ := json.Marshal(map[string]string{"key": tok})
	user := "grok-key-" + shortHash([]byte(tok))
	return Account{
		ID:       stableAccountID(AdapterGrok, user),
		Adapter:  AdapterGrok,
		User:     user,
		Alias:    strings.TrimSpace(alias),
		Plan:     "API Key",
		Source:   "api-key",
		AuthKind: AuthKindAPIKey,
		InPool:   true,
		SeenAt:   time.Now().UTC(),
		Auth:     authBytes,
	}, nil
}

func (grokDriver) ImportMagpieEntry(e magpieSavedLogin) (Account, bool) {
	if e.Agent != AdapterGrok && e.Agent != "plugin:grok" {
		return Account{}, false
	}
	email, _, ok := parseGrokAuthRaw(e.Auth)
	if !ok {
		return Account{}, false
	}
	user := firstNonEmptyStr(email, strings.TrimSpace(e.User), "grok-"+shortHash(e.Auth))
	return Account{
		ID:       stableAccountID(AdapterGrok, user),
		Adapter:  AdapterGrok,
		User:     user,
		Email:    emailIfContainsAt(user),
		Plan:     strings.TrimSpace(e.Plan),
		Source:   "magpie",
		AuthKind: AuthKindOAuth,
		InPool:   true,
		Lapsed:   strings.TrimSpace(e.Lapsed),
		SeenAt:   time.Now().UTC(),
		Auth:     e.Auth,
	}, true
}

func isolatedGrokProbe(acc Account) (string, []string) {
	dir, extra, strip, err := (grokDriver{}).PrepareIsolatedLogin(nil)
	if err != nil {
		return "", nil
	}
	if err := writeFileAtomic(filepath.Join(dir, "auth.json"), acc.Auth, 0600); err != nil {
		_ = procutil.RemoveAll(dir)
		return "", nil
	}
	return dir, clowderruntime.ApplyExtraEnv(os.Environ(), extra, strip...)
}

func refreshGrokAccountAuth(ctx context.Context, m *Manager, acc Account, isActive bool) (clowderruntime.GrokCredential, []byte, bool) {
	bin, ok := clowderruntime.ResolveCLIBinary("grok")
	if !ok {
		return clowderruntime.GrokCredential{}, nil, false
	}
	var targetDir string
	var env []string
	if isActive {
		targetDir = m.grokHomeFn()
		if targetDir != "" {
			env = clowderruntime.ApplyExtraEnv(os.Environ(), map[string]string{"GROK_HOME": targetDir})
		}
	} else {
		targetDir, env = isolatedGrokProbe(acc)
		if targetDir != "" {
			defer procutil.RemoveAll(targetDir)
		}
	}
	if targetDir == "" {
		return clowderruntime.GrokCredential{}, nil, false
	}
	tctx, cancel := context.WithTimeout(ctx, 12*time.Second)
	defer cancel()
	_, _, _ = m.runCmdFn(tctx, "", procutil.WithNonInteractiveProbeEnv(env), bin, "models")
	raw, err := os.ReadFile(filepath.Join(targetDir, "auth.json"))
	if err != nil {
		return clowderruntime.GrokCredential{}, nil, false
	}
	cred, ok := clowderruntime.ParseGrokAuthJSON(raw)
	return cred, bytes.TrimSpace(raw), ok
}

func (grokDriver) ProbeQuota(ctx context.Context, m *Manager, acc Account, isActive bool, now time.Time) (AccountQuota, bool) {
	raw := acc.Auth
	if isActive {
		if home := m.grokHomeFn(); home != "" {
			if liveRaw, err := os.ReadFile(filepath.Join(home, "auth.json")); err == nil && len(bytes.TrimSpace(liveRaw)) > 0 {
				raw = liveRaw
			}
		}
	}
	cred, ok := clowderruntime.ParseGrokAuthJSON(raw)
	if !ok {
		return AccountQuota{Error: "凭据缺失", ReadAt: &now}, true
	}

	refreshed := false
	var updatedAuth []byte
	if cred.NeedsRefresh(now) {
		refreshed = true
		if fresh, freshRaw, fok := refreshGrokAccountAuth(ctx, m, acc, isActive); fok {
			cred = fresh
			if !rawEqual(freshRaw, acc.Auth) {
				updatedAuth = freshRaw
			}
		}
	}

	reqCtx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	st, status, fetchErr := clowderruntime.FetchGrokBilling(reqCtx, m.httpClient, m.grokBaseURL, cred.Key)
	if status == http.StatusUnauthorized && !refreshed {
		if fresh, freshRaw, fok := refreshGrokAccountAuth(ctx, m, acc, isActive); fok && fresh.Key != "" {
			cred = fresh
			if !rawEqual(freshRaw, acc.Auth) {
				updatedAuth = freshRaw
			}
			st, status, fetchErr = clowderruntime.FetchGrokBilling(reqCtx, m.httpClient, m.grokBaseURL, cred.Key)
		}
	}
	if fetchErr == nil && len(st.Windows) > 0 {
		ws := make([]QuotaWindow, 0, len(st.Windows))
		for _, w := range st.Windows {
			ws = append(ws, QuotaWindow{
				Name:        w.Name,
				UsedPercent: w.UsedPercent,
				SpanSeconds: w.SpanSeconds,
				ResetsAt:    w.ResetsAt,
				Display:     w.Display,
			})
		}
		return AccountQuota{Plan: st.Plan, Windows: ws, ReadAt: &now, UpdatedAuth: updatedAuth}, false
	}
	if status == http.StatusUnauthorized || status == http.StatusForbidden {
		return AccountQuota{Error: "登录态已过期，请重新登录", ReadAt: &now}, true
	}

	if q, ok := probeGrokUsageCLI(ctx, m, acc, isActive, now); ok {
		return q, false
	}
	if fetchErr != nil {
		return AccountQuota{Error: fmt.Sprintf("查询 Grok 额度失败: %v", fetchErr), ReadAt: &now}, false
	}
	return AccountQuota{Windows: []QuotaWindow{{Name: "账户状态", Display: "凭证已保存"}}, ReadAt: &now}, false
}

// probeGrokUsageCLI falls back to `grok usage --json` in case future CLI versions support it directly.
func probeGrokUsageCLI(ctx context.Context, m *Manager, acc Account, isActive bool, now time.Time) (AccountQuota, bool) {
	bin, ok := clowderruntime.ResolveCLIBinary("grok")
	if !ok {
		return AccountQuota{}, false
	}
	var env []string
	if !isActive {
		var tmp string
		tmp, env = isolatedGrokProbe(acc)
		if tmp == "" {
			return AccountQuota{}, false
		}
		defer procutil.RemoveAll(tmp)
	}
	tctx, tcancel := context.WithTimeout(ctx, 8*time.Second)
	defer tcancel()
	stdout, _, err := m.runCmdFn(tctx, "", procutil.WithNonInteractiveProbeEnv(env), bin, "usage", "--json")
	if err != nil && len(bytes.TrimSpace(stdout)) == 0 {
		return AccountQuota{}, false
	}
	var payload struct {
		Plan    string `json:"plan"`
		Windows []struct {
			Name             string   `json:"name"`
			Label            string   `json:"label"`
			UsedPercent      float64  `json:"used_percent"`
			RemainingPercent *float64 `json:"remaining_percent"`
		} `json:"windows"`
	}
	if json.Unmarshal(bytes.TrimSpace(stdout), &payload) != nil || len(payload.Windows) == 0 {
		return AccountQuota{}, false
	}
	q := AccountQuota{Plan: payload.Plan, Windows: []QuotaWindow{}, ReadAt: &now}
	for _, w := range payload.Windows {
		pct := w.UsedPercent
		if pct == 0 && w.RemainingPercent != nil {
			pct = 100 - *w.RemainingPercent
		}
		q.Windows = append(q.Windows, QuotaWindow{
			Name:        firstNonEmptyStr(w.Label, w.Name, "窗口"),
			UsedPercent: math.Min(100, math.Max(0, math.Round(pct*10)/10)),
		})
	}
	return q, true
}

func (grokDriver) PrepareRuntime(_ context.Context, m *Manager, acc Account, profileDir string) (
	map[string]string, []string, func(context.Context) (json.RawMessage, json.RawMessage, bool), error,
) {
	rawAuth := bytes.TrimSpace(acc.Auth)
	if len(rawAuth) == 0 {
		return nil, nil, nil, errors.New("缺少 Grok 凭证")
	}
	if err := os.MkdirAll(profileDir, 0o700); err != nil {
		return nil, nil, nil, err
	}
	symlinkHostItems(m.grokHomeFn(), profileDir, "AGENTS.md", "GROK.md", "config.toml", "config.json", "settings.json", "mcp.json", "skills")

	authPath := filepath.Join(profileDir, "auth.json")
	if err := writeProfileAuth(m, profileDir, authPath, append(rawAuth, '\n')); err != nil {
		return nil, nil, nil, err
	}

	origAuth := cloneRaw(rawAuth)
	syncBack := func(_ context.Context) (json.RawMessage, json.RawMessage, bool) {
		latest, ok := readFileTrimmed(authPath)
		if !ok || rawEqual(latest, origAuth) {
			return nil, nil, false
		}
		return latest, nil, true
	}

	return map[string]string{"GROK_HOME": profileDir},
		[]string{"XAI_API_KEY"},
		syncBack,
		nil
}
