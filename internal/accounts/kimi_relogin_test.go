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

	t.Run("revoked kimi host healed on same-account relogin", func(t *testing.T) {
		ctx := context.Background()
		m, _, _, _ := newIsolatedTestManager(t)
		live := filepath.Join(m.kimiHomeFn(), "credentials", "kimi-code.json")
		writeTestFile(t, live, kimiTestCredential("v1", future, future))
		m.ListFresh(ctx) // records lastConfirmedActiveIDs["kimi"]

		// Kimi revokes the host file so ReadLive now returns empty.
		writeTestFile(t, live, []byte(`{"access_token":"dead","revoked_reason_code":"logout"}`))
		m.ListFresh(ctx)

		iso := t.TempDir()
		renewed := kimiTestCredential("v2", future, future)
		writeTestFile(t, filepath.Join(iso, "credentials", "kimi-code.json"), renewed)
		view, err := m.ImportFromIsolatedDir(ctx, AdapterKimi, iso, "")
		if err != nil || !view.Active {
			t.Fatalf("expected revoked active host to heal on relogin: err=%v view=%+v", err, view)
		}
		if got, err := os.ReadFile(live); err != nil || !jsonRawEqual(got, renewed) {
			t.Fatalf("revoked host credential was not replaced: err=%v raw=%s", err, string(got))
		}
	})

	t.Run("AddTokenAccount updates active host credential without rollback", func(t *testing.T) {
		ctx := context.Background()
		m, _, _, _ := newIsolatedTestManager(t)
		idTok := "h." + base64.RawURLEncoding.EncodeToString([]byte(`{"email":"gem@example.com"}`)) + ".s"
		stale := []byte(fmt.Sprintf(`{"access_token":"gem-old","refresh_token":"gem-ref","id_token":%q}`, idTok))
		fresh := []byte(fmt.Sprintf(`{"access_token":"gem-new","refresh_token":"gem-ref","id_token":%q}`, idTok))
		live := filepath.Join(m.geminiHomeFn(), "oauth_creds.json")
		writeTestFile(t, live, stale)
		m.ListFresh(ctx)

		view, err := m.AddTokenAccount(ctx, AdapterGemini, string(fresh), "")
		if err != nil || !view.Active {
			t.Fatalf("AddTokenAccount active refresh: err=%v view=%+v", err, view)
		}
		if got, err := os.ReadFile(live); err != nil || !jsonRawEqual(got, fresh) {
			t.Fatalf("active host oauth_creds.json not updated: err=%v raw=%s", err, string(got))
		}
	})

	t.Run("gemini expired access with refresh token heals lapsed state", func(t *testing.T) {
		ctx := context.Background()
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			http.Error(w, "unauthorized", http.StatusUnauthorized)
		}))
		defer srv.Close()
		m, _, _, _ := newIsolatedTestManager(t)
		m.geminiBaseURL = srv.URL
		writeTestFile(t, filepath.Join(m.geminiHomeFn(), "oauth_creds.json"), []byte(`{"access_token":"expired","refresh_token":"valid-ref"}`))
		id := m.ListFresh(ctx).Accounts[0].ID
		m.vaultMu.Lock()
		v := m.readVaultLocked()
		v.Accounts[0].Lapsed = "stale lapsed"
		_ = m.writeVaultLocked(v)
		m.vaultMu.Unlock()

		view, err := m.ProbeQuota(ctx, id)
		if err != nil || view.Lapsed != "" {
			t.Fatalf("expected renewable Gemini account to clear Lapsed, got err=%v lapsed=%q", err, view.Lapsed)
		}
	})

	t.Run("codex manual api-key mode preserved on oauth re-import", func(t *testing.T) {
		ctx := context.Background()
		m, home, _, _ := newIsolatedTestManager(t)
		live := filepath.Join(home, "auth.json")
		writeTestFile(t, live, makeCodexAuthJSON("a@example.org", "pro", "A", "v1", "r1"))
		m.ListFresh(ctx)
		manual := []byte(`{"auth_mode":"apikey","OPENAI_API_KEY":"sk-manual"}`)
		writeTestFile(t, live, manual)
		m.ListFresh(ctx)

		iso := t.TempDir()
		writeTestFile(t, filepath.Join(iso, "auth.json"), makeCodexAuthJSON("a@example.org", "pro", "A", "v2", "r2"))
		if _, err := m.ImportFromIsolatedDir(ctx, AdapterCodex, iso, ""); err != nil {
			t.Fatalf("ImportFromIsolatedDir: %v", err)
		}
		if got, err := os.ReadFile(live); err != nil || !jsonRawEqual(got, manual) {
			t.Fatalf("manual host API key was overwritten: err=%v raw=%s", err, string(got))
		}
	})

	t.Run("late quota probe discarded after concurrent relogin", func(t *testing.T) {
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		m, home, _, _ := newIsolatedTestManager(t)
		started, release := make(chan struct{}, 1), make(chan struct{})
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.URL.Path == "/token" {
				started <- struct{}{}
				<-release
				_, _ = w.Write([]byte(`{"access_token":"old-run-refresh","refresh_token":"old-run-ref"}`))
				return
			}
			if r.Header.Get("Authorization") == "Bearer v1" {
				w.WriteHeader(http.StatusUnauthorized)
				return
			}
			_, _ = w.Write([]byte(`{"plan_type":"pro"}`))
		}))
		defer srv.Close()
		m.codexBaseURL, m.codexTokenURL = srv.URL, srv.URL+"/token"

		live := filepath.Join(home, "auth.json")
		writeTestFile(t, live, makeCodexAuthJSON("a@example.org", "pro", "A", "v1", "r1"))
		id := m.ListFresh(ctx).Accounts[0].ID
		done := make(chan error, 1)
		go func() { _, err := m.ProbeQuota(ctx, id); done <- err }()
		<-started

		iso := t.TempDir()
		fresh := makeCodexAuthJSON("a@example.org", "pro", "A", "v2", "r2")
		writeTestFile(t, filepath.Join(iso, "auth.json"), fresh)
		_, err := m.ImportFromIsolatedDir(ctx, AdapterCodex, iso, "")
		close(release)
		if err != nil {
			t.Fatalf("ImportFromIsolatedDir: %v", err)
		}
		if err := <-done; err != nil {
			t.Fatalf("ProbeQuota: %v", err)
		}
		got, _ := os.ReadFile(live)
		if !jsonRawEqual(got, fresh) || !jsonRawEqual(m.readVault().Accounts[0].Auth, fresh) {
			t.Fatalf("late probe clobbered fresh login: host=%s vault=%s", string(got), string(m.readVault().Accounts[0].Auth))
		}
	})
}
