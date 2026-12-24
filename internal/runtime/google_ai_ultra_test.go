package runtime

import (
	"context"
	"fmt"
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestGoogleAIUltraQuota(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	const auth = `{"google-ai-ultra":{"type":"oauth","access":"first","refresh":"r","expires":1797648013276,"dpopKey":{},"dpopNonce":"n"}}`
	const response = `{"remainingPercentage":94.9,"resetTime":"2027-01-01T08:00:00Z","modelUsages":[{"modelId":"b","usedPercentage":20},{"modelId":"a","usedPercentage":20},{"modelId":"gemini-4-neon","usedPercentage":60}]}`

	c, ok := ParsePiGoogleAIUltraAuthJSON([]byte(auth))
	if !ok || c.Access != "first" || !c.HasRefresh || c.ExpiresAt == nil || c.ExpiresAt.UnixMilli() != 1797648013276 {
		t.Fatal("credential mismatch")
	}
	for _, tc := range []struct {
		status      int
		body, token string
		success     bool
	}{{200, response, "first", true}, {401, "", "first", false}, {403, "", "first", false}, {200, "{}", "first", false}, {0, "", "", false}} {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.Method != "GET" || r.URL.Path != "/v1alpha:getUsagePerUserQuota" || r.Header.Get("Authorization") != "Bearer first" || r.Header.Get("Accept") != "application/json" {
				t.Error("unexpected request")
			}
			w.WriteHeader(tc.status)
			fmt.Fprint(w, tc.body)
		}))
		q, status, err := FetchGoogleAIUltraQuota(ctx, srv.Client(), srv.URL, tc.token)
		srv.Close()
		if status != tc.status || (err == nil) != tc.success {
			t.Fatalf("status %d err %v", status, err)
		}
		if tc.success && (q.RemainingPercent != 94.9 || q.UsedPercent != 5.1 || q.ResetTime == nil || FormatGoogleAIUltraModelUsages(q.ModelUsages) != "gemini-4-neon 60% · a 20% · b 20%") {
			t.Fatalf("%+v", q)
		}
	}

}
