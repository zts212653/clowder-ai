package usage

import (
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"math"
	"net/http"
	"net/url"
	"sort"
	"strconv"
	"strings"
	"time"
)

const (
	DefaultCodeArtsInferHubBase = "https://snap-access.cn-north-4.myhuaweicloud.com"
	DefaultCodeArtsOpenGWBase   = "https://opengw.developer.huaweicloud.com"

	codeartsSnapStatsPath      = "/snap-manager/v1/statistics/plugin"
	codeartsBenefitBalancePath = "/api/v1/user/tokens/balance"
	codeartsTotalCreditMetric  = "usageTotalPackageCredit"
)

var (
	codeartsSignedHosts = map[string]bool{
		"snap-access.cn-north-4.myhuaweicloud.com": true,
		"opengw.developer.huaweicloud.com":         true,
	}
	codeartsCreditLabels = map[string]string{
		"usageTotalPackageCredit":    "总积分",
		"usageBasicPackageCredit":    "基础积分包",
		"usageOnDemandPackageCredit": "按需积分包",
		"usageBonusPackageCredit":    "赠送积分包",
	}
	codeartsMonthlyMetrics = map[string]bool{
		"usageTotalPackageCredit": true,
		"usageBasicPackageCredit": true,
	}
	beijingZone = time.FixedZone("CST", 8*3600)
)

// CodeArtsCredential holds Huawei Cloud temporary AK/SK/security_token credentials
// parsed from CodeArts auth.json or an explicit credential JSON paste.
type CodeArtsCredential struct {
	AccessKeyID     string `json:"access_key_id"`
	SecretAccessKey string `json:"secret_access_key"`
	SecurityToken   string `json:"security_token,omitempty"`
	RefreshToken    string `json:"refresh_token,omitempty"`
	ExpiresAt       string `json:"expires_at,omitempty"`
	DomainID        string `json:"domain_id,omitempty"`
	DomainName      string `json:"domain_name,omitempty"`
	UserName        string `json:"user_name,omitempty"`
	UserPhone       string `json:"user_phone,omitempty"`
}

// ExtractCodeArtsCredential extracts Huawei Cloud AK/SK credentials from:
// 1. a direct credential object `{access_key_id, secret_access_key, ...}`;
// 2. an OAuth entry `{type:"oauth", access:"{...}", refresh:"..."}`;
// 3. a full CodeArts auth.json map `{"inferhub-provider":{...}}`.
func ExtractCodeArtsCredential(raw []byte) (CodeArtsCredential, bool) {
	trimmed := bytes.TrimSpace(bytes.TrimPrefix(raw, []byte("\xef\xbb\xbf")))
	if len(trimmed) == 0 {
		return CodeArtsCredential{}, false
	}
	var obj map[string]any
	if json.Unmarshal(trimmed, &obj) != nil || obj == nil {
		return CodeArtsCredential{}, false
	}
	return extractCodeArtsCredMap(obj)
}

func extractCodeArtsCredMap(obj map[string]any) (CodeArtsCredential, bool) {
	if obj == nil {
		return CodeArtsCredential{}, false
	}
	if ak := strFromMap(obj, "access_key_id"); ak != "" {
		if sk := strFromMap(obj, "secret_access_key"); sk != "" {
			return CodeArtsCredential{
				AccessKeyID:     ak,
				SecretAccessKey: sk,
				SecurityToken:   strFromMap(obj, "security_token"),
				RefreshToken:    strFromMap(obj, "refresh_token"),
				ExpiresAt:       strFromMap(obj, "expires_at"),
				DomainID:        strFromMap(obj, "domain_id"),
				DomainName:      strFromMap(obj, "domain_name"),
				UserName:        strFromMap(obj, "user_name"),
				UserPhone:       strFromMap(obj, "user_phone"),
			}, true
		}
	}
	if accStr, ok := obj["access"].(string); ok && strings.TrimSpace(accStr) != "" {
		if cred, ok := ExtractCodeArtsCredential([]byte(accStr)); ok {
			if cred.RefreshToken == "" {
				cred.RefreshToken = strFromMap(obj, "refresh")
			}
			mergeCodeArtsAccountMeta(&cred, obj["accountId"])
			return cred, true
		}
	}
	if prov, ok := obj["inferhub-provider"].(map[string]any); ok {
		return extractCodeArtsCredMap(prov)
	}
	return CodeArtsCredential{}, false
}

func mergeCodeArtsAccountMeta(cred *CodeArtsCredential, rawAccountID any) {
	var meta map[string]any
	switch v := rawAccountID.(type) {
	case string:
		_ = json.Unmarshal([]byte(strings.TrimSpace(v)), &meta)
	case map[string]any:
		meta = v
	}
	if meta == nil {
		return
	}
	if cred.DomainID == "" {
		cred.DomainID = strFromMap(meta, "domain_id")
	}
	if cred.DomainName == "" {
		cred.DomainName = strFromMap(meta, "domain_name")
	}
	if cred.UserName == "" {
		cred.UserName = strFromMap(meta, "user_name")
	}
}

func strFromMap(m map[string]any, key string) string {
	s, _ := m[key].(string)
	return strings.TrimSpace(s)
}

func numFromAny(v any) float64 {
	switch x := v.(type) {
	case float64:
		if !math.IsNaN(x) && !math.IsInf(x, 0) {
			return x
		}
	case int:
		return float64(x)
	case int64:
		return float64(x)
	case string:
		if f, err := strconv.ParseFloat(strings.TrimSpace(x), 64); err == nil && !math.IsNaN(f) && !math.IsInf(f, 0) {
			return f
		}
	}
	return 0
}

func parseCodeArtsVendorTime(v any) (time.Time, bool) {
	switch x := v.(type) {
	case float64:
		if x <= 0 || math.IsNaN(x) || math.IsInf(x, 0) {
			return time.Time{}, false
		}
		if x < 1e11 {
			return time.Unix(int64(x), 0).UTC(), true
		}
		return time.UnixMilli(int64(x)).UTC(), true
	case string:
		s := strings.TrimSpace(x)
		if s == "" {
			return time.Time{}, false
		}
		if n, err := strconv.ParseInt(s, 10, 64); err == nil && n > 0 {
			return parseCodeArtsVendorTime(float64(n))
		}
		for _, layout := range []string{time.RFC3339, time.RFC3339Nano, "2006-01-02 15:04:05", "2006-01-02T15:04:05", "2006-01-02"} {
			if strings.Contains(layout, "Z") {
				if t, err := time.Parse(layout, s); err == nil {
					return t.UTC(), true
				}
			} else if t, err := time.ParseInLocation(layout, s, beijingZone); err == nil {
				return t.UTC(), true
			}
		}
	}
	return time.Time{}, false
}

func isAllowedCodeArtsSignURL(rawURL string, allowLoopback bool) bool {
	u, err := url.Parse(rawURL)
	if err != nil {
		return false
	}
	if u.Scheme == "https" && codeartsSignedHosts[strings.ToLower(u.Hostname())] {
		return true
	}
	if allowLoopback && (u.Scheme == "http" || u.Scheme == "https") {
		h := strings.ToLower(u.Hostname())
		return h == "127.0.0.1" || h == "localhost" || h == "::1"
	}
	return false
}

func hwURLEncode(s string) string {
	esc := url.QueryEscape(s)
	esc = strings.ReplaceAll(esc, "+", "%20")
	esc = strings.ReplaceAll(esc, "*", "%2A")
	esc = strings.ReplaceAll(esc, "%7E", "~")
	return esc
}

func signCodeArtsRequest(method string, u *url.URL, headers map[string]string, ak, sk string, body []byte, now time.Time) http.Header {
	lower := map[string]string{}
	for k, v := range headers {
		lk := strings.ToLower(strings.TrimSpace(k))
		if lk == "" {
			continue
		}
		lower[lk] = v
	}
	if strings.Contains(lower["content-type"], "multipart/form-data") {
		delete(lower, "content-type")
	}
	sdkDate := now.UTC().Format("20060102T150405Z")
	lower["x-sdk-date"] = sdkDate
	lower["host"] = u.Host

	keys := make([]string, 0, len(lower))
	for k := range lower {
		keys = append(keys, k)
	}
	sort.Strings(keys)

	var canonHeaders strings.Builder
	for _, k := range keys {
		canonHeaders.WriteString(k)
		canonHeaders.WriteByte(':')
		canonHeaders.WriteString(lower[k])
		canonHeaders.WriteByte('\n')
	}
	signedHeaders := strings.Join(keys, ";")

	canonURI := u.Path
	if canonURI == "" {
		canonURI = "/"
	} else if !strings.HasSuffix(canonURI, "/") {
		canonURI += "/"
	}

	type qp struct{ k, v string }
	var pairs []qp
	for k, vals := range u.Query() {
		for _, v := range vals {
			pairs = append(pairs, qp{k, v})
		}
	}
	sort.Slice(pairs, func(i, j int) bool {
		if pairs[i].k != pairs[j].k {
			return pairs[i].k < pairs[j].k
		}
		return pairs[i].v < pairs[j].v
	})
	qParts := make([]string, 0, len(pairs))
	for _, p := range pairs {
		qParts = append(qParts, hwURLEncode(p.k)+"="+hwURLEncode(p.v))
	}

	bodyHash := sha256Hex(body)
	canonical := strings.Join([]string{
		strings.ToUpper(method),
		canonURI,
		strings.Join(qParts, "&"),
		canonHeaders.String(),
		signedHeaders,
		bodyHash,
	}, "\n")
	toSign := strings.Join([]string{"SDK-HMAC-SHA256", sdkDate, sha256Hex([]byte(canonical))}, "\n")

	mac := hmac.New(sha256.New, []byte(sk))
	mac.Write([]byte(toSign))
	sig := hex.EncodeToString(mac.Sum(nil))

	out := make(http.Header, len(keys)+1)
	for _, k := range keys {
		if k != "host" {
			out.Set(k, lower[k])
		}
	}
	out.Set("Authorization", fmt.Sprintf("SDK-HMAC-SHA256 Access=%s,SignedHeaders=%s,Signature=%s", ak, signedHeaders, sig))
	return out
}

func sha256Hex(data []byte) string {
	sum := sha256.Sum256(data)
	return hex.EncodeToString(sum[:])
}

func formatCodeArtsCredit(v float64) string {
	if v < 0 || math.IsNaN(v) || math.IsInf(v, 0) {
		v = 0
	}
	if v >= 1e8 {
		return fmt.Sprintf("%.1f亿", v/1e8)
	}
	if v >= 1e4 {
		return fmt.Sprintf("%.1f万", v/1e4)
	}
	return strconv.FormatInt(int64(math.Round(v)), 10)
}

func nextBeijingMidnightUTC(now time.Time) time.Time {
	bj := now.In(beijingZone)
	next := time.Date(bj.Year(), bj.Month(), bj.Day()+1, 0, 0, 0, 0, beijingZone)
	return next.UTC()
}

// MapCodeArtsUsageToQuota parses CodeArts statistics + optional free benefit JSON
// responses into a normalized QuotaCard.
func MapCodeArtsUsageToQuota(statsRaw, benefitRaw []byte, now time.Time) QuotaCard {
	readAt := now
	card := QuotaCard{Provider: "codearts", Name: "CodeArts", ReadAt: &readAt}
	var root map[string]any
	if json.Unmarshal(statsRaw, &root) != nil || root == nil {
		card.Error = "无法解析 CodeArts 额度响应"
		return card
	}
	data := root
	if codeNum, hasCode := root["code"].(float64); hasCode {
		if int(codeNum) != 0 {
			msg := strFromMap(root, "message")
			if msg == "" {
				msg = strFromMap(root, "msg")
			}
			if msg == "" {
				msg = fmt.Sprintf("CodeArts code %d", int(codeNum))
			}
			card.Error = msg
			return card
		}
		if d, ok := root["data"].(map[string]any); ok {
			data = d
		} else {
			card.Error = "无法解析 CodeArts 额度响应"
			return card
		}
	}

	if pkg, ok := data["package"].(map[string]any); ok {
		for _, k := range []string{"package_name_cn", "package_name_en", "spec_code"} {
			if s := strFromMap(pkg, k); s != "" {
				card.Plan = s
				break
			}
		}
	}
	var resetsAt *time.Time
	if t, ok := parseCodeArtsVendorTime(data["end_date"]); ok {
		resetsAt = &t
		card.Until = &t
	}

	if metrics, ok := data["metrics"].([]any); ok {
		for _, rawItem := range metrics {
			rec, _ := rawItem.(map[string]any)
			if rec == nil {
				continue
			}
			name := strFromMap(rec, "name")
			label, ok := codeartsCreditLabels[name]
			if !ok {
				continue
			}
			limit := numFromAny(rec["package_credit_amount"])
			remain := numFromAny(rec["package_credit_remain"])
			if limit <= 0 && remain <= 0 {
				continue
			}
			used := math.Max(0, limit-remain)
			pct := 0.0
			if limit > 0 {
				pct = math.Min(100, math.Max(0, (used/limit)*100))
			}
			expiring := numFromAny(rec["package_credit_expiring_amount"])
			display := fmt.Sprintf("%s / %s", formatCodeArtsCredit(used), formatCodeArtsCredit(limit))
			if expiring > 0 {
				display = fmt.Sprintf("%s / %s · %s 即将过期", formatCodeArtsCredit(used), formatCodeArtsCredit(limit), formatCodeArtsCredit(expiring))
			}
			if name == codeartsTotalCreditMetric {
				card.Balance = fmt.Sprintf("剩余 %s 积分", formatCodeArtsCredit(remain))
			}
			win := QuotaWindow{
				Name:        label,
				UsedPercent: math.Round(pct*10) / 10,
				Display:     display,
			}
			if name != codeartsTotalCreditMetric {
				win.Group = "积分明细"
			}
			if codeartsMonthlyMetrics[name] && resetsAt != nil {
				win.ResetsAt = resetsAt
			}
			card.Windows = append(card.Windows, win)
		}
	}
	sort.SliceStable(card.Windows, func(i, j int) bool {
		totalLabel := codeartsCreditLabels[codeartsTotalCreditMetric]
		if card.Windows[i].Name == totalLabel {
			return true
		}
		if card.Windows[j].Name == totalLabel {
			return false
		}
		return false
	})

	if len(bytes.TrimSpace(benefitRaw)) > 0 {
		var bRoot map[string]any
		if json.Unmarshal(benefitRaw, &bRoot) == nil && bRoot != nil {
			rec := bRoot
			if r, ok := bRoot["result"].(map[string]any); ok {
				rec = r
			} else if d, ok := bRoot["data"].(map[string]any); ok {
				rec = d
			}
			if limit := numFromAny(rec["daily_token_limit"]); limit > 0 {
				used := math.Min(limit, math.Max(0, numFromAny(rec["daily_tokens_used"])))
				pct := math.Round((used/limit)*1000) / 10
				reset := nextBeijingMidnightUTC(now)
				card.Windows = append(card.Windows, QuotaWindow{
					Name:        "每日免费额度",
					Group:       "免费池",
					UsedPercent: pct,
					SpanSeconds: 86400,
					ResetsAt:    &reset,
					Display:     fmt.Sprintf("%s / %s", formatCodeArtsCredit(used), formatCodeArtsCredit(limit)),
				})
			}
		}
	}

	if len(card.Windows) == 0 && card.Error == "" {
		card.Error = "当前账号暂无积分额度"
	}
	return card
}

// FetchCodeArtsQuota queries Huawei Cloud CodeArts credit & free-benefit endpoints
// signed with SDK-HMAC-SHA256. inferHubBase/openGWBase may be overridden in tests.
func FetchCodeArtsQuota(
	ctx context.Context,
	client *http.Client,
	cred CodeArtsCredential,
	inferHubBase, openGWBase string,
	now time.Time,
) (card QuotaCard, markLapsed bool, staleReason string) {
	readAt := now
	card = QuotaCard{Provider: "codearts", Name: "CodeArts", ReadAt: &readAt}
	if cred.AccessKeyID == "" || cred.SecretAccessKey == "" {
		card.Error = "缺少 CodeArts 华为云凭据（AK/SK）"
		return card, false, ""
	}
	hasRefresh := strings.TrimSpace(cred.RefreshToken) != ""
	if exp, ok := parseCodeArtsVendorTime(cred.ExpiresAt); ok && !exp.After(now) {
		if hasRefresh {
			card.Error = "CodeArts 临时访问凭据待 CLI 自动续期，暂无法查询积分"
			return card, false, "refreshable_expired"
		}
		card.Error = "CodeArts 临时凭据已过期，请重新登录"
		return card, true, ""
	}

	allowLoopback := inferHubBase != "" || openGWBase != ""
	if inferHubBase == "" {
		inferHubBase = DefaultCodeArtsInferHubBase
	}
	if openGWBase == "" {
		openGWBase = DefaultCodeArtsOpenGWBase
	}
	if client == nil {
		client = NewQuotaHTTPClient()
	}

	readSigned := func(rawURL string, extra map[string]string) (int, []byte, error) {
		if !isAllowedCodeArtsSignURL(rawURL, allowLoopback) {
			return 0, nil, fmt.Errorf("refusing to sign request to disallowed host: %s", rawURL)
		}
		u, err := url.Parse(rawURL)
		if err != nil {
			return 0, nil, err
		}
		reqCtx, cancel := context.WithTimeout(ctx, 15*time.Second)
		defer cancel()
		req, err := http.NewRequestWithContext(reqCtx, http.MethodGet, rawURL, nil)
		if err != nil {
			return 0, nil, err
		}
		signed := signCodeArtsRequest(http.MethodGet, u, map[string]string{"x-security-token": cred.SecurityToken}, cred.AccessKeyID, cred.SecretAccessKey, nil, now)
		for k, vals := range signed {
			req.Header[k] = vals
		}
		for k, v := range extra {
			req.Header.Set(k, v)
		}
		noRedirect := *client
		noRedirect.CheckRedirect = func(*http.Request, []*http.Request) error {
			return http.ErrUseLastResponse
		}
		resp, err := noRedirect.Do(req)
		if err != nil {
			return 0, nil, err
		}
		defer resp.Body.Close()
		body, err := io.ReadAll(io.LimitReader(resp.Body, 2<<20))
		return resp.StatusCode, body, err
	}

	status, statsBody, err := readSigned(strings.TrimRight(inferHubBase, "/")+codeartsSnapStatsPath, map[string]string{
		"Agent-Type": "PromptCenter",
		"X-Language": "zh-cn",
	})
	if err != nil {
		card.Error = fmt.Sprintf("查询 CodeArts 额度失败: %v", err)
		return card, false, ""
	}
	if status == http.StatusUnauthorized || status == http.StatusForbidden {
		if hasRefresh {
			card.Error = fmt.Sprintf("CodeArts 临时访问凭据已失效（HTTP %d），待 CLI 自动续期后可查询积分", status)
			return card, false, "refreshable_rejected"
		}
		card.Error = fmt.Sprintf("CodeArts 登录态已失效（HTTP %d），请重新登录", status)
		return card, true, ""
	}
	if status < 200 || status >= 300 {
		card.Error = fmt.Sprintf("CodeArts 额度接口返回 HTTP %d", status)
		return card, false, ""
	}

	var benefitBody []byte
	if bStatus, bRaw, bErr := readSigned(strings.TrimRight(openGWBase, "/")+codeartsBenefitBalancePath, nil); bErr == nil && bStatus >= 200 && bStatus < 300 {
		benefitBody = bRaw
	}
	return MapCodeArtsUsageToQuota(statsBody, benefitBody, now), false, ""
}
