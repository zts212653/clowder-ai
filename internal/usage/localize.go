package usage

import (
	"strings"

	"github.com/meow-club/clowder-ai-air/internal/i18n"
)

var quotaLabelEn = map[string]string{
	"5 小时":               "5-hour",
	"1 天":                "1-day",
	"周上限":                "Weekly limit",
	"本月":                 "Monthly",
	"7 天":                "7-day",
	"月度":                 "Monthly",
	"月度额度":               "Monthly limit",
	"MCP · 月度":           "MCP · Monthly",
	"额度":                 "Quota",
	"窗口":                 "Window",
	"周期额度":               "Cycle quota",
	"按需额度":               "On-demand quota",
	"ACU 额度":             "ACU quota",
	"消费额度":               "Spend limit",
	"月度积分":               "Monthly credits",
	"超额用量":               "Extra usage",
	"使用中":                "Active",
	"限额":                 "Limit",
	"按量计费（无固定窗口）":        "Pay-as-you-go (no fixed window)",
	"可用余额":               "Available balance",
	"充值余额":               "Topped-up balance",
	"赠送余额":               "Bonus balance",
	"账户余额":               "Account balance",
	"账户状态":               "Account status",
	"账号状态":               "Account status",
	"状态":                 "Status",
	"已登录":                "Signed in",
	"已登录（未绑定 GCP 项目）":    "Signed in (no GCP project)",
	"订阅生效中":              "Subscription active",
	"凭证有效":               "Credentials valid",
	"凭证已保存":              "Credentials saved",
	"已配提供商":              "Configured providers",
	"Google OAuth 凭据已保存": "Google OAuth saved",
	"DSH 凭证已保存":          "DSH credentials saved",
	"月度共享额度":             "Monthly shared quota",
	"已用占比":               "Usage share",
	"Pi · 第三方 Agent 共享池": "Pi · 3rd-party shared pool",
}

// LocalizeQuotaError only translates built-in messages. Provider errors may
// end with a duration, which is a label pattern but not an error template.
func LocalizeQuotaError(text string, loc i18n.Locale) string {
	if loc == i18n.LocaleEn {
		switch text {
		case "暂时读不到额度，Kimi 下次运行后自动恢复，无需重新登录":
			return "Quota temporarily unavailable. Kimi will renew access on its next run. No need to sign in again."
		case "登录态已过期，请重新登录":
			return "Session expired. Sign in again."
		}
	}
	return text
}

// LocalizeQuotaText translates known built-in Chinese quota labels to English when loc is en.
func LocalizeQuotaText(text string, loc i18n.Locale) string {
	if loc != i18n.LocaleEn || text == "" {
		return text
	}
	if en, ok := quotaLabelEn[text]; ok {
		return en
	}
	if rest, ok := strings.CutPrefix(text, "超额额度 ("); ok {
		return "Extra quota (" + rest
	}
	if rest, ok := strings.CutPrefix(text, "7 天 · "); ok {
		return "7-day · " + rest
	}
	if rest, ok := strings.CutPrefix(text, "已激活 · "); ok {
		return "Active · " + rest
	}
	if num, ok := strings.CutSuffix(text, " 小时"); ok {
		return strings.TrimSpace(num) + "-hour"
	}
	if num, ok := strings.CutSuffix(text, " 天"); ok {
		return strings.TrimSpace(num) + "-day"
	}
	if num, ok := strings.CutSuffix(text, " 分钟"); ok {
		return strings.TrimSpace(num) + "-min"
	}
	return text
}

// LocalizeQuotaWindow returns a localized copy of a single QuotaWindow.
func LocalizeQuotaWindow(w QuotaWindow, loc i18n.Locale) QuotaWindow {
	if loc != i18n.LocaleEn {
		return w
	}
	w.Name = LocalizeQuotaText(w.Name, loc)
	w.Display = LocalizeQuotaText(w.Display, loc)
	return w
}

// LocalizeQuotaCard returns a localized copy of a QuotaCard without mutating cached slices.
func LocalizeQuotaCard(c QuotaCard, loc i18n.Locale) QuotaCard {
	if loc != i18n.LocaleEn {
		return c
	}
	c.Account = LocalizeQuotaText(c.Account, loc)
	if len(c.Windows) > 0 {
		wins := make([]QuotaWindow, len(c.Windows))
		for i, w := range c.Windows {
			wins[i] = LocalizeQuotaWindow(w, loc)
		}
		c.Windows = wins
	}
	return c
}

// LocalizeQuotasResponse returns a localized copy of QuotasResponse for API/CLI output.
func LocalizeQuotasResponse(res QuotasResponse, loc i18n.Locale) QuotasResponse {
	if loc != i18n.LocaleEn || len(res.Cards) == 0 {
		return res
	}
	cards := make([]QuotaCard, len(res.Cards))
	for i, c := range res.Cards {
		cards[i] = LocalizeQuotaCard(c, loc)
	}
	res.Cards = cards
	return res
}
