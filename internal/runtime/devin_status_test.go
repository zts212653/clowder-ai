package runtime

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestParseDevinCredentialsTOML(t *testing.T) {
	t.Parallel()
	realTOML := []byte(`
windsurf_api_key = "devin-session-token$abc.def.ghi"
api_server_url = "https://server.codeium.com"
devin_webapp_host = "app.devin.ai"
devin_api_url = "https://api.devin.ai"
`)
	cred := ParseDevinCredentialsTOML(realTOML)
	if !cred.HasWindsurfKey || cred.APIKey != "devin-session-token$abc.def.ghi" || cred.APIServerURL != "https://server.codeium.com" {
		t.Fatalf("unexpected parsed real credentials: %+v", cred)
	}

	legacyMock := ParseDevinCredentialsTOML([]byte(`token = "ok"`))
	if legacyMock.HasWindsurfKey || legacyMock.APIKey != "ok" || legacyMock.APIServerURL != defaultDevinAPIServerURL {
		t.Fatalf("unexpected parsed legacy credentials: %+v", legacyMock)
	}

	// Inline comments, single quotes, email extraction, UTF-8 BOM, and CRLF.
	edgeTOML := []byte("\xef\xbb\xbf# comment\r\n" +
		"email = 'alice@example.com' # user email\r\n" +
		"api_key = \"sk-devin-123\" # inline comment\r\n" +
		"api_server_url = 'https://custom.devin.local'\r\n")
	edge := ParseDevinCredentialsTOML(edgeTOML)
	if !edge.HasWindsurfKey || edge.APIKey != "sk-devin-123" || edge.Email != "alice@example.com" || edge.APIServerURL != "https://custom.devin.local" {
		t.Fatalf("unexpected parsed edge credentials: %+v", edge)
	}

	// Invalid TOML degrades safely to default server URL without panic.
	broken := ParseDevinCredentialsTOML([]byte("api_key = \"unterminated\n"))
	if broken.APIKey != "" || broken.APIServerURL != defaultDevinAPIServerURL {
		t.Fatalf("unexpected broken credentials result: %+v", broken)
	}
}

func TestParseDevinUserStatusResponse(t *testing.T) {
	t.Parallel()
	// 1. Standard Devin Pro quota response (daily + weekly + planEnd).
	raw := []byte(`{
		"userStatus": {
			"name": "Alice",
			"email": "alice@example.com",
			"teamStatus": "USER_TEAM_STATUS_APPROVED",
			"teamsTier": "TEAMS_TIER_DEVIN_PRO",
			"planStatus": {
				"planInfo": {
					"teamsTier": "TEAMS_TIER_DEVIN_PRO",
					"planName": "Pro",
					"monthlyPromptCredits": -1,
					"billingStrategy": "BILLING_STRATEGY_QUOTA"
				},
				"planEnd": "2027-01-05T08:36:03Z",
				"availablePromptCredits": -1,
				"dailyQuotaRemainingPercent": 100,
				"weeklyQuotaRemainingPercent": 54,
				"dailyQuotaResetAtUnix": "1797321600",
				"weeklyQuotaResetAtUnix": "1797753600"
			}
		}
	}`)
	st, err := ParseDevinUserStatusResponse(raw)
	if err != nil {
		t.Fatalf("ParseDevinUserStatusResponse: %v", err)
	}
	if st.Account != "alice@example.com" || st.Plan != "Devin Pro" || st.Until == nil || st.Until.Format("2006-01-02") != "2027-01-05" {
		t.Fatalf("unexpected account/plan/until: %+v", st)
	}
	if len(st.Windows) != 2 {
		t.Fatalf("expected 2 quota windows, got %+v", st.Windows)
	}
	if st.Windows[0].Name != "1 天" || st.Windows[0].UsedPercent != 0 || st.Windows[0].SpanSeconds != 86400 || st.Windows[0].ResetsAt == nil {
		t.Fatalf("unexpected daily window: %+v", st.Windows[0])
	}
	if st.Windows[1].Name != "7 天" || st.Windows[1].UsedPercent != 46 || st.Windows[1].SpanSeconds != 7*86400 || st.Windows[1].ResetsAt == nil {
		t.Fatalf("unexpected weekly window: %+v", st.Windows[1])
	}
	if st.LimitReached {
		t.Fatalf("did not expect LimitReached when daily=100%% remaining and weekly=54%% remaining")
	}

	// 2. Proto3 omits 0 values (0% remaining -> 100% used) while keeping reset unix timestamp.
	exhaustedRaw := []byte(`{
		"userStatus": {
			"email": "bob@example.com",
			"teamsTier": "TEAMS_TIER_DEVIN_PRO",
			"planStatus": {
				"planInfo": {
					"billingStrategy": "BILLING_STRATEGY_QUOTA",
					"hideWeeklyQuota": true
				},
				"dailyQuotaResetAtUnix": "1797321600",
				"weeklyQuotaResetAtUnix": "1797753600"
			}
		}
	}`)
	ex, err := ParseDevinUserStatusResponse(exhaustedRaw)
	if err != nil {
		t.Fatalf("ParseDevinUserStatusResponse exhausted: %v", err)
	}
	if len(ex.Windows) != 1 || ex.Windows[0].Name != "1 天" || ex.Windows[0].UsedPercent != 100 || !ex.LimitReached {
		t.Fatalf("expected 100%% used daily window with LimitReached=true and hidden weekly window, got %+v", ex)
	}

	// 3. ACU-based enterprise/teams plan.
	acuRaw := []byte(`{
		"userStatus": {
			"email": "corp@example.com",
			"teamsTier": "TEAMS_TIER_DEVIN_TEAMS",
			"planStatus": {
				"acuConsumed": 25.5,
				"acuLimit": 100
			}
		}
	}`)
	acu, err := ParseDevinUserStatusResponse(acuRaw)
	if err != nil {
		t.Fatalf("ParseDevinUserStatusResponse ACU: %v", err)
	}
	if acu.Plan != "Devin Teams" || len(acu.Windows) != 1 || acu.Windows[0].Name != "ACU 额度" || acu.Windows[0].UsedPercent != 25.5 {
		t.Fatalf("unexpected ACU status: %+v", acu)
	}
}

func TestFetchDevinUserStatus(t *testing.T) {
	t.Parallel()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/exa.seat_management_pb.SeatManagementService/GetUserStatus" {
			http.NotFound(w, r)
			return
		}
		if r.Header.Get("Connect-Protocol-Version") != "1" {
			http.Error(w, "missing connect header", http.StatusBadRequest)
			return
		}
		var req struct {
			Metadata struct {
				APIKey string `json:"apiKey"`
			} `json:"metadata"`
		}
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		if req.Metadata.APIKey == "bad-key" {
			w.WriteHeader(http.StatusUnauthorized)
			_, _ = w.Write([]byte(`{"code":"unauthenticated","message":"Invalid token"}`))
			return
		}
		_, _ = w.Write([]byte(`{
			"userStatus": {
				"email": "devin@example.com",
				"teamsTier": "TEAMS_TIER_DEVIN_PRO",
				"planStatus": {
					"planInfo": {"billingStrategy": "BILLING_STRATEGY_QUOTA"},
					"dailyQuotaRemainingPercent": 80,
					"weeklyQuotaRemainingPercent": 40,
					"dailyQuotaResetAtUnix": 1797321600,
					"weeklyQuotaResetAtUnix": 1797753600
				}
			}
		}`))
	}))
	defer srv.Close()

	st, code, err := FetchDevinUserStatus(context.Background(), srv.Client(), DevinCredentials{APIKey: "good-key"}, srv.URL)
	if err != nil || code != http.StatusOK || len(st.Windows) != 2 || st.Windows[0].UsedPercent != 20 || st.Windows[1].UsedPercent != 60 {
		t.Fatalf("unexpected FetchDevinUserStatus ok result: code=%d err=%v st=%+v", code, err, st)
	}

	_, code, err = FetchDevinUserStatus(context.Background(), srv.Client(), DevinCredentials{APIKey: "bad-key"}, srv.URL)
	if err == nil || code != http.StatusUnauthorized {
		t.Fatalf("expected 401 error for bad key, got code=%d err=%v", code, err)
	}
}
