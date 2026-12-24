package runtime

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"math"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/BurntSushi/toml"
)

const defaultDevinAPIServerURL = "https://server.codeium.com"

// DevinCredentials holds parsed fields from Devin's credentials.toml.
type DevinCredentials struct {
	APIKey         string
	APIServerURL   string
	Email          string
	HasWindsurfKey bool
}

// DevinQuotaWindow represents one parsed quota or status window from Devin GetUserStatus.
type DevinQuotaWindow struct {
	Name        string
	UsedPercent float64
	SpanSeconds int64
	ResetsAt    *time.Time
	Display     string
}

// DevinUserStatus holds account, plan, and quota windows returned by Devin's SeatManagementService/GetUserStatus.
type DevinUserStatus struct {
	Account      string
	Plan         string
	Membership   string
	Until        *time.Time
	Windows      []DevinQuotaWindow
	LimitReached bool
}

type devinPlanStatus struct {
	PlanInfo                    *devinPlanInfo `json:"planInfo"`
	PlanStart                   string         `json:"planStart"`
	PlanEnd                     string         `json:"planEnd"`
	AvailablePromptCredits      *float64       `json:"availablePromptCredits"`
	UsedPromptCredits           *float64       `json:"usedPromptCredits"`
	DailyQuotaRemainingPercent  *float64       `json:"dailyQuotaRemainingPercent"`
	WeeklyQuotaRemainingPercent *float64       `json:"weeklyQuotaRemainingPercent"`
	DailyQuotaResetAtUnix       any            `json:"dailyQuotaResetAtUnix"`
	WeeklyQuotaResetAtUnix      any            `json:"weeklyQuotaResetAtUnix"`
	AcuConsumed                 *float64       `json:"acuConsumed"`
	AcuLimit                    *float64       `json:"acuLimit"`
	DollarsConsumed             *float64       `json:"dollarsConsumed"`
	DollarsLimit                *float64       `json:"dollarsLimit"`
}

type devinGetUserStatusResp struct {
	UserStatus *struct {
		Name       string           `json:"name"`
		Email      string           `json:"email"`
		TeamStatus string           `json:"teamStatus"`
		TeamsTier  string           `json:"teamsTier"`
		PlanStatus *devinPlanStatus `json:"planStatus"`
	} `json:"userStatus"`
	PlanInfo *devinPlanInfo `json:"planInfo"`
}

type devinPlanInfo struct {
	TeamsTier            string   `json:"teamsTier"`
	PlanName             string   `json:"planName"`
	MonthlyPromptCredits *float64 `json:"monthlyPromptCredits"`
	HideDailyQuota       bool     `json:"hideDailyQuota"`
	HideWeeklyQuota      bool     `json:"hideWeeklyQuota"`
	BillingStrategy      string   `json:"billingStrategy"`
}

// ParseDevinCredentialsTOML extracts API key, email, and server URL from Devin's credentials.toml.
func ParseDevinCredentialsTOML(raw []byte) DevinCredentials {
	var doc struct {
		WindsurfAPIKey string `toml:"windsurf_api_key"`
		APIKey         string `toml:"api_key"`
		Token          string `toml:"token"`
		APIServerURL   string `toml:"api_server_url"`
		Email          string `toml:"email"`
	}
	_, _ = toml.Decode(normalizeTOMLInput(string(raw)), &doc)
	out := DevinCredentials{
		APIServerURL: strings.TrimSpace(doc.APIServerURL),
		Email:        strings.TrimSpace(doc.Email),
	}
	switch {
	case strings.TrimSpace(doc.WindsurfAPIKey) != "":
		out.APIKey = strings.TrimSpace(doc.WindsurfAPIKey)
		out.HasWindsurfKey = true
	case strings.TrimSpace(doc.APIKey) != "":
		out.APIKey = strings.TrimSpace(doc.APIKey)
		out.HasWindsurfKey = true
	case strings.TrimSpace(doc.Token) != "":
		out.APIKey = strings.TrimSpace(doc.Token)
		if strings.HasPrefix(out.APIKey, "devin-session-token$") {
			out.HasWindsurfKey = true
		}
	}
	if out.APIServerURL == "" {
		out.APIServerURL = defaultDevinAPIServerURL
	}
	return out
}

// FetchDevinUserStatus queries Devin's SeatManagementService/GetUserStatus endpoint via Connect-RPC JSON.
// It returns the parsed status, HTTP status code (0 on transport error), and any error.
func FetchDevinUserStatus(ctx context.Context, client *http.Client, cred DevinCredentials, baseURLOverride string) (DevinUserStatus, int, error) {
	if strings.TrimSpace(cred.APIKey) == "" {
		return DevinUserStatus{}, 0, fmt.Errorf("missing devin api key")
	}
	base := strings.TrimSpace(baseURLOverride)
	if base == "" {
		base = strings.TrimSpace(cred.APIServerURL)
	}
	if base == "" {
		base = defaultDevinAPIServerURL
	}
	endpoint := strings.TrimRight(base, "/") + "/exa.seat_management_pb.SeatManagementService/GetUserStatus"

	payload, err := json.Marshal(map[string]any{
		"metadata": map[string]any{
			"apiKey":           cred.APIKey,
			"ideName":          "devin",
			"ideVersion":       "1.0.0",
			"extensionName":    "devin",
			"extensionVersion": "1.0.0",
		},
	})
	if err != nil {
		return DevinUserStatus{}, 0, err
	}

	reqCtx, cancel := context.WithTimeout(ctx, 12*time.Second)
	defer cancel()

	req, err := http.NewRequestWithContext(reqCtx, http.MethodPost, endpoint, bytes.NewReader(payload))
	if err != nil {
		return DevinUserStatus{}, 0, err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Accept", "application/json")
	req.Header.Set("Connect-Protocol-Version", "1")

	if client == nil {
		client = &http.Client{Timeout: 12 * time.Second}
	}
	resp, err := client.Do(req)
	if err != nil {
		return DevinUserStatus{}, 0, err
	}
	defer resp.Body.Close()

	body, _ := io.ReadAll(io.LimitReader(resp.Body, 512<<10))
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		msg := strings.TrimSpace(string(body))
		var rpcErr struct {
			Code    string `json:"code"`
			Message string `json:"message"`
		}
		if json.Unmarshal(body, &rpcErr) == nil && (rpcErr.Message != "" || rpcErr.Code != "") {
			msg = strings.TrimSpace(rpcErr.Code + ": " + rpcErr.Message)
		}
		if msg == "" {
			msg = http.StatusText(resp.StatusCode)
		}
		return DevinUserStatus{}, resp.StatusCode, fmt.Errorf("HTTP %d: %s", resp.StatusCode, msg)
	}

	st, err := ParseDevinUserStatusResponse(body)
	if err != nil {
		return DevinUserStatus{}, resp.StatusCode, err
	}
	return st, resp.StatusCode, nil
}

// ParseDevinUserStatusResponse parses a Connect-RPC GetUserStatusResponse JSON payload.
func ParseDevinUserStatusResponse(raw []byte) (DevinUserStatus, error) {
	var resp devinGetUserStatusResp
	if err := json.Unmarshal(raw, &resp); err != nil {
		return DevinUserStatus{}, err
	}
	if resp.UserStatus == nil {
		return DevinUserStatus{}, fmt.Errorf("empty userStatus in response")
	}

	us := resp.UserStatus
	var pi *devinPlanInfo
	if us.PlanStatus != nil && us.PlanStatus.PlanInfo != nil {
		pi = us.PlanStatus.PlanInfo
	} else if resp.PlanInfo != nil {
		pi = resp.PlanInfo
	}

	plan := formatDevinPlanName(us.TeamsTier, pi)
	acct := strings.TrimSpace(us.Email)
	if acct == "" {
		acct = strings.TrimSpace(us.Name)
	}
	membership := ""
	if strings.EqualFold(us.TeamStatus, "USER_TEAM_STATUS_APPROVED") {
		membership = "Approved"
	}

	out := DevinUserStatus{
		Account:    acct,
		Plan:       plan,
		Membership: membership,
		Windows:    []DevinQuotaWindow{},
	}

	if us.PlanStatus != nil {
		appendDevinQuotaWindows(&out, us.PlanStatus, pi)
	}

	if len(out.Windows) == 0 {
		disp := "订阅生效中"
		if out.Membership == "Approved" && out.Plan != "" {
			disp = "已激活 · " + out.Plan
		} else if out.Plan != "" {
			disp = out.Plan
		}
		out.Windows = append(out.Windows, DevinQuotaWindow{
			Name:    "账户状态",
			Display: disp,
		})
	}
	return out, nil
}

func appendDevinQuotaWindows(out *DevinUserStatus, ps *devinPlanStatus, pi *devinPlanInfo) {
	if ts := strings.TrimSpace(ps.PlanEnd); ts != "" {
		if t, err := time.Parse(time.RFC3339Nano, ts); err == nil {
			utc := t.UTC()
			out.Until = &utc
		}
	}

	isQuotaStrategy := pi != nil && strings.EqualFold(pi.BillingStrategy, "BILLING_STRATEGY_QUOTA")
	hideDaily := pi != nil && pi.HideDailyQuota
	hideWeekly := pi != nil && pi.HideWeeklyQuota
	dailyReset := parseDevinUnixTime(ps.DailyQuotaResetAtUnix)
	weeklyReset := parseDevinUnixTime(ps.WeeklyQuotaResetAtUnix)

	// Proto3 JSON omits scalar 0 values (which happens at 0% remaining / 100% used),
	// so a non-zero reset timestamp under quota billing also indicates an active window.
	if !hideDaily && (ps.DailyQuotaRemainingPercent != nil || (isQuotaStrategy && dailyReset != nil)) {
		rem := 0.0
		if ps.DailyQuotaRemainingPercent != nil {
			rem = *ps.DailyQuotaRemainingPercent
		}
		appendDevinUsedWindow(out, "1 天", 100.0-rem, 86400, dailyReset)
	}
	if !hideWeekly && (ps.WeeklyQuotaRemainingPercent != nil || (isQuotaStrategy && weeklyReset != nil)) {
		rem := 0.0
		if ps.WeeklyQuotaRemainingPercent != nil {
			rem = *ps.WeeklyQuotaRemainingPercent
		}
		appendDevinUsedWindow(out, "7 天", 100.0-rem, 7*86400, weeklyReset)
	}

	if ps.AcuLimit != nil && *ps.AcuLimit > 0 {
		consumed := 0.0
		if ps.AcuConsumed != nil && *ps.AcuConsumed > 0 {
			consumed = *ps.AcuConsumed
		}
		appendDevinUsedWindow(out, "ACU 额度", (consumed / *ps.AcuLimit)*100.0, 0, nil)
	} else if ps.DollarsLimit != nil && *ps.DollarsLimit > 0 {
		consumed := 0.0
		if ps.DollarsConsumed != nil && *ps.DollarsConsumed > 0 {
			consumed = *ps.DollarsConsumed
		}
		appendDevinUsedWindow(out, "消费额度", (consumed / *ps.DollarsLimit)*100.0, 0, nil)
	} else if len(out.Windows) == 0 && pi != nil && pi.MonthlyPromptCredits != nil && *pi.MonthlyPromptCredits > 0 && ps.AvailablePromptCredits != nil && *ps.AvailablePromptCredits >= 0 {
		monthly := *pi.MonthlyPromptCredits
		usedCreds := 0.0
		if ps.UsedPromptCredits != nil && *ps.UsedPromptCredits > 0 {
			usedCreds = *ps.UsedPromptCredits
		} else if monthly >= *ps.AvailablePromptCredits {
			usedCreds = monthly - *ps.AvailablePromptCredits
		}
		appendDevinUsedWindow(out, "月度积分", (usedCreds/monthly)*100.0, 30*86400, out.Until)
	}
}

func appendDevinUsedWindow(out *DevinUserStatus, name string, rawPct float64, span int64, resetsAt *time.Time) {
	used := clampDevinPercent(rawPct)
	if used >= 100 {
		out.LimitReached = true
	}
	out.Windows = append(out.Windows, DevinQuotaWindow{
		Name:        name,
		UsedPercent: used,
		SpanSeconds: span,
		ResetsAt:    resetsAt,
	})
}

func formatDevinPlanName(userTier string, pi *devinPlanInfo) string {
	tier := strings.TrimSpace(userTier)
	if tier == "" && pi != nil {
		tier = strings.TrimSpace(pi.TeamsTier)
	}
	switch strings.ToUpper(tier) {
	case "TEAMS_TIER_DEVIN_PRO":
		return "Devin Pro"
	case "TEAMS_TIER_DEVIN_TEAMS":
		return "Devin Teams"
	case "TEAMS_TIER_DEVIN_MAX":
		return "Devin Max"
	case "TEAMS_TIER_DEVIN_FREE":
		return "Devin Free"
	case "TEAMS_TIER_DEVIN_TRIAL":
		return "Devin Trial"
	case "TEAMS_TIER_DEVIN_ENTERPRISE":
		return "Devin Enterprise"
	}
	if pi != nil {
		if pn := strings.TrimSpace(pi.PlanName); pn != "" {
			if strings.Contains(strings.ToLower(pn), "devin") {
				return pn
			}
			return "Devin " + pn
		}
	}
	if tier != "" {
		clean := strings.TrimPrefix(strings.ToUpper(tier), "TEAMS_TIER_")
		clean = strings.ReplaceAll(clean, "_", " ")
		return clean
	}
	return ""
}

func clampDevinPercent(pct float64) float64 {
	if math.IsNaN(pct) || math.IsInf(pct, 0) {
		return 0
	}
	return math.Min(100, math.Max(0, math.Round(pct*10)/10))
}

func parseDevinUnixTime(v any) *time.Time {
	var sec int64
	switch x := v.(type) {
	case float64:
		sec = int64(x)
	case int64:
		sec = x
	case string:
		n, err := strconv.ParseInt(strings.TrimSpace(x), 10, 64)
		if err != nil {
			return nil
		}
		sec = n
	case json.Number:
		n, err := x.Int64()
		if err != nil {
			return nil
		}
		sec = n
	default:
		return nil
	}
	if sec <= 0 {
		return nil
	}
	t := time.Unix(sec, 0).UTC()
	return &t
}
