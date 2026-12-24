package usage

import (
	"testing"

	"github.com/meow-club/clowder-ai-air/internal/i18n"
)

func TestLocalizeQuotasResponse(t *testing.T) {
	t.Parallel()
	orig := QuotasResponse{
		Cards: []QuotaCard{
			{
				Provider: "claude",
				Account:  "Pi · 第三方 Agent 共享池",
				Windows: []QuotaWindow{
					{Name: "5 小时", UsedPercent: 30},
					{Name: "超额用量", Display: "使用中"},
					{Name: "超额额度 (1.00/5.00 USD)", UsedPercent: 20},
					{Name: "限额", Display: "按量计费（无固定窗口）"},
				},
			},
		},
	}

	en := LocalizeQuotasResponse(orig, i18n.LocaleEn)
	if en.Cards[0].Account != "Pi · 3rd-party shared pool" {
		t.Fatalf("en account = %q", en.Cards[0].Account)
	}
	if en.Cards[0].Windows[0].Name != "5-hour" {
		t.Fatalf("en window[0] = %q", en.Cards[0].Windows[0].Name)
	}
	if en.Cards[0].Windows[1].Name != "Extra usage" || en.Cards[0].Windows[1].Display != "Active" {
		t.Fatalf("en window[1] = %+v", en.Cards[0].Windows[1])
	}
	if en.Cards[0].Windows[2].Name != "Extra quota (1.00/5.00 USD)" {
		t.Fatalf("en window[2] = %q", en.Cards[0].Windows[2].Name)
	}
	if en.Cards[0].Windows[3].Name != "Limit" || en.Cards[0].Windows[3].Display != "Pay-as-you-go (no fixed window)" {
		t.Fatalf("en window[3] = %+v", en.Cards[0].Windows[3])
	}

	// Ensure original cached struct was NOT mutated.
	if orig.Cards[0].Windows[0].Name != "5 小时" {
		t.Fatalf("original cached slice was mutated: %q", orig.Cards[0].Windows[0].Name)
	}

	zh := LocalizeQuotasResponse(orig, i18n.LocaleZhCN)
	if zh.Cards[0].Windows[0].Name != "5 小时" {
		t.Fatalf("zh window[0] = %q", zh.Cards[0].Windows[0].Name)
	}
}
