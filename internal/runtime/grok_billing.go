package runtime

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"math"
	"net/http"
	"sort"
	"strings"
	"time"
)

// DefaultGrokBaseURL is xAI Grok Build CLI's backend base URL.
const DefaultGrokBaseURL = "https://cli-chat-proxy.grok.com/v1"

// GrokCredential holds the active credential parsed from ~/.grok/auth.json.
type GrokCredential struct {
	Key       string
	Email     string
	ExpiresAt *time.Time
}

// GrokQuotaWindow represents one parsed billing/credit window from Grok billing API.
type GrokQuotaWindow struct {
	Name        string
	UsedPercent float64
	SpanSeconds int64
	ResetsAt    *time.Time
	Display     string
}

// GrokBillingStatus holds the parsed quota reading from GET /billing?format=credits.
type GrokBillingStatus struct {
	Plan    string
	Windows []GrokQuotaWindow
}

type grokBillingConfig struct {
	CurrentPeriod *struct {
		Type  string `json:"type"`
		Start string `json:"start"`
		End   string `json:"end"`
	} `json:"currentPeriod"`
	CreditUsagePercent float64 `json:"creditUsagePercent"`
	BillingPeriodStart string  `json:"billingPeriodStart"`
	BillingPeriodEnd   string  `json:"billingPeriodEnd"`
	OnDemandCap        *struct {
		Val float64 `json:"val"`
	} `json:"onDemandCap"`
	OnDemandUsed *struct {
		Val float64 `json:"val"`
	} `json:"onDemandUsed"`
	PlanName string `json:"planName"`
	Plan     string `json:"plan"`
	Tier     string `json:"tier"`
}

// NeedsRefresh reports whether the Grok token is expired or within 5 minutes of expiring.
func (c GrokCredential) NeedsRefresh(now time.Time) bool {
	if c.ExpiresAt == nil || c.ExpiresAt.IsZero() {
		return false
	}
	return now.Add(5 * time.Minute).After(*c.ExpiresAt)
}

// ParseGrokAuthJSON parses both flat and keyed-map Grok CLI auth.json formats.
func ParseGrokAuthJSON(raw []byte) (GrokCredential, bool) {
	raw = bytes.TrimSpace(raw)
	if len(raw) == 0 {
		return GrokCredential{}, false
	}
	type entry struct {
		Key         string `json:"key"`
		AccessToken string `json:"access_token"`
		Token       string `json:"token"`
		Email       string `json:"email"`
		ExpiresAt   string `json:"expires_at"`
	}
	toCred := func(e entry) (GrokCredential, bool) {
		key := strings.TrimSpace(e.Key)
		if key == "" {
			key = strings.TrimSpace(e.AccessToken)
		}
		if key == "" {
			key = strings.TrimSpace(e.Token)
		}
		if key == "" {
			return GrokCredential{}, false
		}
		out := GrokCredential{
			Key:   key,
			Email: strings.TrimSpace(e.Email),
		}
		if ts := strings.TrimSpace(e.ExpiresAt); ts != "" {
			if t, err := time.Parse(time.RFC3339Nano, ts); err == nil {
				utc := t.UTC()
				out.ExpiresAt = &utc
			}
		}
		return out, true
	}

	var flat entry
	if json.Unmarshal(raw, &flat) == nil {
		if c, ok := toCred(flat); ok {
			return c, true
		}
	}
	var nested map[string]entry
	if json.Unmarshal(raw, &nested) == nil && len(nested) > 0 {
		keys := make([]string, 0, len(nested))
		for k := range nested {
			keys = append(keys, k)
		}
		sort.Strings(keys)
		for _, k := range keys {
			if c, ok := toCred(nested[k]); ok {
				return c, true
			}
		}
	}
	return GrokCredential{}, false
}

// FetchGrokBilling queries Grok Build CLI's billing endpoint (GET /billing?format=credits).
func FetchGrokBilling(ctx context.Context, client *http.Client, baseURL, key string) (GrokBillingStatus, int, error) {
	key = strings.TrimSpace(key)
	if key == "" {
		return GrokBillingStatus{}, 0, fmt.Errorf("missing grok credential key")
	}
	base := strings.TrimRight(strings.TrimSpace(baseURL), "/")
	if base == "" {
		base = DefaultGrokBaseURL
	}
	if client == nil {
		client = &http.Client{Timeout: 12 * time.Second}
	}
	endpoint := base + "/billing?format=credits"
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, endpoint, nil)
	if err != nil {
		return GrokBillingStatus{}, 0, err
	}
	req.Header.Set("Authorization", "Bearer "+key)
	req.Header.Set("Accept", "application/json")

	resp, err := client.Do(req)
	if err != nil {
		return GrokBillingStatus{}, 0, err
	}
	defer resp.Body.Close()

	body, err := io.ReadAll(io.LimitReader(resp.Body, 512<<10))
	if err != nil {
		return GrokBillingStatus{}, resp.StatusCode, err
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return GrokBillingStatus{}, resp.StatusCode, fmt.Errorf("HTTP %d", resp.StatusCode)
	}

	status, err := ParseGrokBillingJSON(body)
	return status, resp.StatusCode, err
}

// ParseGrokBillingJSON parses the JSON body of GET /billing?format=credits.
func ParseGrokBillingJSON(body []byte) (GrokBillingStatus, error) {
	var payload struct {
		Config *grokBillingConfig `json:"config"`
	}
	if err := json.Unmarshal(bytes.TrimSpace(body), &payload); err != nil {
		return GrokBillingStatus{}, err
	}
	if payload.Config == nil {
		return GrokBillingStatus{}, fmt.Errorf("missing config in grok billing response")
	}
	cfg := payload.Config
	name, span, resetsAt := parseGrokBillingPeriod(cfg)

	ws := []GrokQuotaWindow{
		{
			Name:        name,
			UsedPercent: clampGrokPercent(cfg.CreditUsagePercent),
			SpanSeconds: span,
			ResetsAt:    resetsAt,
		},
	}

	if cfg.OnDemandCap != nil && cfg.OnDemandCap.Val > 0 {
		used := 0.0
		if cfg.OnDemandUsed != nil && cfg.OnDemandUsed.Val > 0 {
			used = cfg.OnDemandUsed.Val
		}
		ws = append(ws, GrokQuotaWindow{
			Name:        "按需额度",
			UsedPercent: clampGrokPercent((used / cfg.OnDemandCap.Val) * 100),
			SpanSeconds: span,
			ResetsAt:    resetsAt,
		})
	}

	plan := firstNonEmptyStr(cfg.PlanName, cfg.Plan, cfg.Tier)
	return GrokBillingStatus{
		Plan:    plan,
		Windows: ws,
	}, nil
}

func parseGrokBillingPeriod(cfg *grokBillingConfig) (name string, span int64, resetsAt *time.Time) {
	name = "周期额度"
	startStr := strings.TrimSpace(cfg.BillingPeriodStart)
	endStr := strings.TrimSpace(cfg.BillingPeriodEnd)

	if cfg.CurrentPeriod != nil {
		if s := strings.TrimSpace(cfg.CurrentPeriod.Start); s != "" {
			startStr = s
		}
		if e := strings.TrimSpace(cfg.CurrentPeriod.End); e != "" {
			endStr = e
		}
		pt := strings.TrimPrefix(strings.ToUpper(strings.TrimSpace(cfg.CurrentPeriod.Type)), "USAGE_PERIOD_TYPE_")
		switch pt {
		case "DAILY":
			name = "1 天"
			span = 24 * 3600
		case "WEEKLY":
			name = "7 天"
			span = 7 * 24 * 3600
		case "MONTHLY":
			name = "月度"
			span = 30 * 24 * 3600
		}
	}

	var startAt *time.Time
	if startStr != "" {
		if t, err := time.Parse(time.RFC3339Nano, startStr); err == nil {
			utc := t.UTC()
			startAt = &utc
		}
	}
	if endStr != "" {
		if t, err := time.Parse(time.RFC3339Nano, endStr); err == nil {
			utc := t.UTC()
			resetsAt = &utc
		}
	}
	if span == 0 && startAt != nil && resetsAt != nil && resetsAt.After(*startAt) {
		span = int64(resetsAt.Sub(*startAt).Seconds())
		name = formatGrokSpan(span)
	}
	return name, span, resetsAt
}

func clampGrokPercent(v float64) float64 {
	if math.IsNaN(v) || math.IsInf(v, 0) {
		return 0
	}
	return math.Min(100, math.Max(0, math.Round(v*10)/10))
}

func formatGrokSpan(secs int64) string {
	switch {
	case secs <= 0:
		return "周期额度"
	case secs == 5*3600:
		return "5 小时"
	case secs == 24*3600:
		return "1 天"
	case secs == 7*24*3600:
		return "7 天"
	case secs >= 28*24*3600 && secs <= 31*24*3600:
		return "月度"
	case secs%(24*3600) == 0:
		return fmt.Sprintf("%d 天", secs/(24*3600))
	case secs%3600 == 0:
		return fmt.Sprintf("%d 小时", secs/3600)
	default:
		return "周期额度"
	}
}
