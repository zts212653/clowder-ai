package accounts

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"path/filepath"
	"testing"
	"time"
)

func TestKimiPreviousLoginsAreDisplayOnly(t *testing.T) {
	t.Parallel()
	m, _, _, _ := newIsolatedTestManager(t)
	m.drivers = map[string]AccountDriver{AdapterKimi: kimiDriver{}}
	dir := m.kimiHomeFn()
	path := filepath.Join(dir, "credentials", "kimi-code.json")
	writeTestFile(t, filepath.Join(dir, "region"), []byte("mainland-cn"))
	token := func(user, issuer, client, version string) string {
		claims, _ := json.Marshal(map[string]string{"user_id": user, "iss": issuer, "client_id": client, "jti": version})
		return "h." + base64.RawURLEncoding.EncodeToString(claims) + ".s"
	}
	raw := func(access, refresh string) []byte {
		b, _ := json.Marshal(map[string]string{"access_token": access, "refresh_token": refresh})
		return b
	}
	refresh := token("one", "issuer", "client", "refresh")
	writeTestFile(t, path, raw(token("one", "issuer", "client", "current"), refresh))

	legacy := func(access, refresh, suffix string) Account {
		body := string(raw(access, refresh))
		auth, _ := json.Marshal(kimiStoredAuth{File: "credentials.json", Raw: body, APIKey: access})
		user := "kimi-" + shortHash([]byte(body+suffix))
		return Account{ID: stableAccountID(AdapterKimi, user), Adapter: AdapterKimi, User: user,
			Source: "live", AuthKind: AuthKindOAuth, Auth: auth, InPool: true,
			SeenAt: time.Now().Add(-time.Hour), Lapsed: "expired"}
	}
	accounts := []Account{
		legacy(token("one", "issuer", "client", "v1"), refresh, ""),
		legacy(token("one", "issuer", "client", "v2"), refresh, "\n"),
		legacy(token("one", "issuer", "client", "v3"), refresh, "\r\n"),
		legacy(token("two", "issuer", "client", "v4"), token("two", "issuer", "client", "r"), ""),
		legacy(token("one", "other", "client", "v5"), refresh, ""),
		legacy(token("one", "issuer", "other", "v6"), refresh, ""),
		legacy(token("one", "issuer", "", "v7"), refresh, ""),
		legacy(token("one", "issuer", "client", "v8"), token("two", "issuer", "client", "r"), ""),
	}
	for name, change := range map[string]func(*Account){
		"named":      func(a *Account) { a.Alias = "work" },
		"valid":      func(a *Account) { a.Lapsed = "" },
		"not live":   func(a *Account) { a.Source = "oauth" },
		"manual key": func(a *Account) { a.AuthKind = AuthKindAPIKey },
		"custom key": func(a *Account) { a.User = "kimi-custom" },
		"disabled":   func(a *Account) { a.InPool = false },
		"malformed":  func(a *Account) { a.Auth = json.RawMessage("{}") },
	} {
		a := legacy(token("one", "issuer", "client", name), refresh, "")
		change(&a)
		accounts = append(accounts, a)
	}
	m.vaultMu.Lock()
	v := m.readVaultLocked()
	v.Accounts = accounts
	err := m.writeVaultLocked(v)
	before := m.readVaultLocked()
	m.vaultMu.Unlock()
	if err != nil {
		t.Fatal(err)
	}
	for _, snap := range []ListSnapshot{m.ListFresh(context.Background()), m.Snapshot()} {
		if len(snap.Accounts) != len(accounts)+1 || !snap.Accounts[0].Active || snap.Accounts[0].PreviousLogin {
			t.Fatal("expected a separate active account and all original records")
		}
		for i, a := range accounts {
			view := snap.Accounts[i+1]
			if view.ID != a.ID || view.PreviousLogin != (i < 3) || view.Lapsed != a.Lapsed {
				t.Fatalf("wrong history flag or changed identity at index %d", i)
			}
		}
		b, _ := json.Marshal(snap)
		if bytes.Contains(b, []byte(refresh)) || bytes.Contains(b, []byte("access_token")) {
			t.Fatal("credentials in public view")
		}
	}
	m.vaultMu.Lock()
	after := m.readVaultLocked()
	m.vaultMu.Unlock()
	for i, old := range before.Accounts {
		if !bytes.Equal(after.Accounts[i].Auth, old.Auth) || after.Accounts[i].ID != old.ID {
			t.Fatal("listing changed a legacy credential")
		}
	}
}
