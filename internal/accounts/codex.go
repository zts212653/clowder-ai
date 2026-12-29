package accounts

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
	clowderruntime "github.com/meow-club/clowder-ai-air/internal/runtime"
)

type codexAuthPayload struct {
	AuthMode string `json:"auth_mode,omitempty"`
	Tokens   struct {
		IDToken      string `json:"id_token,omitempty"`
		AccessToken  string `json:"access_token,omitempty"`
		RefreshToken string `json:"refresh_token,omitempty"`
		AccountID    string `json:"account_id,omitempty"`
	} `json:"tokens"`
	LastRefresh  string `json:"last_refresh,omitempty"`
	OpenAIAPIKey string `json:"OPENAI_API_KEY,omitempty"`
}

type codexIdentity struct {
	User      string
	Email     string
	AccountID string
	Plan      string
	Until     *time.Time
	IsAPIKey  bool
}

func defaultCodexHome() string {
	return clowderruntime.CodexHomeDir()
}

func codexCredStoreMode(home string) string {
	if home == "" {
		return ""
	}
	raw, err := os.ReadFile(filepath.Join(home, "config.toml"))
	if err != nil {
		return ""
	}
	return clowderruntime.ReadCodexCredStoreMode(string(raw))
}

func codexConfigUsesKeychain(home string) bool {
	if runtime.GOOS != "darwin" || home == "" {
		return false
	}
	mode := codexCredStoreMode(home)
	return mode == "keyring" || mode == "auto"
}

func codexKeychainAccount(home string) string {
	canonical, err := procutil.EvalPath(home)
	if err != nil || canonical == "" {
		canonical = filepath.Clean(home)
	}
	sum := sha256.Sum256([]byte(canonical))
	return "cli|" + hex.EncodeToString(sum[:])[:16]
}

func parseCodexAuth(raw []byte) (codexIdentity, codexAuthPayload, bool) {
	var p codexAuthPayload
	if err := json.Unmarshal(bytes.TrimSpace(raw), &p); err != nil {
		return codexIdentity{}, p, false
	}
	if strings.EqualFold(strings.TrimSpace(p.AuthMode), "apikey") && strings.TrimSpace(p.Tokens.AccessToken) == "" {
		return codexIdentity{IsAPIKey: true}, p, false
	}
	if strings.TrimSpace(p.Tokens.AccessToken) == "" {
		return codexIdentity{}, p, false
	}
	claims := decodeJWTClaims(p.Tokens.IDToken)
	email, _ := claims["email"].(string)
	email = strings.TrimSpace(email)

	authMap, _ := claims["https://api.openai.com/auth"].(map[string]any)
	plan := ""
	var until *time.Time
	accountID := strings.TrimSpace(p.Tokens.AccountID)
	if authMap != nil {
		if pt, ok := authMap["chatgpt_plan_type"].(string); ok {
			plan = normalizeCodexPlan(pt)
		}
		if aid, ok := authMap["chatgpt_account_id"].(string); ok && accountID == "" {
			accountID = strings.TrimSpace(aid)
		}
		if s, ok := authMap["chatgpt_subscription_active_until"].(string); ok && s != "" {
			if t, err := time.Parse(time.RFC3339, s); err == nil {
				utc := t.UTC()
				until = &utc
			}
		}
	}

	user := email
	if user == "" && accountID != "" {
		user = accountID
	}
	if user == "" {
		sum := sha256.Sum256(raw)
		user = "codex-" + hex.EncodeToString(sum[:6])
	}
	return codexIdentity{
		User:      user,
		Email:     email,
		AccountID: accountID,
		Plan:      plan,
		Until:     until,
	}, p, true
}

func normalizeCodexPlan(s string) string {
	s = strings.TrimSpace(s)
	if s == "" {
		return ""
	}
	switch strings.ToLower(s) {
	case "plus":
		return "Plus"
	case "pro":
		return "Pro"
	case "prolite":
		return "Pro Lite"
	case "team":
		return "Team"
	case "enterprise":
		return "Enterprise"
	case "free":
		return "Free"
	default:
		return s
	}
}

type codexFreshness struct {
	expMs         int64
	lastRefreshMs int64
	iatMs         int64
	valid         bool
}

func parseCodexFreshness(raw []byte) codexFreshness {
	var p codexAuthPayload
	if json.Unmarshal(bytes.TrimSpace(raw), &p) != nil {
		return codexFreshness{}
	}
	if strings.TrimSpace(p.Tokens.AccessToken) == "" && strings.TrimSpace(p.OpenAIAPIKey) == "" {
		return codexFreshness{}
	}
	f := codexFreshness{valid: true}
	if ts := strings.TrimSpace(p.LastRefresh); ts != "" {
		if t, err := time.Parse(time.RFC3339Nano, ts); err == nil {
			f.lastRefreshMs = t.UnixMilli()
		}
	}
	claims := decodeJWTClaims(p.Tokens.AccessToken)
	normMs := func(key string) int64 {
		v := anyFloatVal(claims[key])
		if v <= 0 {
			return 0
		}
		ms := int64(v)
		if ms < 1e12 {
			ms *= 1000
		}
		return ms
	}
	f.expMs = normMs("exp")
	f.iatMs = normMs("iat")
	return f
}

// selectPreferredCodexAuth compares fileRaw and kcRaw strictly on the same timestamp
// scale (exp vs exp, else last_refresh vs last_refresh, else iat vs iat) so mixed
// schemas never compare an expiration timestamp against a refresh timestamp.
func selectPreferredCodexAuth(fileRaw, kcRaw []byte) []byte {
	fileRaw = bytes.TrimSpace(fileRaw)
	kcRaw = bytes.TrimSpace(kcRaw)
	switch {
	case len(fileRaw) == 0:
		return kcRaw
	case len(kcRaw) == 0:
		return fileRaw
	}
	ff := parseCodexFreshness(fileRaw)
	kf := parseCodexFreshness(kcRaw)
	switch {
	case kf.valid && !ff.valid:
		return kcRaw
	case ff.valid && !kf.valid:
		return fileRaw
	case !ff.valid && !kf.valid:
		return fileRaw
	}
	for _, pair := range [][2]int64{
		{ff.expMs, kf.expMs},
		{ff.lastRefreshMs, kf.lastRefreshMs},
		{ff.iatMs, kf.iatMs},
	} {
		if pair[0] > 0 && pair[1] > 0 && pair[0] != pair[1] {
			if pair[0] > pair[1] {
				return fileRaw
			}
			return kcRaw
		}
	}
	return kcRaw
}

func (m *Manager) readCodexLiveRaw(ctx context.Context, home string) ([]byte, bool) {
	if home == "" {
		return nil, false
	}
	var fileRaw, kcRaw []byte
	if raw, err := os.ReadFile(filepath.Join(home, "auth.json")); err == nil && len(bytes.TrimSpace(raw)) > 0 {
		fileRaw = bytes.TrimSpace(raw)
	}
	if m.allowKeychain && codexConfigUsesKeychain(home) {
		if acct := codexKeychainAccount(home); acct != "" {
			if stdout, _, err := m.runDarwinSecurity(ctx, 4*time.Second, "find-generic-password", "-s", "Codex Auth", "-a", acct, "-w"); err == nil && len(bytes.TrimSpace(stdout)) > 0 {
				kcRaw = bytes.TrimSpace(stdout)
			}
		}
	}
	// When config.toml explicitly selects "keyring", prefer Keychain over any leftover auth.json.
	if codexCredStoreMode(home) == "keyring" && len(kcRaw) > 0 {
		return kcRaw, true
	}
	chosen := selectPreferredCodexAuth(fileRaw, kcRaw)
	return chosen, len(chosen) > 0
}

func (m *Manager) writeCodexLiveRaw(ctx context.Context, home string, raw []byte) error {
	if home == "" {
		return errors.New("codex home directory not found")
	}
	if err := os.MkdirAll(home, 0o700); err != nil {
		return fmt.Errorf("mkdir codex home: %w", err)
	}
	var pretty bytes.Buffer
	if err := json.Indent(&pretty, bytes.TrimSpace(raw), "", "  "); err == nil {
		pretty.WriteByte('\n')
		raw = pretty.Bytes()
	}
	if err := writeFileAtomic(filepath.Join(home, "auth.json"), raw, 0o600); err != nil {
		return fmt.Errorf("write codex auth.json: %w", err)
	}
	if m.allowKeychain && codexConfigUsesKeychain(home) {
		acct := codexKeychainAccount(home)
		if acct != "" {
			_, _, _ = m.runDarwinSecurity(ctx, 4*time.Second, "add-generic-password", "-U", "-s", "Codex Auth", "-a", acct, "-w", string(bytes.TrimSpace(raw)))
		}
	}
	return nil
}

type codexWhamUsageResp struct {
	PlanType string `json:"plan_type"`
	Credits  *struct {
		Has       bool   `json:"has_credits"`
		Unlimited bool   `json:"unlimited"`
		Balance   string `json:"balance"`
	} `json:"credits"`
	RateLimit struct {
		Allowed      *bool            `json:"allowed"`
		LimitReached *bool            `json:"limit_reached"`
		Primary      *codexWhamWindow `json:"primary_window"`
		Secondary    *codexWhamWindow `json:"secondary_window"`
	} `json:"rate_limit"`
	SpendControl *struct {
		Reached         bool `json:"reached"`
		IndividualLimit *struct {
			Unit       string `json:"unit"`
			Limit      any    `json:"limit"`
			Used       any    `json:"used"`
			ResetAt    any    `json:"reset_at"`
			ResetAfter any    `json:"reset_after_seconds"`
		} `json:"individual_limit"`
	} `json:"spend_control"`
}

type codexWhamWindow struct {
	UsedPercent        float64 `json:"used_percent"`
	LimitWindowSeconds int64   `json:"limit_window_seconds"`
	ResetAfterSeconds  int64   `json:"reset_after_seconds"`
	ResetAt            int64   `json:"reset_at"`
}

const codexOAuthClientID = "app_EMoamEEZ73f0CkXaXp7hrann"

func (m *Manager) refreshCodexOAuthToken(ctx context.Context, rawAuth []byte, refreshToken string) (updatedAuth []byte, newAccess string, permanentErr bool, err error) {
	tokenURL := strings.TrimSpace(m.codexTokenURL)
	if tokenURL == "" && m.codexBaseURL == defaultCodexBaseURL {
		tokenURL = "https://auth.openai.com/oauth/token"
	}
	if tokenURL == "" {
		return nil, "", false, errors.New("codex token refresh endpoint unavailable")
	}
	payload, _ := json.Marshal(map[string]string{
		"grant_type":    "refresh_token",
		"refresh_token": refreshToken,
		"client_id":     codexOAuthClientID,
	})
	body, permanentErr, err := m.postOAuthTokenRefresh(ctx, tokenURL, payload)
	if err != nil {
		return nil, "", permanentErr, err
	}
	var tokResp struct {
		AccessToken  string `json:"access_token"`
		RefreshToken string `json:"refresh_token"`
		IDToken      string `json:"id_token"`
	}
	if json.Unmarshal(body, &tokResp) != nil || strings.TrimSpace(tokResp.AccessToken) == "" {
		return nil, "", false, errors.New("invalid refresh response")
	}
	doc := map[string]any{}
	if json.Unmarshal(rawAuth, &doc) != nil {
		doc = map[string]any{}
	}
	toks, _ := doc["tokens"].(map[string]any)
	if toks == nil {
		toks = map[string]any{}
	}
	toks["access_token"] = strings.TrimSpace(tokResp.AccessToken)
	if strings.TrimSpace(tokResp.RefreshToken) != "" {
		toks["refresh_token"] = strings.TrimSpace(tokResp.RefreshToken)
	}
	if strings.TrimSpace(tokResp.IDToken) != "" {
		toks["id_token"] = strings.TrimSpace(tokResp.IDToken)
	}
	doc["tokens"] = toks
	doc["last_refresh"] = time.Now().UTC().Format(time.RFC3339)
	out, err := json.Marshal(doc)
	if err != nil {
		return nil, "", false, err
	}
	return out, strings.TrimSpace(tokResp.AccessToken), false, nil
}

func (m *Manager) probeCodexAccountQuota(ctx context.Context, acc Account, now time.Time) (AccountQuota, bool) {
	id, payload, ok := parseCodexAuth(acc.Auth)
	if !ok {
		return AccountQuota{Error: "凭据缺失或格式无效", ReadAt: &now}, true
	}

	body, updatedAuth, errQuota, markLapsed := m.fetchCodexWhamWithRefresh(ctx, acc.Auth, id, payload, now)
	if errQuota != nil {
		return *errQuota, markLapsed
	}
	var data codexWhamUsageResp
	if err := json.Unmarshal(body, &data); err != nil {
		return AccountQuota{Error: "无法解析 Codex 额度响应", ReadAt: &now, UpdatedAuth: updatedAuth}, false
	}
	return buildCodexQuotaResult(id, data, updatedAuth, now), false
}

func (m *Manager) fetchCodexWhamRaw(ctx context.Context, accessTok, accountID string) (int, []byte, error) {
	reqCtx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	endpoint := strings.TrimRight(m.codexBaseURL, "/") + "/wham/usage"
	req, err := http.NewRequestWithContext(reqCtx, http.MethodGet, endpoint, nil)
	if err != nil {
		return 0, nil, err
	}
	req.Header.Set("Authorization", "Bearer "+accessTok)
	req.Header.Set("Accept", "application/json")
	req.Header.Set("User-Agent", fmt.Sprintf("codex_cli_rs/0.177.0 (%s; %s)", runtime.GOOS, runtime.GOARCH))
	if accountID != "" {
		req.Header.Set("chatgpt-account-id", accountID)
	}
	resp, err := m.httpClient.Do(req)
	if err != nil {
		return 0, nil, err
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(io.LimitReader(resp.Body, 512<<10))
	return resp.StatusCode, body, nil
}

func (m *Manager) fetchCodexWhamWithRefresh(ctx context.Context, rawAuth json.RawMessage, id codexIdentity, payload codexAuthPayload, now time.Time) ([]byte, []byte, *AccountQuota, bool) {
	status, body, err := m.fetchCodexWhamRaw(ctx, payload.Tokens.AccessToken, id.AccountID)
	if err != nil {
		return nil, nil, &AccountQuota{Error: fmt.Sprintf("请求失败: %v", err), ReadAt: &now}, false
	}
	var updatedAuth []byte
	if status == http.StatusUnauthorized || status == http.StatusForbidden {
		if rt := strings.TrimSpace(payload.Tokens.RefreshToken); rt != "" {
			newRaw, newAccess, permErr, refErr := m.refreshCodexOAuthToken(ctx, rawAuth, rt)
			if refErr == nil && newAccess != "" {
				updatedAuth = newRaw
				status, body, err = m.fetchCodexWhamRaw(ctx, newAccess, id.AccountID)
				if err != nil {
					return nil, nil, &AccountQuota{Error: fmt.Sprintf("请求失败: %v", err), ReadAt: &now, UpdatedAuth: updatedAuth}, false
				}
			} else if permErr {
				return nil, nil, &AccountQuota{Error: "登录态已过期，请重新登录", ReadAt: &now}, true
			} else if m.codexTokenURL != "" || m.codexBaseURL == defaultCodexBaseURL {
				return nil, nil, &AccountQuota{Plan: id.Plan, Error: "访问令牌暂需刷新，请稍后重试", ReadAt: &now}, false
			}
		}
		if status == http.StatusUnauthorized || status == http.StatusForbidden {
			return nil, nil, &AccountQuota{Error: "登录态已过期，请重新登录", ReadAt: &now}, true
		}
	}
	if status < 200 || status >= 300 {
		return nil, nil, &AccountQuota{Error: fmt.Sprintf("上游返回 HTTP %d", status), ReadAt: &now, UpdatedAuth: updatedAuth}, false
	}
	return body, updatedAuth, nil, false
}

func buildCodexQuotaResult(id codexIdentity, data codexWhamUsageResp, updatedAuth []byte, now time.Time) AccountQuota {
	q := AccountQuota{
		Plan:        normalizeCodexPlan(data.PlanType),
		Until:       id.Until,
		Held:        data.RateLimit.LimitReached != nil && *data.RateLimit.LimitReached,
		Windows:     []QuotaWindow{},
		ReadAt:      &now,
		UpdatedAuth: updatedAuth,
	}
	if q.Plan == "" {
		q.Plan = id.Plan
	}
	if data.Credits != nil && data.Credits.Has && !data.Credits.Unlimited {
		if n, perr := strconv.ParseFloat(strings.TrimSpace(data.Credits.Balance), 64); perr == nil && n > 0 && !math.IsNaN(n) {
			q.Balance = fmt.Sprintf("%.2f credits", n)
		}
	}
	if data.RateLimit.Primary != nil {
		q.Windows = append(q.Windows, convertCodexWindow(*data.RateLimit.Primary, now))
	}
	if data.RateLimit.Secondary != nil {
		q.Windows = append(q.Windows, convertCodexWindow(*data.RateLimit.Secondary, now))
	}
	if len(q.Windows) == 0 && data.SpendControl != nil && data.SpendControl.IndividualLimit != nil {
		il := data.SpendControl.IndividualLimit
		lim, used := anyFloatVal(il.Limit), anyFloatVal(il.Used)
		if lim > 0 && used >= 0 {
			pct := math.Min(100, math.Max(0, (used/lim)*100))
			w := QuotaWindow{Name: "月度额度", UsedPercent: math.Round(pct*10) / 10}
			if ra := int64(anyFloatVal(il.ResetAt)); ra > 0 {
				t := time.Unix(ra, 0).UTC()
				w.ResetsAt = &t
			}
			q.Windows = append(q.Windows, w)
		}
	}
	return q
}

func convertCodexWindow(w codexWhamWindow, now time.Time) QuotaWindow {
	out := QuotaWindow{
		Name:        formatWindowSpan(w.LimitWindowSeconds),
		UsedPercent: math.Min(100, math.Max(0, math.Round(w.UsedPercent*10)/10)),
		SpanSeconds: w.LimitWindowSeconds,
	}
	if w.ResetAt > 0 {
		t := time.Unix(w.ResetAt, 0).UTC()
		out.ResetsAt = &t
	} else if w.ResetAfterSeconds > 0 {
		t := now.Add(time.Duration(w.ResetAfterSeconds) * time.Second).UTC()
		out.ResetsAt = &t
	}
	return out
}

func formatWindowSpan(secs int64) string {
	switch {
	case secs <= 0:
		return "窗口"
	case secs == 18000:
		return "5 小时"
	case secs == 604800:
		return "7 天"
	case secs%86400 == 0:
		return fmt.Sprintf("%d 天", secs/86400)
	case secs%3600 == 0:
		return fmt.Sprintf("%d 小时", secs/3600)
	default:
		return fmt.Sprintf("%d 分钟", secs/60)
	}
}

func decodeJWTClaims(tok string) map[string]any {
	parts := strings.Split(tok, ".")
	if len(parts) < 2 {
		return nil
	}
	b, err := base64.RawURLEncoding.DecodeString(parts[1])
	if err != nil {
		return nil
	}
	var m map[string]any
	if json.Unmarshal(b, &m) != nil {
		return nil
	}
	return m
}

func anyFloatVal(v any) float64 {
	switch x := v.(type) {
	case float64:
		return x
	case string:
		if n, err := strconv.ParseFloat(strings.TrimSpace(x), 64); err == nil {
			return n
		}
	}
	return -1
}

// --- Codex AccountDriver ---

type codexDriver struct{}

func (codexDriver) ID() string { return AdapterCodex }

func (codexDriver) Capability(spec clowderruntime.AdapterSpec, installed bool) AdapterCapability {
	return platformAccountCapability(spec, installed)
}

func (codexDriver) ReadLive(ctx context.Context, m *Manager) ([]Account, string) {
	raw, ok := m.readCodexLiveRaw(ctx, m.codexHomeFn())
	if !ok {
		return nil, ""
	}
	id, _, parsed := parseCodexAuth(raw)
	if !parsed {
		return nil, ""
	}
	now := time.Now().UTC()
	accID := stableAccountID(AdapterCodex, id.User)
	acc := Account{
		ID:       accID,
		Adapter:  AdapterCodex,
		User:     id.User,
		Email:    id.Email,
		Plan:     id.Plan,
		Until:    id.Until,
		Source:   "live",
		AuthKind: AuthKindOAuth,
		InPool:   true,
		SeenAt:   now,
		Auth:     json.RawMessage(raw),
	}
	return []Account{acc}, accID
}

func (codexDriver) WriteLive(ctx context.Context, m *Manager, acc Account) error {
	return m.writeCodexLiveRaw(ctx, m.codexHomeFn(), acc.Auth)
}

func (codexDriver) PrepareIsolatedLogin(_ *Manager) (string, map[string]string, []string, error) {
	dir, err := os.MkdirTemp("", "clowder-codex-login-*")
	if err != nil {
		return "", nil, nil, err
	}
	_ = os.WriteFile(filepath.Join(dir, "config.toml"), []byte("cli_auth_credentials_store = \"file\"\n"), 0o600)
	return dir, map[string]string{"CODEX_HOME": dir}, []string{"OPENAI_API_KEY", "CODEX_API_KEY"}, nil
}

func (codexDriver) ImportFromIsolatedDir(_ context.Context, _ *Manager, dir, alias string) (Account, error) {
	raw, err := os.ReadFile(filepath.Join(dir, "auth.json"))
	if err != nil || len(bytes.TrimSpace(raw)) == 0 {
		return Account{}, errors.New("未在登录目录检测到 Codex 凭证，请确认授权已完成")
	}
	id, _, ok := parseCodexAuth(raw)
	if !ok {
		return Account{}, errors.New("无法解析 Codex 登录凭证")
	}
	return Account{
		ID:       stableAccountID(AdapterCodex, id.User),
		Adapter:  AdapterCodex,
		User:     id.User,
		Email:    id.Email,
		Alias:    strings.TrimSpace(alias),
		Plan:     id.Plan,
		Until:    id.Until,
		Source:   "oauth",
		AuthKind: AuthKindOAuth,
		InPool:   true,
		SeenAt:   time.Now().UTC(),
		Auth:     bytes.TrimSpace(raw),
	}, nil
}

func (codexDriver) AddToken(_ context.Context, _ *Manager, _, _ string) (Account, error) {
	return Account{}, errors.New("Codex 请使用官方 OAuth / 设备码登录添加账号")
}

func (codexDriver) ImportMagpieEntry(e magpieSavedLogin) (Account, bool) {
	if e.Agent != AdapterCodex {
		return Account{}, false
	}
	id, _, ok := parseCodexAuth(e.Auth)
	if !ok {
		return Account{}, false
	}
	user := id.User
	if user == "" {
		user = strings.TrimSpace(e.User)
	}
	plan := id.Plan
	if plan == "" {
		plan = normalizeCodexPlan(e.Plan)
	}
	return Account{
		ID:       stableAccountID(AdapterCodex, user),
		Adapter:  AdapterCodex,
		User:     user,
		Email:    id.Email,
		Plan:     plan,
		Until:    id.Until,
		Source:   "magpie",
		AuthKind: AuthKindOAuth,
		InPool:   true,
		Lapsed:   strings.TrimSpace(e.Lapsed),
		SeenAt:   time.Now().UTC(),
		Auth:     e.Auth,
	}, true
}

func (codexDriver) ProbeQuota(ctx context.Context, m *Manager, acc Account, _ bool, now time.Time) (AccountQuota, bool) {
	return m.probeCodexAccountQuota(ctx, acc, now)
}
