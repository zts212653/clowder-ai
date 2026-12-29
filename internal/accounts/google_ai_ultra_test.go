package accounts

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func TestGoogleAIUltraQuota(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	const auth = `{"google-ai-ultra":{"type":"oauth","access":"first","refresh":"r","expires":1797648013276,"dpopKey":{},"dpopNonce":"n"}}`
	const response = `{"remainingPercentage":94.9,"resetTime":"2027-01-01T08:00:00Z","modelUsages":[{"modelId":"b","usedPercentage":20},{"modelId":"a","usedPercentage":20},{"modelId":"gemini-4-neon","usedPercentage":60}]}`

	dir := t.TempDir()
	now := time.UnixMilli(1797648013000)
	m := &Manager{piAgentDirFn: func() string { return dir }}
	d := piDriver{}
	save := func(raw string) {
		t.Helper()
		if err := os.WriteFile(filepath.Join(dir, "auth.json"), []byte(raw), 0600); err != nil {
			t.Fatal(err)
		}
	}
	save(auth)
	accounts, id := d.ReadLive(ctx, m)
	if len(accounts) != 1 || accounts[0].AuthKind != AuthKindOAuth || id == "" {
		t.Fatal("missing OAuth account")
	}
	save(`{"google-ai-ultra":{"type":"oauth","access":"second","refresh":"r","expires":1797648013276}}`)
	if _, next := d.ReadLive(ctx, m); next != id {
		t.Fatal("token rotation changed ID")
	}
	for _, status := range []int{200, 401, 403, 0} {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if status == 0 {
				t.Error("expired credential sent")
				return
			}
			w.WriteHeader(status)
			fmt.Fprint(w, response)
		}))
		m.httpClient = srv.Client()
		m.googleAIUltraBaseURL = srv.URL
		if status == 0 {
			now = now.Add(time.Minute)
		}
		card, lapsed := d.ProbeQuota(ctx, m, accounts[0], true, now)
		if lapsed {
			t.Fatal("blocked Pi")
		}
		srv.Close()
		if status == 200 {
			if card.Error != "" || len(card.Windows) != 2 || card.Windows[0].UsedPercent != 5.1 || card.Windows[1].Display == "" {
				t.Fatalf("%+v", card)
			}
		} else if card.Error == "" {
			t.Fatalf("missing error for %d", status)
		} else if wantRenew := status == 0 || status == 401; card.Renewable != wantRenew {
			t.Fatalf("status=%d Renewable=%v, want %v", status, card.Renewable, wantRenew)
		}
	}
}

func TestGoogleAIUltraLegacyCleanupAndManualMultiAccount(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	tmp := t.TempDir()
	piDir := filepath.Join(tmp, "pi")
	if err := os.MkdirAll(piDir, 0o700); err != nil {
		t.Fatal(err)
	}
	liveAuth := `{"google-ai-ultra":{"type":"oauth","access":"tok-live","refresh":"ref-live","expires":4102444800000,"dpopKey":{"kty":"EC","crv":"P-256","x":"x1","y":"y1","d":"d1"}}}`
	if err := os.WriteFile(filepath.Join(piDir, "auth.json"), []byte(liveAuth), 0o600); err != nil {
		t.Fatal(err)
	}

	m := NewManager(filepath.Join(tmp, "accounts.json"))
	m.codexHomeFn = func() string { return filepath.Join(tmp, "codex") }
	m.claudeDirFn = func() string { return filepath.Join(tmp, "claude") }
	m.agyTokenPathFn = func() string { return filepath.Join(tmp, "agy", "token") }
	m.grokHomeFn = func() string { return filepath.Join(tmp, "grok") }
	m.devinCredPathFn = func() string { return filepath.Join(tmp, "devin", "cred") }
	m.kimiHomeFn = func() string { return filepath.Join(tmp, "kimi") }
	m.geminiHomeFn = func() string { return filepath.Join(tmp, "gemini") }
	m.dshHomeFn = func() string { return filepath.Join(tmp, "dsh") }
	m.opencodeAuthPathFn = func() string { return filepath.Join(tmp, "oc", "auth.json") }
	m.piAgentDirFn = func() string { return piDir }
	m.allowKeychain = false

	// Seed legacy live profile records captured before stable OAuth IDs.
	v := VaultFile{
		Version: 1,
		Accounts: []Account{
			{
				ID:       stableAccountID(AdapterPi, "pi-oldhash1"),
				Adapter:  AdapterPi,
				User:     "pi-oldhash1",
				Alias:    "google-ai-ultra",
				Plan:     "Profile",
				Source:   "live",
				AuthKind: AuthKindProfile,
				Auth:     json.RawMessage(liveAuth),
			},
			{
				ID:       stableAccountID(AdapterPi, "pi-oldhash2"),
				Adapter:  AdapterPi,
				User:     "pi-oldhash2",
				Alias:    "google-ai-ultra",
				Plan:     "Profile",
				Source:   "live",
				AuthKind: AuthKindProfile,
				Auth:     json.RawMessage(liveAuth),
			},
		},
	}
	if err := m.writeVaultLocked(v); err != nil {
		t.Fatal(err)
	}

	snap := m.ListFresh(ctx)
	var piAccs []AccountView
	for _, a := range snap.Accounts {
		if a.Adapter == AdapterPi {
			piAccs = append(piAccs, a)
		}
	}
	if len(piAccs) != 1 || piAccs[0].AuthKind != AuthKindOAuth || piAccs[0].Alias != "Google AI Ultra" {
		t.Fatalf("expected legacy live OAuth profiles pruned down to 1 OAuth account, got: %+v", piAccs)
	}

	// Manually adding two distinct google-ai-ultra profiles must produce distinct IDs.
	d := piDriver{}
	accA, err := d.AddToken(ctx, m, `{"google-ai-ultra":{"type":"oauth","access":"a1","refresh":"r1","dpopKey":{"x":"xa","y":"ya"}}}`, "账号 A")
	if err != nil {
		t.Fatalf("AddToken A: %v", err)
	}
	accB, err := d.AddToken(ctx, m, `{"google-ai-ultra":{"type":"oauth","access":"b1","refresh":"r2","dpopKey":{"x":"xb","y":"yb"}}}`, "账号 B")
	if err != nil {
		t.Fatalf("AddToken B: %v", err)
	}
	if accA.ID == accB.ID {
		t.Fatalf("expected distinct IDs for different google-ai-ultra grants, both got %q", accA.ID)
	}
	accARotated, err := d.AddToken(ctx, m, `{"google-ai-ultra":{"type":"oauth","access":"a2","refresh":"r1","dpopKey":{"x":"xa","y":"ya"}}}`, "账号 A")
	if err != nil {
		t.Fatalf("AddToken A rotated: %v", err)
	}
	if accARotated.ID != accA.ID {
		t.Fatalf("expected same ID after access token rotation for same dpopKey: %q vs %q", accARotated.ID, accA.ID)
	}
}
