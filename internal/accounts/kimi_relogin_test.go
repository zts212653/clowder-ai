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
	"testing"
	"time"
)

func kimiTestCredential(id string, accessExp, refreshExp time.Time) []byte {
	tok := func(kind string, exp time.Time) string {
		claims := fmt.Sprintf(`{"user_id":"u1","type":%q,"jti":%q,"exp":%d}`, kind, id, exp.Unix())
		return "h." + base64.RawURLEncoding.EncodeToString([]byte(claims)) + ".s"
	}
	raw, _ := json.Marshal(map[string]any{
		"access_token": tok("access", accessExp), "refresh_token": tok("refresh", refreshExp),
		"expires_at": accessExp.Unix(), "expires_in": 900,
	})
	return raw
}

func TestKimiExpiredAccessTokenLapsesOnlyWhenNotRenewable(t *testing.T) {
	t.Parallel()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		http.Error(w, "unauthorized", http.StatusUnauthorized)
	}))
	defer srv.Close()
	past, future := time.Now().Add(-time.Hour), time.Now().Add(24*time.Hour)

	for _, tc := range []struct {
		name            string
		access, refresh time.Time
		wantLapsed      bool
	}{
		{"idle access expiry stays signed in", past, future, false},
		{"refresh token expired too", past, past, true},
		{"unexpired access token rejected upstream", future, future, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			ctx := context.Background()
			m, _, _, _ := newIsolatedTestManager(t)
			m.kimiBaseURL = srv.URL
			writeTestFile(t, filepath.Join(m.kimiHomeFn(), "credentials", "kimi-code.json"), kimiTestCredential("a", tc.access, tc.refresh))
			id := m.ListFresh(ctx).Accounts[0].ID

			// Accounts mislabelled by earlier versions must heal on the next probe.
			m.vaultMu.Lock()
			v := m.readVaultLocked()
			v.Accounts[0].Lapsed = "登录态已过期，请重新登录"
			err := m.writeVaultLocked(v)
			m.vaultMu.Unlock()
			if err != nil {
				t.Fatal(err)
			}

			view, err := m.ProbeQuota(ctx, id)
			if err != nil || view.Quota == nil || view.Quota.Error == "" {
				t.Fatalf("expected a quota error, got err=%v view=%+v", err, view)
			}
			if got := view.Lapsed != ""; got != tc.wantLapsed {
				t.Fatalf("lapsed = %q, want lapsed=%v", view.Lapsed, tc.wantLapsed)
			}
			if got := m.CheckAgentAccountReadiness(AdapterKimi, "").ExplicitlyInvalid; got != tc.wantLapsed {
				t.Fatalf("ExplicitlyInvalid = %v, want %v", got, tc.wantLapsed)
			}
		})
	}
}

func TestReloginOfActiveAccountUpdatesHostCredential(t *testing.T) {
	t.Parallel()
	past, future := time.Now().Add(-time.Hour), time.Now().Add(24*time.Hour)
	for _, tc := range []struct {
		adapter, rel   string
		stale, renewed []byte
		home           func(*Manager) string
	}{
		{
			AdapterKimi, "credentials/kimi-code.json",
			kimiTestCredential("old", past, past), kimiTestCredential("new", future, future),
			func(m *Manager) string { return m.kimiHomeFn() },
		},
		{
			AdapterCodex, "auth.json",
			makeCodexAuthJSON("a@example.com", "pro", "acct-a", "tok-old", "ref-old"),
			makeCodexAuthJSON("a@example.com", "pro", "acct-a", "tok-new", "ref-new"),
			func(m *Manager) string { return m.codexHomeFn() },
		},
	} {
		t.Run(tc.adapter, func(t *testing.T) {
			ctx := context.Background()
			m, _, _, _ := newIsolatedTestManager(t)
			live := filepath.Join(tc.home(m), filepath.FromSlash(tc.rel))
			writeTestFile(t, live, tc.stale)
			m.ListFresh(ctx)

			iso := t.TempDir()
			writeTestFile(t, filepath.Join(iso, filepath.FromSlash(tc.rel)), tc.renewed)
			view, err := m.ImportFromIsolatedDir(ctx, tc.adapter, iso, "")
			if err != nil || !view.Active {
				t.Fatalf("re-login import: err=%v view=%+v", err, view)
			}
			got, err := os.ReadFile(live)
			if err != nil || !jsonRawEqual(got, tc.renewed) {
				t.Fatalf("host credential was not renewed, next sync would roll the vault back: err=%v", err)
			}
		})
	}
}
