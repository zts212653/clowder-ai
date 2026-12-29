package accounts

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"
)

func TestActiveAntigravityAuthRawChainedPriority(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	tmp := t.TempDir()
	m := NewManager(filepath.Join(tmp, "accounts.json"))
	m.agyTokenPathFn = func() string { return filepath.Join(tmp, ".gemini", "antigravity-cli", "antigravity-oauth-token") }
	m.allowKeychain = true

	store := map[string][]byte{}
	m.keyringReadFn = func(_ context.Context, service, account string) ([]byte, bool) {
		b, ok := store[service+":"+account]
		return b, ok
	}

	plainJSON := []byte(`{"id_token_email":"plain@example.com","token":{"access_token":"tok-plain"}}`)
	if err := writeFileAtomic(m.agyTokenPathFn(), plainJSON, 0o600); err != nil {
		t.Fatal(err)
	}
	if got := string(m.ActiveAntigravityAuthRaw(ctx)); !strings.Contains(got, "tok-plain") {
		t.Fatalf("expected plaintext fallback, got %q", got)
	}

	legacyJSON := []byte(`{"id_token_email":"legacy@example.com","token":{"access_token":"tok-legacy"}}`)
	store["gemini:antigravity"] = []byte("go-keyring-base64:" + base64.StdEncoding.EncodeToString(legacyJSON))
	if got := string(m.ActiveAntigravityAuthRaw(ctx)); !strings.Contains(got, "tok-legacy") {
		t.Fatalf("expected legacy keyring to win over plaintext, got %q", got)
	}

	unifiedJSON := []byte(`{"id_token_email":"unified@example.com","unified":true,"token":{"access_token":"tok-unified"}}`)
	store["gemini:antigravity-unified"] = []byte("go-keyring-base64:" + base64.StdEncoding.EncodeToString(unifiedJSON))
	if got := string(m.ActiveAntigravityAuthRaw(ctx)); !strings.Contains(got, "tok-unified") {
		t.Fatalf("expected unified keyring to win over legacy, got %q", got)
	}
}

func TestAntigravityProbeQuotaPopulatesPlanActiveAndInactive(t *testing.T) {
	ctx := context.Background()
	tmp := t.TempDir()

	// Create a fake `agy` binary on PATH so ResolveCLIBinary("agy") succeeds cross-platform.
	binDir := filepath.Join(tmp, "bin")
	if err := os.MkdirAll(binDir, 0o755); err != nil {
		t.Fatal(err)
	}
	fakeName := "agy"
	if runtime.GOOS == "windows" {
		fakeName = "agy.exe"
	}
	fakeAgy := filepath.Join(binDir, fakeName)
	if err := os.WriteFile(fakeAgy, []byte("#!/bin/sh\nexit 0\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", binDir+string(os.PathListSeparator)+os.Getenv("PATH"))

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/v1internal:loadCodeAssist" {
			http.NotFound(w, r)
			return
		}
		switch r.Header.Get("Authorization") {
		case "Bearer active-refreshed-tok":
			fmt.Fprint(w, `{"currentTier":{"id":"free-tier","name":"Antigravity"},"paidTier":{"id":"g1-ultra-tier","name":"Google AI Ultra"}}`)
		case "Bearer inactive-refreshed-tok":
			fmt.Fprint(w, `{"currentTier":{"id":"free-tier","name":"Antigravity"},"paidTier":{"id":"g1-pro-tier","name":"Google AI Pro"}}`)
		default:
			w.WriteHeader(http.StatusUnauthorized)
		}
	}))
	defer srv.Close()

	m := NewManager(filepath.Join(tmp, "accounts.json"))
	m.httpClient = srv.Client()
	m.agyCodeAssistBaseURL = srv.URL
	m.agyTokenPathFn = func() string { return filepath.Join(tmp, "missing-agy-token") }
	m.allowKeychain = true

	store := map[string][]byte{
		"gemini:antigravity-unified": []byte(`{"id_token_email":"active@example.com","token":{"access_token":"active-stale-tok"}}`),
	}
	m.keyringReadFn = func(_ context.Context, service, account string) ([]byte, bool) {
		b, ok := store[service+":"+account]
		return b, ok
	}

	resetISO := time.Now().Add(2 * time.Hour).UTC().Format(time.RFC3339)
	usageJSON := fmt.Sprintf(`{"status":"SUCCESS","command":{"name":"usage","data":{"groups":[{"name":"Gemini Models","buckets":[{"window":"weekly","remaining_fraction":0.4,"reset_time":%q},{"window":"5h","remaining_fraction":0.9,"reset_time":%q}]}]}}}`, resetISO, resetISO)

	m.runCmdFn = func(_ context.Context, _ string, env []string, _ string, args ...string) ([]byte, []byte, error) {
		if len(args) >= 2 && args[0] == "usage" && args[1] == "--json" {
			// Simulate `agy usage --json` refreshing the access token in either the isolated HOME or host keyring.
			var isoHome string
			var forceFile string
			var updates []string
			for _, kv := range env {
				if key, _, _ := strings.Cut(kv, "="); strings.EqualFold(key, "AGY_CLI_DISABLE_AUTO_UPDATE") {
					updates = append(updates, kv)
				}
				if strings.HasPrefix(kv, "HOME=") {
					isoHome = strings.TrimPrefix(kv, "HOME=")
				}
				if strings.HasPrefix(kv, agyForceFileTokenStorageEnv+"=") {
					forceFile = strings.TrimPrefix(kv, agyForceFileTokenStorageEnv+"=")
				}
			}
			if len(updates) != 1 || updates[0] != "AGY_CLI_DISABLE_AUTO_UPDATE=true" {
				t.Errorf("update env = %v", updates)
			}
			if strings.HasPrefix(filepath.Base(isoHome), "clowder-agy-probe-") {
				if strings.Contains(strings.Join(env, "\n"), "GEMINI_API_KEY=host") {
					t.Error("inherited host key")
				}
				if forceFile != "1" {
					t.Errorf("expected %s=1 for isolated inactive probe, got %q", agyForceFileTokenStorageEnv, forceFile)
				}
				tokPath := filepath.Join(isoHome, ".gemini", "antigravity-cli", "antigravity-oauth-token")
				_ = writeFileAtomic(tokPath, []byte(`{"id_token_email":"inactive@example.com","token":{"access_token":"inactive-refreshed-tok"}}`), 0o600)
			} else {
				if forceFile != "" {
					t.Errorf("expected %s stripped for active keyring probe, got %q", agyForceFileTokenStorageEnv, forceFile)
				}
				if strings.Contains(strings.Join(env, "\n"), "ANTIGRAVITY_GEMINI_DIR=") {
					t.Error("leaked parent ANTIGRAVITY_GEMINI_DIR into active probe")
				}
				store["gemini:antigravity-unified"] = []byte(`{"id_token_email":"active@example.com","token":{"access_token":"active-refreshed-tok"}}`)
			}
			return []byte(usageJSON), nil, nil
		}
		return nil, nil, nil
	}

	d := antigravityDriver{}
	now := time.Now().UTC()

	// 1. Active account gets Google AI Ultra using the refreshed keyring token even if parent env leaked file-storage flags.
	t.Setenv(agyForceFileTokenStorageEnv, "1")
	t.Setenv("ANTIGRAVITY_GEMINI_DIR", filepath.Join(tmp, "leaked-gemini"))
	activeAcc := Account{
		ID:      stableAccountID(AdapterAntigravity, "active@example.com"),
		Adapter: AdapterAntigravity,
		Email:   "active@example.com",
		Auth:    json.RawMessage(`{"id_token_email":"active@example.com","token":{"access_token":"active-stale-tok"}}`),
	}
	qActive, _ := d.ProbeQuota(ctx, m, activeAcc, true, now)
	if qActive.Error != "" || qActive.Plan != "Google AI Ultra" || len(qActive.Windows) != 2 {
		t.Fatalf("unexpected active quota: %+v", qActive)
	}
	if qActive.Windows[0].Group != "Gemini Models" || qActive.Windows[0].Name != "5 小时" || qActive.Windows[1].Name != "7 天" {
		t.Fatalf("expected grouped windows with 5h ordered before 7d, got: %+v", qActive.Windows)
	}

	t.Setenv("GEMINI_API_KEY", "host")
	// 2. Inactive account gets Google AI Pro using the refreshed isolated token file.
	inactiveAcc := Account{
		ID:      stableAccountID(AdapterAntigravity, "inactive@example.com"),
		Adapter: AdapterAntigravity,
		Email:   "inactive@example.com",
		Auth:    json.RawMessage(`{"id_token_email":"inactive@example.com","token":{"access_token":"inactive-stale-tok"}}`),
	}
	qInactive, _ := d.ProbeQuota(ctx, m, inactiveAcc, false, now)
	if qInactive.Error != "" || qInactive.Plan != "Google AI Pro" || len(qInactive.Windows) != 2 {
		t.Fatalf("unexpected inactive quota: %+v", qInactive)
	}

	// 3. When loadCodeAssist returns 401, existing cached Plan is preserved and quota still succeeds.
	store["gemini:antigravity-unified"] = []byte(`{"id_token_email":"active@example.com","token":{"access_token":"bad-tok"}}`)
	m.runCmdFn = func(_ context.Context, _ string, _ []string, _ string, _ ...string) ([]byte, []byte, error) {
		return []byte(usageJSON), nil, nil
	}
	activeAcc.Plan = "Google AI Ultra"
	qFallback, _ := d.ProbeQuota(ctx, m, activeAcc, true, now)
	if qFallback.Error != "" || qFallback.Plan != "Google AI Ultra" || len(qFallback.Windows) != 2 {
		t.Fatalf("expected existing plan preserved on loadCodeAssist error, got: %+v", qFallback)
	}

	// 4. Real agy CLI "Please sign in" stderr marks the account lapsed.
	qOut, lapsed, parsed := parseAntigravityUsageJSON(nil, []byte("Error: Please sign in to view account usage. Launch the CLI without arguments to sign in."), nil, "", now)
	if parsed || !lapsed || !strings.Contains(qOut.Error, "Please sign in") {
		t.Fatalf("expected Please sign in to mark lapsed, got parsed=%v lapsed=%v q=%+v", parsed, lapsed, qOut)
	}
}
