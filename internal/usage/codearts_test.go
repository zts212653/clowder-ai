package usage

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

func TestExtractCodeArtsCredential(t *testing.T) {
	t.Parallel()
	cases := []struct {
		name string
		raw  string
		want string
		ok   bool
	}{
		{"direct", `{"access_key_id":"AK1","secret_access_key":"SK1"}`, "AK1", true},
		{"wrapped", `{"inferhub-provider":{"type":"oauth","access":"{\"access_key_id\":\"AK2\",\"secret_access_key\":\"SK2\"}","refresh":"R2","accountId":"{\"user_name\":\"alice\"}"}}`, "AK2", true},
		{"invalid", `{"foo":"bar"}`, "", false},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			cred, ok := ExtractCodeArtsCredential([]byte(tc.raw))
			if ok != tc.ok || cred.AccessKeyID != tc.want {
				t.Fatalf("got (%+v, %v), want AK=%q ok=%v", cred, ok, tc.want, tc.ok)
			}
		})
	}
}

func TestFetchCodeArtsQuotaSignedAndMapped(t *testing.T) {
	t.Parallel()
	var gotStatsAuth, gotBenefitAuth string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case codeartsSnapStatsPath:
			gotStatsAuth = r.Header.Get("Authorization")
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{
				"code": 0,
				"data": {
					"package": {"package_name_cn": "专业版"},
					"end_date": "2027-01-31 23:59:59",
					"metrics": [
						{"name":"usageBasicPackageCredit","package_credit_amount":20000,"package_credit_remain":15000},
						{"name":"usageTotalPackageCredit","package_credit_amount":50000,"package_credit_remain":30000,"package_credit_expiring_amount":5000}
					]
				}
			}`))
		case codeartsBenefitBalancePath:
			gotBenefitAuth = r.Header.Get("Authorization")
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"result":{"daily_token_limit":100000,"daily_tokens_used":25000}}`))
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	now := time.Date(2026, 12, 28, 1, 0, 0, 0, time.UTC)
	cred := CodeArtsCredential{
		AccessKeyID:     "AKTEST",
		SecretAccessKey: "SKTEST",
		SecurityToken:   "STTEST",
		ExpiresAt:       "2027-01-01T00:00:00Z",
	}
	card, lapsed, stale := FetchCodeArtsQuota(context.Background(), srv.Client(), cred, srv.URL, srv.URL, now)
	if lapsed || stale != "" || card.Error != "" {
		t.Fatalf("unexpected error/lapsed/stale: card=%+v lapsed=%v stale=%q", card, lapsed, stale)
	}
	if !strings.HasPrefix(gotStatsAuth, "SDK-HMAC-SHA256 Access=AKTEST,") || !strings.HasPrefix(gotBenefitAuth, "SDK-HMAC-SHA256 Access=AKTEST,") {
		t.Fatalf("missing SDK-HMAC-SHA256 signature: stats=%q benefit=%q", gotStatsAuth, gotBenefitAuth)
	}
	if card.Plan != "专业版" || card.Balance != "剩余 3.0万 积分" {
		t.Fatalf("unexpected plan/balance: %+v", card)
	}
	if len(card.Windows) != 3 || card.Windows[0].Name != "总积分" || card.Windows[2].Name != "每日免费额度" {
		t.Fatalf("unexpected windows: %+v", card.Windows)
	}
}

func TestFetchCodeArtsQuotaExpiryAndDisallowedHost(t *testing.T) {
	t.Parallel()
	now := time.Date(2026, 12, 28, 1, 0, 0, 0, time.UTC)

	// Expired without refresh token -> markLapsed=true.
	_, lapsed, _ := FetchCodeArtsQuota(context.Background(), nil, CodeArtsCredential{
		AccessKeyID: "AK", SecretAccessKey: "SK", ExpiresAt: "2026-01-01T00:00:00Z",
	}, "", "", now)
	if !lapsed {
		t.Fatal("expected markLapsed=true when expired without refresh token")
	}

	// Expired with refresh token -> staleReason set, markLapsed=false.
	_, lapsed2, stale := FetchCodeArtsQuota(context.Background(), nil, CodeArtsCredential{
		AccessKeyID: "AK", SecretAccessKey: "SK", RefreshToken: "REF", ExpiresAt: "2026-01-01T00:00:00Z",
	}, "", "", now)
	if lapsed2 || stale != "refreshable_expired" {
		t.Fatalf("expected refreshable_expired without lapse, got lapsed=%v stale=%q", lapsed2, stale)
	}

	// Non-allowlisted remote host must be refused before signing.
	card, _, _ := FetchCodeArtsQuota(context.Background(), nil, CodeArtsCredential{
		AccessKeyID: "AK", SecretAccessKey: "SK",
	}, "https://evil.example.com", "https://evil.example.com", now)
	if !strings.Contains(card.Error, "disallowed host") {
		t.Fatalf("expected disallowed host refusal, got %+v", card)
	}
}
