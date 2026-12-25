package accounts

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"net/http"
	"strings"
	"time"

	clowderruntime "github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/usage"
)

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
	found, id := (claudeDriver{}).ReadLive(context.Background(), m)
	if id != owner {
		return
	}
	var liveAuth, liveProf []byte
	for _, acc := range found {
		if acc.ID == id {
			liveAuth, liveProf = acc.Auth, acc.Profile
			break
		}
	}
	m.mu.Lock()
	v := m.readVaultLocked()
	i := findAccountIndex(v.Accounts, id, AdapterClaude)
	if id == "" || i < 0 || v.Accounts[i].Adapter != AdapterClaude || (m.cachedLiveIDs[AdapterClaude] != "" && m.cachedLiveIDs[AdapterClaude] != id) {
		m.mu.Unlock()
		return
	}
	if len(bytes.TrimSpace(liveAuth)) > 0 && !jsonRawEqual(v.Accounts[i].Auth, liveAuth) {
		v.Accounts[i].Auth = cloneRaw(liveAuth)
		v.Accounts[i].UpdatedAt = now
	}
	if len(bytes.TrimSpace(liveProf)) > 0 && !jsonRawEqual(v.Accounts[i].Profile, liveProf) {
		v.Accounts[i].Profile = cloneRaw(liveProf)
		v.Accounts[i].UpdatedAt = now
	}
	v.Accounts[i].Lapsed = ""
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
