package accounts

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"github.com/meow-club/clowder-ai-air/internal/usage"
	"io"
	"math"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"strings"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
	clowderruntime "github.com/meow-club/clowder-ai-air/internal/runtime"
)

var claudeSetupTokenRe = regexp.MustCompile(`^sk-ant-oat01-[A-Za-z0-9_-]{8,}$`)

func isValidClaudeSetupToken(tok string) bool {
	return len(tok) <= 4096 && claudeSetupTokenRe.MatchString(tok)
}

type claudeCredentialsPayload struct {
	ClaudeAiOauth *struct {
		AccessToken      string `json:"accessToken"`
		RefreshToken     string `json:"refreshToken"`
		ExpiresAt        int64  `json:"expiresAt"`
		SubscriptionType string `json:"subscriptionType,omitempty"`
		RateLimitTier    string `json:"rateLimitTier,omitempty"`
	} `json:"claudeAiOauth,omitempty"`
	SetupToken string `json:"setupToken,omitempty"`
}

type claudeProfilePayload struct {
	SeatTier         string `json:"seatTier,omitempty"`
	BillingType      string `json:"billingType,omitempty"`
	EmailAddress     string `json:"emailAddress,omitempty"`
	OrganizationUUID string `json:"organizationUuid,omitempty"`
	OrganizationName string `json:"organizationName,omitempty"`
}

func defaultClaudeDir() string {
	return clowderruntime.ClaudeConfigDir()
}

func defaultClaudeProfilePath(claudeDir string) string {
	if v := strings.TrimSpace(os.Getenv("CLAUDE_CONFIG_DIR")); v != "" {
		return filepath.Join(v, ".claude.json")
	}
	home := clowderruntime.ResolveHostHomeDir()
	if home == "" {
		return filepath.Join(claudeDir, ".claude.json")
	}
	return filepath.Join(home, ".claude.json")
}

// claudeKeychainServices returns the macOS Keychain service name(s) Claude Code uses
// for claudeDir. Default ~/.claude uses "Claude Code-credentials"; custom CLAUDE_CONFIG_DIR
// uses "Claude Code-credentials-<first 8 hex chars of sha256(dir)>".
func claudeKeychainServices(claudeDir string, customDir bool) []string {
	if !customDir && strings.TrimSpace(os.Getenv("CLAUDE_CONFIG_DIR")) == "" {
		return []string{"Claude Code-credentials"}
	}
	dir := strings.TrimSpace(claudeDir)
	if dir == "" {
		return []string{"Claude Code-credentials"}
	}
	var out []string
	addForPath := func(p string) {
		p = filepath.Clean(strings.TrimSpace(p))
		if p == "" {
			return
		}
		sum := sha256.Sum256([]byte(p))
		svc := "Claude Code-credentials-" + hex.EncodeToString(sum[:])[:8]
		for _, ex := range out {
			if ex == svc {
				return
			}
		}
		out = append(out, svc)
	}
	if abs, err := filepath.Abs(dir); err == nil {
		addForPath(abs)
		if real, err := procutil.EvalPath(abs); err == nil && real != "" {
			addForPath(real)
		}
	} else {
		addForPath(dir)
	}
	return out
}

func (m *Manager) readClaudeKeychainRaw(ctx context.Context, claudeDir string, customDir bool) ([]byte, bool) {
	if runtime.GOOS != "darwin" || !m.allowKeychain {
		return nil, false
	}
	for _, svc := range claudeKeychainServices(claudeDir, customDir) {
		stdout, _, err := m.runDarwinSecurity(ctx, 4*time.Second, "find-generic-password", "-s", svc, "-w")
		if err == nil && len(bytes.TrimSpace(stdout)) > 0 {
			return bytes.TrimSpace(stdout), true
		}
	}
	return nil, false
}

func (m *Manager) writeClaudeKeychainRaw(ctx context.Context, claudeDir string, customDir bool, authRaw []byte) error {
	if runtime.GOOS != "darwin" || !m.allowKeychain {
		return errKeyringUnsupported
	}
	userName := strings.TrimSpace(os.Getenv("USER"))
	if userName == "" {
		userName = "claude"
	}
	services := claudeKeychainServices(claudeDir, customDir)
	if len(services) == 0 {
		return errors.New("empty claude keychain service")
	}
	_, _, err := m.runDarwinSecurity(ctx, 4*time.Second, "add-generic-password", "-U", "-s", services[0], "-a", userName, "-w", string(bytes.TrimSpace(authRaw)))
	return err
}

func (m *Manager) deleteClaudeKeychainEntries(ctx context.Context, claudeDir string, customDir bool) {
	if runtime.GOOS != "darwin" || !m.allowKeychain || !customDir {
		return
	}
	for _, svc := range claudeKeychainServices(claudeDir, true) {
		_, _, _ = m.runDarwinSecurity(ctx, 3*time.Second, "delete-generic-password", "-s", svc)
	}
}

func claudeProfilePathForDir(claudeDir string, customDir bool) string {
	if customDir {
		return filepath.Join(claudeDir, ".claude.json")
	}
	return defaultClaudeProfilePath(claudeDir)
}

func parseClaudeAuthAndProfile(authRaw, profileRaw []byte) (user, email, plan, authKind, accessToken string, ok bool) {
	var cred claudeCredentialsPayload
	if err := json.Unmarshal(bytes.TrimSpace(authRaw), &cred); err != nil {
		return "", "", "", "", "", false
	}
	if tok := strings.TrimSpace(cred.SetupToken); tok != "" {
		if !isValidClaudeSetupToken(tok) {
			return "", "", "", "", "", false
		}
		sum := sha256.Sum256([]byte(tok))
		return "setup-token-" + hex.EncodeToString(sum[:5]), "", "Token", AuthKindSetupToken, tok, true
	}
	if cred.ClaudeAiOauth == nil || strings.TrimSpace(cred.ClaudeAiOauth.AccessToken) == "" {
		return "", "", "", "", "", false
	}
	accessToken = strings.TrimSpace(cred.ClaudeAiOauth.AccessToken)
	plan = normalizeClaudePlan(cred.ClaudeAiOauth.SubscriptionType, cred.ClaudeAiOauth.RateLimitTier)

	var prof claudeProfilePayload
	if len(bytes.TrimSpace(profileRaw)) > 0 {
		_ = json.Unmarshal(profileRaw, &prof)
	}
	email = strings.TrimSpace(prof.EmailAddress)
	user = email
	org := strings.TrimSpace(prof.OrganizationName)
	lowerPlan := strings.ToLower(plan)
	if user != "" && (strings.Contains(lowerPlan, "team") || strings.Contains(lowerPlan, "enterprise")) && org != "" && !strings.Contains(org, email) {
		user = email + " · " + org
	}
	if user == "" {
		sum := sha256.Sum256([]byte(accessToken))
		user = "claude-" + hex.EncodeToString(sum[:5])
	}
	return user, email, plan, AuthKindOAuth, accessToken, true
}

func normalizeClaudePlan(subType, tier string) string {
	combined := strings.ToLower(strings.TrimSpace(subType) + " " + strings.TrimSpace(tier))
	switch {
	case strings.Contains(combined, "20x"):
		return "Max 20x"
	case strings.Contains(combined, "5x"):
		return "Max 5x"
	case strings.Contains(combined, "max"):
		return "Max"
	case strings.Contains(combined, "enterprise"):
		return "Enterprise"
	case strings.Contains(combined, "team"):
		return "Team"
	case strings.Contains(combined, "pro"):
		return "Pro"
	default:
		return strings.TrimSpace(subType)
	}
}

func (m *Manager) readClaudeSettingsToken(claudeDir string) string {
	if claudeDir == "" {
		return ""
	}
	raw, err := os.ReadFile(filepath.Join(claudeDir, "settings.json"))
	if err != nil {
		return ""
	}
	var doc struct {
		Env map[string]any `json:"env"`
	}
	if json.Unmarshal(raw, &doc) != nil || doc.Env == nil {
		return ""
	}
	tok, _ := doc.Env["CLAUDE_CODE_OAUTH_TOKEN"].(string)
	tok = strings.TrimSpace(tok)
	if isValidClaudeSetupToken(tok) {
		return tok
	}
	return ""
}

func (m *Manager) writeClaudeSettingsToken(claudeDir, token string) error {
	if claudeDir == "" {
		return errors.New("claude config directory not found")
	}
	if err := os.MkdirAll(claudeDir, 0o700); err != nil {
		return err
	}
	path := filepath.Join(claudeDir, "settings.json")
	doc := map[string]any{}
	if raw, err := os.ReadFile(path); err == nil && len(bytes.TrimSpace(raw)) > 0 {
		dec := json.NewDecoder(bytes.NewReader(raw))
		dec.UseNumber()
		if err := dec.Decode(&doc); err != nil {
			return fmt.Errorf("parse claude settings.json: %w", err)
		}
	}
	envMap, _ := doc["env"].(map[string]any)
	if strings.TrimSpace(token) == "" {
		if envMap != nil {
			delete(envMap, "CLAUDE_CODE_OAUTH_TOKEN")
			if len(envMap) == 0 {
				delete(doc, "env")
			} else {
				doc["env"] = envMap
			}
		}
	} else {
		if envMap == nil {
			envMap = map[string]any{}
		}
		envMap["CLAUDE_CODE_OAUTH_TOKEN"] = strings.TrimSpace(token)
		doc["env"] = envMap
	}
	out, err := json.MarshalIndent(doc, "", "  ")
	if err != nil {
		return err
	}
	out = append(out, '\n')
	return writeFileAtomic(path, out, 0o600)
}

func (m *Manager) readClaudeOAuthLive(ctx context.Context, claudeDir string, customDir bool) (authRaw []byte, profileRaw []byte, ok bool) {
	if claudeDir == "" {
		return nil, nil, false
	}
	// 1. Try .credentials.json inside claudeDir
	if raw, err := os.ReadFile(filepath.Join(claudeDir, ".credentials.json")); err == nil && len(bytes.TrimSpace(raw)) > 0 {
		authRaw = bytes.TrimSpace(raw)
	}
	// 2. Fallback to macOS Keychain (supports both default ~/.claude and hashed CLAUDE_CONFIG_DIR).
	if len(authRaw) == 0 {
		if kcRaw, ok := m.readClaudeKeychainRaw(ctx, claudeDir, customDir); ok {
			authRaw = kcRaw
		}
	}
	if len(authRaw) == 0 {
		return nil, nil, false
	}
	// Read oauthAccount from .claude.json when present
	pPath := m.claudeProfilePathFn()
	if customDir {
		pPath = filepath.Join(claudeDir, ".claude.json")
	}
	if b, err := os.ReadFile(pPath); err == nil && len(bytes.TrimSpace(b)) > 0 {
		var wrapper struct {
			OAuthAccount json.RawMessage `json:"oauthAccount"`
		}
		if json.Unmarshal(b, &wrapper) == nil && len(bytes.TrimSpace(wrapper.OAuthAccount)) > 0 {
			profileRaw = bytes.TrimSpace(wrapper.OAuthAccount)
		}
	}
	return authRaw, profileRaw, true
}

func (m *Manager) writeClaudeOAuthLive(ctx context.Context, claudeDir string, authRaw, profileRaw []byte) error {
	if claudeDir == "" {
		return errors.New("claude config directory not found")
	}
	if err := os.MkdirAll(claudeDir, 0o700); err != nil {
		return err
	}
	// Clear any overriding setup-token from settings.json so OAuth sign-in takes effect.
	_ = m.writeClaudeSettingsToken(claudeDir, "")

	credPath := filepath.Join(claudeDir, ".credentials.json")
	if _, err := os.Stat(credPath); err == nil || runtime.GOOS != "darwin" || !m.allowKeychain {
		if err := writeFileAtomic(credPath, append(bytes.TrimSpace(authRaw), '\n'), 0o600); err != nil {
			return fmt.Errorf("write claude .credentials.json: %w", err)
		}
	}
	if runtime.GOOS == "darwin" && m.allowKeychain {
		if err := m.writeClaudeKeychainRaw(ctx, claudeDir, false, authRaw); err != nil {
			// Ensure file fallback is written if Keychain write fails.
			if werr := writeFileAtomic(credPath, append(bytes.TrimSpace(authRaw), '\n'), 0o600); werr != nil {
				return fmt.Errorf("save claude credentials: %w", werr)
			}
		}
	}

	if len(bytes.TrimSpace(profileRaw)) > 0 {
		pPath := m.claudeProfilePathFn()
		doc := map[string]any{}
		if raw, err := os.ReadFile(pPath); err == nil && len(bytes.TrimSpace(raw)) > 0 {
			dec := json.NewDecoder(bytes.NewReader(raw))
			dec.UseNumber()
			if err := dec.Decode(&doc); err != nil {
				return fmt.Errorf("parse .claude.json: %w", err)
			}
		}
		var acctObj any
		dec := json.NewDecoder(bytes.NewReader(profileRaw))
		dec.UseNumber()
		if err := dec.Decode(&acctObj); err == nil {
			doc["oauthAccount"] = acctObj
			out, err := json.MarshalIndent(doc, "", "  ")
			if err != nil {
				return err
			}
			out = append(out, '\n')
			if err := writeFileAtomic(pPath, out, 0o600); err != nil {
				return fmt.Errorf("write .claude.json: %w", err)
			}
		}
	}
	return nil
}

type claudeOAuthUsageResp struct {
	FiveHour *struct {
		Utilization float64 `json:"utilization"`
		ResetsAt    string  `json:"resets_at"`
	} `json:"five_hour"`
	SevenDay *struct {
		Utilization float64 `json:"utilization"`
		ResetsAt    string  `json:"resets_at"`
	} `json:"seven_day"`
	SevenDayOpus *struct {
		Utilization float64 `json:"utilization"`
		ResetsAt    string  `json:"resets_at"`
	} `json:"seven_day_opus"`
	SevenDaySonnet *struct {
		Utilization float64 `json:"utilization"`
		ResetsAt    string  `json:"resets_at"`
	} `json:"seven_day_sonnet"`
	ExtraUsage *struct {
		IsEnabled    bool    `json:"is_enabled"`
		UsedCredits  float64 `json:"used_credits"`
		MonthlyLimit float64 `json:"monthly_limit"`
		Currency     string  `json:"currency"`
	} `json:"extra_usage"`
}

const claudeOAuthClientID = "9d1c250a-e61b-44d9-88ed-5944d1962f5e"

func (m *Manager) refreshClaudeOAuthToken(ctx context.Context, rawAuth []byte, refreshToken string) (updatedAuth []byte, newAccess string, permanentErr bool, err error) {
	tokenURL := strings.TrimSpace(m.claudeTokenURL)
	if tokenURL == "" && m.claudeBaseURL == defaultClaudeBaseURL {
		tokenURL = "https://console.anthropic.com/v1/oauth/token"
	}
	if tokenURL == "" {
		return nil, "", false, errors.New("claude token refresh endpoint unavailable")
	}
	payload, _ := json.Marshal(map[string]string{
		"grant_type":    "refresh_token",
		"refresh_token": refreshToken,
		"client_id":     claudeOAuthClientID,
	})
	reqCtx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(reqCtx, http.MethodPost, tokenURL, bytes.NewReader(payload))
	if err != nil {
		return nil, "", false, err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Accept", "application/json")
	resp, err := m.httpClient.Do(req)
	if err != nil {
		return nil, "", false, err
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(io.LimitReader(resp.Body, 128<<10))
	if resp.StatusCode == http.StatusBadRequest || resp.StatusCode == http.StatusUnauthorized || resp.StatusCode == http.StatusForbidden {
		return nil, "", true, fmt.Errorf("HTTP %d", resp.StatusCode)
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return nil, "", false, fmt.Errorf("HTTP %d", resp.StatusCode)
	}
	var tokResp struct {
		AccessToken  string `json:"access_token"`
		RefreshToken string `json:"refresh_token"`
		ExpiresIn    int64  `json:"expires_in"`
	}
	if json.Unmarshal(body, &tokResp) != nil || strings.TrimSpace(tokResp.AccessToken) == "" {
		return nil, "", false, errors.New("invalid refresh response")
	}
	doc := map[string]any{}
	if json.Unmarshal(rawAuth, &doc) != nil {
		doc = map[string]any{}
	}
	oauthMap, _ := doc["claudeAiOauth"].(map[string]any)
	if oauthMap == nil {
		oauthMap = map[string]any{}
	}
	oauthMap["accessToken"] = strings.TrimSpace(tokResp.AccessToken)
	if strings.TrimSpace(tokResp.RefreshToken) != "" {
		oauthMap["refreshToken"] = strings.TrimSpace(tokResp.RefreshToken)
	}
	if tokResp.ExpiresIn > 0 {
		oauthMap["expiresAt"] = time.Now().Add(time.Duration(tokResp.ExpiresIn) * time.Second).UnixMilli()
	}
	doc["claudeAiOauth"] = oauthMap
	out, err := json.Marshal(doc)
	if err != nil {
		return nil, "", false, err
	}
	return out, strings.TrimSpace(tokResp.AccessToken), false, nil
}

func (m *Manager) probeClaudeAccountQuota(ctx context.Context, acc Account, now time.Time) (AccountQuota, bool) {
	_, _, plan, _, token, ok := parseClaudeAuthAndProfile(acc.Auth, acc.Profile)
	if !ok || token == "" {
		return AccountQuota{Error: "凭据缺失或格式无效", ReadAt: &now}, true
	}
	var profile claudeProfilePayload
	if json.Unmarshal(acc.Profile, &profile) == nil && (profile.SeatTier == "enterprise_usage_based" || profile.BillingType == "usage_based") {
		return AccountQuota{Plan: plan, Windows: []QuotaWindow{{Name: "限额", Display: "按量计费（无固定窗口）"}}, ReadAt: &now}, false
	}

	var cred claudeCredentialsPayload
	_ = json.Unmarshal(bytes.TrimSpace(acc.Auth), &cred)
	refreshTok := ""
	if cred.ClaudeAiOauth != nil {
		refreshTok = strings.TrimSpace(cred.ClaudeAiOauth.RefreshToken)
	}

	body, updatedAuth, errQuota, markLapsed := m.fetchClaudeUsageWithRefresh(ctx, acc.Auth, plan, token, refreshTok, now)
	if errQuota != nil {
		return *errQuota, markLapsed
	}
	var data claudeOAuthUsageResp
	if err := json.Unmarshal(body, &data); err != nil {
		return AccountQuota{Plan: plan, Error: "无法解析 Claude 额度响应", ReadAt: &now, UpdatedAuth: updatedAuth}, false
	}
	return buildClaudeQuotaResult(plan, data, updatedAuth, now), false
}

func (m *Manager) fetchClaudeUsageRaw(ctx context.Context, accessTok string) (int, []byte, error) {
	reqCtx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	endpoint := strings.TrimRight(m.claudeBaseURL, "/") + "/api/oauth/usage"
	req, err := http.NewRequestWithContext(reqCtx, http.MethodGet, endpoint, nil)
	if err != nil {
		return 0, nil, err
	}
	req.Header.Set("Authorization", "Bearer "+accessTok)
	req.Header.Set("Accept", "application/json")
	req.Header.Set("anthropic-beta", "oauth-2025-04-20")
	req.Header.Set("User-Agent", "claude-code/2.1.0")

	resp, err := m.httpClient.Do(req)
	if err != nil {
		return 0, nil, err
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(io.LimitReader(resp.Body, 256<<10))
	return resp.StatusCode, body, nil
}

func (m *Manager) fetchClaudeUsageWithRefresh(ctx context.Context, rawAuth json.RawMessage, plan, token, refreshTok string, now time.Time) ([]byte, []byte, *AccountQuota, bool) {
	status, body, err := m.fetchClaudeUsageRaw(ctx, token)
	if err != nil {
		return nil, nil, &AccountQuota{Error: fmt.Sprintf("请求失败: %v", err), ReadAt: &now}, false
	}
	var updatedAuth []byte
	if status == http.StatusUnauthorized || status == http.StatusForbidden {
		if refreshTok != "" {
			newRaw, newAccess, permErr, refErr := m.refreshClaudeOAuthToken(ctx, rawAuth, refreshTok)
			if refErr == nil && newAccess != "" {
				updatedAuth = newRaw
				status, body, err = m.fetchClaudeUsageRaw(ctx, newAccess)
				if err != nil {
					return nil, nil, &AccountQuota{Error: fmt.Sprintf("请求失败: %v", err), ReadAt: &now, UpdatedAuth: updatedAuth}, false
				}
			} else if permErr {
				return nil, nil, &AccountQuota{Error: "登录态已过期，请重新登录", ReadAt: &now}, true
			} else {
				return nil, nil, &AccountQuota{Plan: plan, Error: "访问令牌暂需刷新，请稍后重试", ReadAt: &now}, false
			}
		}
		if status == http.StatusUnauthorized || status == http.StatusForbidden {
			return nil, nil, &AccountQuota{Error: "登录态已过期，请重新登录", ReadAt: &now}, true
		}
	}
	if status == http.StatusTooManyRequests {
		return nil, nil, &AccountQuota{Plan: plan, Error: "额度查询限流，请稍后再试", ReadAt: &now, UpdatedAuth: updatedAuth}, false
	}
	if status < 200 || status >= 300 {
		return nil, nil, &AccountQuota{Plan: plan, Error: fmt.Sprintf("上游返回 HTTP %d", status), ReadAt: &now, UpdatedAuth: updatedAuth}, false
	}
	return body, updatedAuth, nil, false
}

func buildClaudeQuotaResult(plan string, data claudeOAuthUsageResp, updatedAuth []byte, now time.Time) AccountQuota {
	q := AccountQuota{Plan: plan, Windows: []QuotaWindow{}, ReadAt: &now, UpdatedAuth: updatedAuth}
	// Anthropic's `/api/oauth/usage` returns utilization directly on a 0..100 percentage scale
	// (e.g. 1.0 == 1%, NOT 100%). Do NOT multiply values <= 1.0 by 100.
	addWin := func(name string, span int64, util float64, resetStr string) {
		w := QuotaWindow{Name: name, UsedPercent: math.Min(100, math.Max(0, math.Round(util*10)/10)), SpanSeconds: span}
		if t, err := time.Parse(time.RFC3339, strings.TrimSpace(resetStr)); err == nil {
			utc := t.UTC()
			w.ResetsAt = &utc
		}
		q.Windows = append(q.Windows, w)
	}
	if data.FiveHour != nil {
		addWin("5 小时", 5*3600, data.FiveHour.Utilization, data.FiveHour.ResetsAt)
	}
	if data.SevenDay != nil {
		addWin("7 天", 7*86400, data.SevenDay.Utilization, data.SevenDay.ResetsAt)
	}
	if data.SevenDayOpus != nil {
		addWin("7 天 · Opus", 7*86400, data.SevenDayOpus.Utilization, data.SevenDayOpus.ResetsAt)
	}
	if data.SevenDaySonnet != nil {
		addWin("7 天 · Sonnet", 7*86400, data.SevenDaySonnet.Utilization, data.SevenDaySonnet.ResetsAt)
	}
	if data.ExtraUsage != nil && data.ExtraUsage.IsEnabled && data.ExtraUsage.MonthlyLimit > 0 {
		pct := math.Min(100, math.Max(0, math.Round((data.ExtraUsage.UsedCredits/data.ExtraUsage.MonthlyLimit)*1000)/10))
		cur := strings.TrimSpace(data.ExtraUsage.Currency)
		if cur == "" {
			cur = "USD"
		}
		q.Windows = append(q.Windows, QuotaWindow{
			Name:        fmt.Sprintf("超额额度 (%s)", cur),
			UsedPercent: pct,
			Display:     fmt.Sprintf("%.2f / %.2f %s", data.ExtraUsage.UsedCredits/100, data.ExtraUsage.MonthlyLimit/100, cur),
		})
	}
	return q
}

// --- Claude Code AccountDriver ---

type claudeDriver struct{}

func (claudeDriver) ID() string { return AdapterClaude }

func (claudeDriver) Capability(spec clowderruntime.AdapterSpec, installed bool) AdapterCapability {
	var methods []clowderruntime.AuthMethodSpec
	if spec.Auth != nil {
		methods = append([]clowderruntime.AuthMethodSpec{}, spec.Auth.Methods...)
	}
	return AdapterCapability{
		ID:                 spec.ID,
		Label:              spec.Label,
		Installed:          installed,
		Supported:          true,
		AccountKind:        AccountKindAccount,
		CanOAuthAdd:        len(methods) > 0,
		LoginMethods:       methods,
		CanTokenAdd:        true,
		TokenLabel:         "setup-token",
		TokenPlaceholder:   "sk-ant-oat01-...",
		TokenHint:          "在终端运行 claude setup-token 获取长效令牌后粘贴到下方（以 sk-ant-oat01- 开头）。",
		SupportsQuota:      true,
		SupportsAutoSwitch: true,
	}
}

func (claudeDriver) ReadLive(ctx context.Context, m *Manager) ([]Account, string) {
	now := time.Now().UTC()
	claudeDir := m.claudeDirFn()
	var out []Account
	var activeID string

	if tok := m.readClaudeSettingsToken(claudeDir); tok != "" {
		authBytes, _ := json.Marshal(map[string]string{"setupToken": tok})
		if user, email, plan, kind, _, parsed := parseClaudeAuthAndProfile(authBytes, nil); parsed {
			acc := Account{
				ID:       stableAccountID(AdapterClaude, user),
				Adapter:  AdapterClaude,
				User:     user,
				Email:    email,
				Plan:     plan,
				Source:   "setup-token",
				AuthKind: kind,
				InPool:   true,
				SeenAt:   now,
				Auth:     authBytes,
			}
			out = append(out, acc)
			activeID = acc.ID
		}
	}
	if authRaw, profRaw, ok := m.readClaudeOAuthLive(ctx, claudeDir, false); ok {
		if user, email, plan, kind, _, parsed := parseClaudeAuthAndProfile(authRaw, profRaw); parsed {
			acc := Account{
				ID:       stableAccountID(AdapterClaude, user),
				Adapter:  AdapterClaude,
				User:     user,
				Email:    email,
				Plan:     plan,
				Source:   "live",
				AuthKind: kind,
				InPool:   true,
				SeenAt:   now,
				Auth:     authRaw,
				Profile:  profRaw,
			}
			out = append(out, acc)
			if activeID == "" {
				activeID = acc.ID
			}
		}
	}
	return out, activeID
}

func (claudeDriver) WriteLive(ctx context.Context, m *Manager, acc Account) error {
	if acc.AuthKind == AuthKindSetupToken {
		_, _, _, _, tok, ok := parseClaudeAuthAndProfile(acc.Auth, nil)
		if !ok {
			return errors.New("无效的 Claude setup-token")
		}
		return m.writeClaudeSettingsToken(m.claudeDirFn(), tok)
	}
	return m.writeClaudeOAuthLive(ctx, m.claudeDirFn(), acc.Auth, acc.Profile)
}

func (claudeDriver) PrepareIsolatedLogin(_ *Manager) (string, map[string]string, []string, error) {
	dir, err := os.MkdirTemp("", "clowder-claude-login-*")
	if err != nil {
		return "", nil, nil, err
	}
	if real, err := procutil.EvalPath(dir); err == nil && real != "" {
		dir = real
	}
	return dir, map[string]string{"CLAUDE_CONFIG_DIR": dir}, []string{"ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN"}, nil
}

func (claudeDriver) ImportFromIsolatedDir(ctx context.Context, m *Manager, dir, alias string) (Account, error) {
	defer m.deleteClaudeKeychainEntries(ctx, dir, true)
	authRaw, profRaw, ok := m.readClaudeOAuthLive(ctx, dir, true)
	if !ok {
		return Account{}, errors.New("未在登录目录检测到 Claude 凭证，请确认授权已完成")
	}
	user, email, plan, kind, _, parsed := parseClaudeAuthAndProfile(authRaw, profRaw)
	if !parsed {
		return Account{}, errors.New("无法解析 Claude 登录凭证")
	}
	return Account{
		ID:       stableAccountID(AdapterClaude, user),
		Adapter:  AdapterClaude,
		User:     user,
		Email:    email,
		Alias:    strings.TrimSpace(alias),
		Plan:     plan,
		Source:   "oauth",
		AuthKind: kind,
		InPool:   true,
		SeenAt:   time.Now().UTC(),
		Auth:     authRaw,
		Profile:  profRaw,
	}, nil
}

func (claudeDriver) AddToken(_ context.Context, _ *Manager, token, alias string) (Account, error) {
	tok := strings.TrimSpace(token)
	if !isValidClaudeSetupToken(tok) {
		return Account{}, errors.New("无效的 setup-token（应以 sk-ant-oat01- 开头）")
	}
	authBytes, _ := json.Marshal(map[string]string{"setupToken": tok})
	user, email, plan, kind, _, ok := parseClaudeAuthAndProfile(authBytes, nil)
	if !ok {
		return Account{}, errors.New("无效的 setup-token")
	}
	return Account{
		ID:       stableAccountID(AdapterClaude, user),
		Adapter:  AdapterClaude,
		User:     user,
		Email:    email,
		Alias:    strings.TrimSpace(alias),
		Plan:     plan,
		Source:   "setup-token",
		AuthKind: kind,
		InPool:   true,
		SeenAt:   time.Now().UTC(),
		Auth:     authBytes,
	}, nil
}

func (claudeDriver) ImportMagpieEntry(e magpieSavedLogin) (Account, bool) {
	if e.Agent != AdapterClaude {
		return Account{}, false
	}
	user, email, plan, kind, _, ok := parseClaudeAuthAndProfile(e.Auth, e.Profile)
	if !ok {
		return Account{}, false
	}
	if user == "" {
		user = strings.TrimSpace(e.User)
	}
	if plan == "" {
		plan = e.Plan
	}
	return Account{
		ID:       stableAccountID(AdapterClaude, user),
		Adapter:  AdapterClaude,
		User:     user,
		Email:    email,
		Plan:     plan,
		Source:   "magpie",
		AuthKind: kind,
		InPool:   true,
		Lapsed:   strings.TrimSpace(e.Lapsed),
		SeenAt:   time.Now().UTC(),
		Auth:     e.Auth,
		Profile:  e.Profile,
	}, true
}

func (claudeDriver) ProbeQuota(ctx context.Context, m *Manager, acc Account, _ bool, now time.Time) (AccountQuota, bool) {
	return m.probeClaudeAccountQuota(ctx, acc, now)
}

// BindClaudeRateLimit captures the host identity before the CLI starts.
func (m *Manager) BindClaudeRateLimit(ctx context.Context) func(clowderruntime.ClaudeRateLimitInfo) {
	_, owner := (claudeDriver{}).ReadLive(ctx, m)
	if owner == "" {
		return nil
	}
	return func(info clowderruntime.ClaudeRateLimitInfo) { m.observeClaudeRateLimit(owner, info) }
}

func (m *Manager) observeClaudeRateLimit(owner string, info clowderruntime.ClaudeRateLimitInfo) {
	now := time.Now().UTC()
	if len(usage.MergeClaudeRateLimit(nil, info, now)) == 0 && info.IsUsingOverage == nil {
		return
	}
	_, id := (claudeDriver{}).ReadLive(context.Background(), m)
	if id != owner {
		return
	}
	m.mu.Lock()
	v := m.readVaultLocked()
	i := findAccountIndex(v.Accounts, id, AdapterClaude)
	if id == "" || i < 0 || v.Accounts[i].Adapter != AdapterClaude || (m.cachedLiveIDs[AdapterClaude] != "" && m.cachedLiveIDs[AdapterClaude] != id) {
		m.mu.Unlock()
		return
	}
	q := m.quotas[id]
	var windows []usage.QuotaWindow
	for _, w := range q.Windows {
		windows = append(windows, usage.QuotaWindow{Name: w.Name, Group: w.Group, UsedPercent: w.UsedPercent, SpanSeconds: w.SpanSeconds, ResetsAt: w.ResetsAt, Display: w.Display})
	}
	q.Windows = convertUsageWindows(usage.MergeClaudeRateLimit(windows, info, now))
	q.ReadAt = &now
	q.Error = ""
	v.Accounts[i].LastQuota = &q
	m.quotas[id] = q
	err := m.writeVaultLocked(v)
	notify := m.quotaObserver
	m.mu.Unlock()
	if err == nil && notify != nil {
		sample := toAccountView(v.Accounts[i], true, q)
		sample.Quota = &q
		notify(context.Background(), []AccountView{sample})
	}
}
