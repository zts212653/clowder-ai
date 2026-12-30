package usage

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"math"
	"net/http"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"time"

	clowderruntime "github.com/meow-club/clowder-ai-air/internal/runtime"
)

func defaultOpenCodeAuthPath() string { return clowderruntime.OpenCodeAuthPath() }
func defaultPiAgentDir() string       { return clowderruntime.PiAgentDir() }
func (qs *QuotaService) discoverZaiCredential() (apiKey, baseURL, source string) {
	if k := strings.TrimSpace(qs.envLookupFn("ZHIPU_API_KEY")); k != "" {
		return k, qs.zaiCNBaseURL, "ZHIPU_API_KEY"
	}
	if k := strings.TrimSpace(qs.envLookupFn("ZAI_API_KEY")); k != "" {
		return k, qs.zaiGlobalURL, "ZAI_API_KEY"
	}
	piDir := qs.piAgentDirFn()
	if piDir == "" {
		return "", "", ""
	}
	raw, err := os.ReadFile(filepath.Join(piDir, "auth.json"))
	if err != nil {
		return "", "", ""
	}
	var entries map[string]struct {
		Key    string `json:"key"`
		APIKey string `json:"apiKey"`
		Token  string `json:"token"`
	}
	if json.Unmarshal(raw, &entries) != nil {
		return "", "", ""
	}
	for _, cand := range []struct {
		name string
		cn   bool
	}{
		{"zai-coding-cn", true},
		{"zhipu-coding", true},
		{"zhipu", true},
		{"bigmodel", true},
		{"zai-coding", false},
		{"zai", false},
	} {
		e, ok := entries[cand.name]
		if !ok {
			continue
		}
		key := firstNonEmpty(e.Key, e.APIKey, e.Token)
		if key == "" {
			continue
		}
		if cand.cn {
			return key, qs.zaiCNBaseURL, cand.name
		}
		return key, qs.zaiGlobalURL, cand.name
	}
	return "", "", ""
}

func (qs *QuotaService) probeZai(ctx context.Context, now time.Time) (QuotaCard, bool) {
	apiKey, baseURL, source := qs.discoverZaiCredential()
	if apiKey == "" || baseURL == "" {
		return QuotaCard{}, false
	}

	reqCtx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	endpoint := strings.TrimRight(baseURL, "/") + "/api/monitor/usage/quota/limit"
	req, err := http.NewRequestWithContext(reqCtx, http.MethodGet, endpoint, nil)
	if err != nil {
		return QuotaCard{}, false
	}
	// Zhipu / Z.ai monitor endpoint takes the raw API key in Authorization header.
	req.Header.Set("Authorization", apiKey)
	req.Header.Set("Accept", "application/json")

	card := QuotaCard{
		Provider: "zai",
		Name:     "GLM Coding Plan",
		Account:  source,
		Windows:  []QuotaWindow{},
	}

	resp, err := qs.httpClient.Do(req)
	if err != nil {
		card.Error = fmt.Sprintf("请求失败: %v", err)
		return card, true
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(io.LimitReader(resp.Body, 512<<10))
	if resp.StatusCode == http.StatusUnauthorized || resp.StatusCode == http.StatusForbidden {
		card.Error = "API Key 无效或已失效"
		return card, true
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		card.Error = fmt.Sprintf("上游返回 HTTP %d", resp.StatusCode)
		return card, true
	}

	plan, ws, ok, errMsg := parseZaiQuotaJSON(body)
	if !ok {
		if errMsg != "" {
			card.Error = errMsg
			return card, true
		}
		// Pay-as-you-go key with no coding plan limits: stay quiet.
		return QuotaCard{}, false
	}
	card.Plan = plan
	card.Windows = ws
	tNow := now
	card.ReadAt = &tNow
	return card, true
}

func parseZaiQuotaJSON(body []byte) (plan string, windows []QuotaWindow, ok bool, errMsg string) {
	var r struct {
		Success *bool  `json:"success"`
		Code    int    `json:"code"`
		Msg     string `json:"msg"`
		Data    *struct {
			Level  string `json:"level"`
			Limits []struct {
				Type          string   `json:"type"`
				Unit          int      `json:"unit"`
				Number        int      `json:"number"`
				Percentage    *float64 `json:"percentage"`
				NextResetTime int64    `json:"nextResetTime"`
			} `json:"limits"`
		} `json:"data"`
	}
	if err := json.Unmarshal(body, &r); err != nil {
		return "", nil, false, "无法解析智谱额度响应"
	}
	if (r.Success != nil && !*r.Success) || r.Data == nil {
		msg := strings.TrimSpace(r.Msg)
		lower := strings.ToLower(msg)
		// Non-plan / expired pay-as-you-go key: stay quiet rather than showing a noisy error card.
		if msg == "" || strings.Contains(lower, "不存在") || strings.Contains(lower, "no coding plan") || strings.Contains(lower, "not found") {
			return "", nil, false, ""
		}
		return "", nil, false, msg
	}
	if len(r.Data.Limits) == 0 {
		return "", nil, false, ""
	}

	ws := make([]QuotaWindow, 0, len(r.Data.Limits))
	for _, l := range r.Data.Limits {
		var used float64
		if l.Percentage != nil {
			used = math.Min(100, math.Max(0, math.Round(*l.Percentage*10)/10))
		}
		w := QuotaWindow{UsedPercent: used}
		if l.NextResetTime > 0 {
			t := time.UnixMilli(l.NextResetTime).UTC()
			w.ResetsAt = &t
		}
		switch {
		case strings.EqualFold(l.Type, "TIME_LIMIT"):
			w.Name = "MCP · 月度"
			w.SpanSeconds = 30 * 86400
		case l.Unit == 3:
			n := l.Number
			if n <= 0 {
				n = 5
			}
			w.Name = fmt.Sprintf("%d 小时", n)
			w.SpanSeconds = int64(n) * 3600
		case l.Unit == 6:
			w.Name = "7 天"
			w.SpanSeconds = 7 * 86400
		default:
			w.Name = "额度"
		}
		ws = append(ws, w)
	}
	sort.SliceStable(ws, func(i, j int) bool {
		si, sj := ws[i].SpanSeconds, ws[j].SpanSeconds
		if si == 0 {
			si = math.MaxInt64
		}
		if sj == 0 {
			sj = math.MaxInt64
		}
		return si < sj
	})
	return strings.TrimSpace(r.Data.Level), ws, true, ""
}

// --- 5. Kimi Code / Moonshot Quota & Balance Probe ---

func ParseKimiCodeUsageJSON(body []byte) ([]QuotaWindow, bool) {
	return parseKimiCodeUsageJSON(body)
}

func parseKimiCodeUsageJSON(body []byte) ([]QuotaWindow, bool) {
	var r struct {
		Usage  map[string]any            `json:"usage"`
		Usages map[string]map[string]any `json:"usages"`
		Limits []struct {
			Window map[string]any `json:"window"`
			Detail map[string]any `json:"detail"`
		} `json:"limits"`
	}
	if err := json.Unmarshal(body, &r); err != nil {
		return nil, false
	}

	var out []QuotaWindow
	for _, l := range r.Limits {
		d := l.Detail
		if d == nil {
			d = l.Window
		}
		spanSecs := kimiWindowSpanSeconds(l.Window)
		name := formatWindowSpan(spanSecs)
		if spanSecs == 30*86400 {
			name = "月度"
		}
		if w, ok := buildKimiLimitWindow(d, name, spanSecs); ok {
			out = append(out, w)
		}
	}
	if len(out) == 0 && r.Usage != nil {
		if w, ok := buildKimiLimitWindow(r.Usage, "7 天", 7*86400); ok {
			out = append(out, w)
		}
	}
	out = mergeKimiUsagesMap(out, r.Usages)
	if len(out) == 0 {
		return nil, false
	}
	sort.SliceStable(out, func(i, j int) bool {
		si, sj := out[i].SpanSeconds, out[j].SpanSeconds
		if si == 0 {
			si = math.MaxInt64
		}
		if sj == 0 {
			sj = math.MaxInt64
		}
		return si < sj
	})
	return out, true
}

func kimiResetTimeOf(d map[string]any) *time.Time {
	for _, k := range []string{"resetTime", "resetAt", "reset_at", "reset_time"} {
		if s, _ := d[k].(string); s != "" {
			if t, err := time.Parse(time.RFC3339Nano, s); err == nil {
				utc := t.UTC()
				return &utc
			}
		}
		if n := anyFloat(d[k]); n > 0 {
			t := time.Unix(int64(n), 0).UTC()
			if n > 1e11 {
				t = time.UnixMilli(int64(n)).UTC()
			}
			return &t
		}
	}
	return nil
}

func kimiWindowSpanSeconds(win map[string]any) int64 {
	dur := anyFloat(win["duration"])
	unit, _ := win["timeUnit"].(string)
	switch {
	case strings.Contains(unit, "MINUTE"):
		return int64(dur) * 60
	case strings.Contains(unit, "HOUR"):
		return int64(dur) * 3600
	case strings.Contains(unit, "DAY"):
		return int64(dur) * 86400
	case strings.Contains(unit, "WEEK"):
		return int64(dur) * 7 * 86400
	case strings.Contains(unit, "MONTH"):
		return int64(dur) * 30 * 86400
	default:
		return 0
	}
}

func buildKimiLimitWindow(d map[string]any, name string, spanSecs int64) (QuotaWindow, bool) {
	lim := anyFloat(d["limit"])
	if lim <= 0 {
		return QuotaWindow{}, false
	}
	used := anyFloat(d["used"])
	if used < 0 {
		rem := anyFloat(d["remaining"])
		if rem < 0 {
			return QuotaWindow{}, false
		}
		used = lim - rem
	}
	pct := math.Min(100, math.Max(0, math.Round((used/lim)*1000)/10))
	return QuotaWindow{Name: name, UsedPercent: pct, SpanSeconds: spanSecs, ResetsAt: kimiResetTimeOf(d)}, true
}

func mergeKimiUsagesMap(out []QuotaWindow, usages map[string]map[string]any) []QuotaWindow {
	for _, spec := range []struct {
		key, camel, name string
		spanSecs         int64
	}{
		{"limit_5h", "limit5h", "5 小时", 5 * 3600},
		{"limit_7d", "limit7d", "7 天", 7 * 86400},
		{"limit_month_total", "limitMonthTotal", "月度", 30 * 86400},
		{"limit_month_code", "limitMonthCode", "月度", 30 * 86400},
	} {
		d := usages[spec.key]
		if d == nil {
			d = usages[spec.camel]
		}
		if d == nil {
			continue
		}
		ratio := anyFloat(d["used_ratio"])
		if ratio < 0 {
			ratio = anyFloat(d["usedRatio"])
		}
		if ratio < 0 {
			continue
		}
		pct := math.Min(100, math.Max(0, math.Round(ratio*1000)/10))
		win := QuotaWindow{Name: spec.name, UsedPercent: pct, SpanSeconds: spec.spanSecs, ResetsAt: kimiResetTimeOf(d)}
		dup := false
		for i := range out {
			if out[i].SpanSeconds == spec.spanSecs {
				out[i] = win
				dup = true
				break
			}
		}
		if !dup {
			out = append(out, win)
		}
	}
	return out
}

// --- 6. DeepSeek API Balance Probe ---
func ParseDeepSeekBalanceJSON(body []byte) (balance string, windows []QuotaWindow, held bool, ok bool) {
	var r struct {
		IsAvailable  bool `json:"is_available"`
		BalanceInfos []struct {
			Currency        string `json:"currency"`
			TotalBalance    string `json:"total_balance"`
			GrantedBalance  string `json:"granted_balance"`
			ToppedUpBalance string `json:"topped_up_balance"`
		} `json:"balance_infos"`
	}
	if json.Unmarshal(body, &r) != nil || len(r.BalanceInfos) == 0 {
		return "", nil, false, false
	}

	var parts []string
	windows = []QuotaWindow{}
	for _, info := range r.BalanceInfos {
		sign := currencySymbol(info.Currency)
		tot, err := strconv.ParseFloat(strings.TrimSpace(info.TotalBalance), 64)
		if err != nil {
			continue
		}
		parts = append(parts, fmt.Sprintf("%s%.2f", sign, tot))
		granted, _ := strconv.ParseFloat(strings.TrimSpace(info.GrantedBalance), 64)
		topped, _ := strconv.ParseFloat(strings.TrimSpace(info.ToppedUpBalance), 64)
		if granted > 0 && topped > 0 {
			windows = append(windows,
				QuotaWindow{Name: "充值余额", Display: fmt.Sprintf("%s%.2f", sign, topped)},
				QuotaWindow{Name: "赠送余额", Display: fmt.Sprintf("%s%.2f", sign, granted)},
			)
		} else {
			windows = append(windows, QuotaWindow{
				Name:    "账户余额",
				Display: fmt.Sprintf("%s%.2f", sign, tot),
			})
		}
	}
	if len(parts) == 0 {
		return "", nil, false, false
	}
	return strings.Join(parts, " · "), windows, !r.IsAvailable, true
}

func currencySymbol(code string) string {
	switch strings.ToUpper(strings.TrimSpace(code)) {
	case "CNY", "RMB":
		return "¥"
	case "USD":
		return "$"
	case "EUR":
		return "€"
	default:
		if code != "" {
			return strings.ToUpper(code) + " "
		}
		return ""
	}
}

// ProbeGeminiCodeAssist queries Google Code Assist loadCodeAssist + retrieveUserQuota
// for a single Gemini CLI OAuth access token. Shared by QuotaService and accounts.geminiDriver.
func ProbeGeminiCodeAssist(
	ctx context.Context,
	client *http.Client,
	baseURL string,
	token string,
	project string,
	_ time.Time,
) (plan string, windows []QuotaWindow, status int, err error) {
	if client == nil {
		client = http.DefaultClient
	}
	base := strings.TrimRight(strings.TrimSpace(baseURL), "/")
	if base == "" {
		base = "https://cloudcode-pa.googleapis.com"
	}
	reqCtx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()

	loadBody := map[string]any{
		"metadata": map[string]any{"ideType": "IDE_UNSPECIFIED", "platform": "PLATFORM_UNSPECIFIED", "pluginType": "GEMINI"},
	}
	if project != "" {
		loadBody["cloudaicompanionProject"] = project
	}
	var loadResp struct {
		CloudaicompanionProject string `json:"cloudaicompanionProject"`
		CurrentTier             *struct {
			ID   string `json:"id"`
			Name string `json:"name"`
		} `json:"currentTier"`
	}
	status, err = postGeminiCodeAssistJSON(reqCtx, client, base+"/v1internal:loadCodeAssist", token, loadBody, &loadResp)
	if err != nil {
		return "", nil, status, err
	}
	if loadResp.CurrentTier != nil {
		plan = firstNonEmpty(loadResp.CurrentTier.Name, loadResp.CurrentTier.ID)
	}
	projID := firstNonEmpty(loadResp.CloudaicompanionProject, project)
	if projID == "" {
		return plan, []QuotaWindow{{Name: "账号状态", Display: "已登录（未绑定 GCP 项目）"}}, http.StatusOK, nil
	}

	var quotaResp struct {
		Buckets []struct {
			ModelID           string   `json:"modelId"`
			RemainingFraction *float64 `json:"remainingFraction"`
			ResetTime         string   `json:"resetTime"`
		} `json:"buckets"`
	}
	status, err = postGeminiCodeAssistJSON(reqCtx, client, base+"/v1internal:retrieveUserQuota", token, map[string]any{"project": projID}, &quotaResp)
	if err != nil {
		return plan, nil, status, err
	}

	seen := map[string]bool{}
	var ws []QuotaWindow
	for _, b := range quotaResp.Buckets {
		id := strings.TrimSpace(b.ModelID)
		if id == "" || seen[id] || strings.HasSuffix(id, "_vertex") || b.RemainingFraction == nil {
			continue
		}
		seen[id] = true
		used := math.Min(100, math.Max(0, math.Round((1.0-*b.RemainingFraction)*1000)/10))
		qw := QuotaWindow{Name: id, UsedPercent: used}
		if ts := strings.TrimSpace(b.ResetTime); ts != "" {
			if t, parseErr := time.Parse(time.RFC3339, ts); parseErr == nil {
				utc := t.UTC()
				qw.ResetsAt = &utc
				qw.SpanSeconds = 24 * 3600
			}
		}
		ws = append(ws, qw)
	}
	sort.Slice(ws, func(i, j int) bool { return ws[i].Name < ws[j].Name })
	if len(ws) == 0 {
		ws = []QuotaWindow{{Name: "账号状态", Display: "已登录"}}
	}
	return plan, ws, http.StatusOK, nil
}

func postGeminiCodeAssistJSON(ctx context.Context, client *http.Client, endpoint, token string, reqBody any, out any) (int, error) {
	payload, err := json.Marshal(reqBody)
	if err != nil {
		return 0, err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, bytes.NewReader(payload))
	if err != nil {
		return 0, err
	}
	req.Header.Set("Authorization", "Bearer "+token)
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Accept", "application/json")
	resp, err := client.Do(req)
	if err != nil {
		return 0, err
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(io.LimitReader(resp.Body, 512<<10))
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return resp.StatusCode, fmt.Errorf("HTTP %d", resp.StatusCode)
	}
	if out != nil && len(bytes.TrimSpace(body)) > 0 {
		if err := json.Unmarshal(body, out); err != nil {
			return resp.StatusCode, err
		}
	}
	return resp.StatusCode, nil
}

// SetHTTPClient overrides the HTTP client used for direct quota probes.
// Call before concurrent probes start (e.g. to keep unit tests offline).
func (qs *QuotaService) SetHTTPClient(client *http.Client) {
	if qs != nil && client != nil {
		qs.httpClient = client
	}
}
