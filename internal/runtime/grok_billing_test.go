package runtime

import (
	"context"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"
)

func TestParseGrokAuthJSON(t *testing.T) {
	t.Parallel()
	nested := []byte(`{
		"https://auth.x.ai::b1a00492": {
			"key": "grok-secret-jwt",
			"email": "user@example.com",
			"expires_at": "2026-12-16T02:38:44.257703Z"
		}
	}`)
	cred, ok := ParseGrokAuthJSON(nested)
	if !ok {
		t.Fatalf("expected nested auth.json to parse")
	}
	if cred.Key != "grok-secret-jwt" || cred.Email != "user@example.com" || cred.ExpiresAt == nil {
		t.Fatalf("unexpected cred: %+v", cred)
	}
	if cred.NeedsRefresh(time.Date(2026, 12, 16, 2, 0, 0, 0, time.UTC)) {
		t.Fatalf("expected token 38m before expiry not to need refresh")
	}
	if !cred.NeedsRefresh(time.Date(2026, 12, 16, 2, 35, 0, 0, time.UTC)) {
		t.Fatalf("expected token 3m before expiry to need refresh")
	}

	flat := []byte(`{"access_token":"flat-tok","email":"flat@x.ai"}`)
	fc, ok := ParseGrokAuthJSON(flat)
	if !ok || fc.Key != "flat-tok" || fc.Email != "flat@x.ai" {
		t.Fatalf("unexpected flat cred: ok=%v %+v", ok, fc)
	}
}

func TestFetchGrokBilling(t *testing.T) {
	t.Parallel()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/billing" || r.URL.Query().Get("format") != "credits" {
			t.Errorf("unexpected request: %s", r.URL.String())
		}
		if r.Header.Get("Authorization") != "Bearer test-grok-key" {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		_, _ = w.Write([]byte(`{
			"config": {
				"currentPeriod": {
					"type": "USAGE_PERIOD_TYPE_WEEKLY",
					"start": "2026-12-14T22:53:52.758+00:00",
					"end": "2026-12-21T22:53:52.758+00:00"
				},
				"creditUsagePercent": 16.0,
				"onDemandCap": {"val": 200},
				"onDemandUsed": {"val": 50}
			}
		}`))
	}))
	defer srv.Close()

	st, code, err := FetchGrokBilling(context.Background(), srv.Client(), srv.URL, "test-grok-key")
	if err != nil || code != http.StatusOK {
		t.Fatalf("FetchGrokBilling failed: code=%d err=%v", code, err)
	}
	if len(st.Windows) != 2 {
		t.Fatalf("expected 2 windows (weekly + on-demand), got %+v", st.Windows)
	}
	if st.Windows[0].Name != "7 天" || st.Windows[0].UsedPercent != 16 || st.Windows[0].SpanSeconds != 7*86400 || st.Windows[0].ResetsAt == nil {
		t.Fatalf("unexpected weekly window: %+v", st.Windows[0])
	}
	if st.Windows[1].Name != "按需额度" || st.Windows[1].UsedPercent != 25 {
		t.Fatalf("unexpected on-demand window: %+v", st.Windows[1])
	}
}
