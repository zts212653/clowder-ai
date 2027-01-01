package server

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"testing"

	"github.com/meow-club/clowder-ai-air/internal/accounts"
	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func TestReadyAdaptersFromHarnesses(t *testing.T) {
	t.Parallel()
	detected := []runtime.DetectedHarness{
		{ID: "codex", Installed: true, AuthStatus: runtime.AuthStateUnknown},
		{ID: "deepseek", Installed: true, AuthStatus: runtime.AuthStateLoggedOut},
		{ID: "claude", Installed: true, AuthStatus: runtime.AuthStateLoggedIn},
		{ID: "grok", Installed: false, AuthStatus: runtime.AuthStateLoggedIn},
		{ID: "gemini", Installed: true, AuthStatus: runtime.AuthStateLoggedIn},
		{ID: "pi", Installed: true, AuthStatus: runtime.AuthStateUnknown},
	}
	got := readyAdaptersFromHarnesses(detected)
	want := []string{"claude", "gemini", "codex", "pi"}
	if len(got) != len(want) {
		t.Fatalf("expected %v, got %v", want, got)
	}
	for i := range want {
		if got[i] != want[i] {
			t.Fatalf("expected %v, got %v", want, got)
		}
	}
}

func TestOnboardingAutoProvisionLifecycle(t *testing.T) {
	isolateAccountsTestEnv(t)
	ctx := context.Background()

	t.Run("blank install auto-provisions once on valid token account", func(t *testing.T) {
		st, err := store.OpenTest(filepath.Join(t.TempDir(), "blank.db"))
		if err != nil {
			t.Fatal(err)
		}
		defer st.Close()

		reg := runtime.NewDefaultRegistry()
		eng := engine.New(st, reg)
		srv := New(st, eng, reg)
		defer srv.Close()

		acctMgr := newTestAccountsManager(filepath.Join(t.TempDir(), "accounts.json"))
		srv.SetAccountsManager(acctMgr)
		srv.harnessState.mu.Lock()
		srv.harnessState.cache = []runtime.DetectedHarness{
			{ID: "deepseek", Installed: true, AuthStatus: runtime.AuthStateLoggedOut},
		}
		srv.harnessState.detectFn = func(context.Context) []runtime.DetectedHarness {
			return []runtime.DetectedHarness{{ID: "deepseek", Installed: true, AuthStatus: runtime.AuthStateLoggedOut}}
		}
		srv.harnessState.mu.Unlock()

		ts := httptest.NewServer(srv.Handler())
		defer ts.Close()

		body, _ := json.Marshal(map[string]string{
			"adapter": accounts.AdapterDeepSeek,
			"token":   "sk-test-dsh-valid-12345",
			"alias":   "DSH Test",
		})
		resp, err := http.Post(ts.URL+"/api/v1/accounts/token", "application/json", bytes.NewReader(body))
		if err != nil {
			t.Fatal(err)
		}
		var createdResp struct {
			Account struct {
				ID string `json:"id"`
			} `json:"account"`
		}
		if err := json.NewDecoder(resp.Body).Decode(&createdResp); err != nil {
			_ = resp.Body.Close()
			t.Fatal(err)
		}
		_ = resp.Body.Close()
		if resp.StatusCode != http.StatusCreated {
			t.Fatalf("expected 201, got %d", resp.StatusCode)
		}
		if createdResp.Account.ID == "" {
			t.Fatalf("expected created account id, got empty")
		}

		agents, err := st.ListAgents(ctx)
		if err != nil {
			t.Fatal(err)
		}
		if len(agents) != 1 || agents[0].Adapter != "deepseek" {
			t.Fatalf("expected deepseek agent auto-provisioned, got %+v", agents)
		}
		if agents[0].AccountID != createdResp.Account.ID {
			t.Fatalf("expected new agent bound to account %q, got %q", createdResp.Account.ID, agents[0].AccountID)
		}

		resolved, err := srv.listResolvedAgents(ctx)
		if err != nil {
			t.Fatal(err)
		}
		if len(resolved) != 1 || resolved[0].RuntimeUnavailable {
			t.Fatalf("expected resolved agent to be ready after token account binding, got %+v", resolved)
		}

		// User manually deletes all members; adding another account must NOT resurrect them.
		if err := st.DeleteAgent(ctx, agents[0].ID); err != nil {
			t.Fatal(err)
		}
		if n := srv.maybeAutoProvisionForAdapter(ctx, "deepseek"); n != 0 {
			t.Fatalf("expected 0 resurrected agents after manual delete, got %d", n)
		}
		agentsAfter, err := st.ListAgents(ctx)
		if err != nil {
			t.Fatal(err)
		}
		if len(agentsAfter) != 0 {
			t.Fatalf("expected empty team to stay empty, got %+v", agentsAfter)
		}
	})

	t.Run("existing members prevent auto-provision from adding more", func(t *testing.T) {
		st, err := store.OpenTest(filepath.Join(t.TempDir(), "existing.db"))
		if err != nil {
			t.Fatal(err)
		}
		defer st.Close()

		if _, err := st.CreateAgent(ctx, store.Agent{
			ID: "claude", Name: "Claude", DisplayName: "Claude", Adapter: "claude", Available: true,
		}); err != nil {
			t.Fatal(err)
		}

		reg := runtime.NewDefaultRegistry()
		eng := engine.New(st, reg)
		srv := New(st, eng, reg)
		defer srv.Close()

		srv.harnessState.mu.Lock()
		srv.harnessState.cache = []runtime.DetectedHarness{
			{ID: "claude", Installed: true, AuthStatus: runtime.AuthStateLoggedIn},
			{ID: "codex", Installed: true, AuthStatus: runtime.AuthStateLoggedIn},
		}
		srv.harnessState.mu.Unlock()

		if n := srv.maybeAutoProvisionForAdaptersWithAccounts(ctx, []string{"codex"}, nil); n != 0 {
			t.Fatalf("expected 0 created when members already exist, got %d", n)
		}
		agents, err := st.ListAgents(ctx)
		if err != nil {
			t.Fatal(err)
		}
		if len(agents) != 1 || agents[0].ID != "claude" {
			t.Fatalf("expected only existing claude agent, got %+v", agents)
		}
	})

	t.Run("auto-provision preserves logged_in-first adapter order when persisting", func(t *testing.T) {
		st, err := store.OpenTest(filepath.Join(t.TempDir(), "order.db"))
		if err != nil {
			t.Fatal(err)
		}
		defer st.Close()

		created, err := st.AutoProvisionAgents(ctx, []string{"codex", "claude"})
		if err != nil {
			t.Fatal(err)
		}
		if len(created) != 2 || created[0].Adapter != "codex" || created[1].Adapter != "claude" {
			t.Fatalf("expected persisted order [codex claude], got %+v", created)
		}
		listed, err := st.ListAgents(ctx)
		if err != nil {
			t.Fatal(err)
		}
		if len(listed) != 2 || listed[0].Adapter != "codex" || listed[1].Adapter != "claude" {
			t.Fatalf("expected listed order [codex claude], got %+v", listed)
		}
	})

	t.Run("empty rediscover does not provision agents or consume one-shot marker", func(t *testing.T) {
		st, err := store.OpenTest(filepath.Join(t.TempDir(), "empty-rediscover.db"))
		if err != nil {
			t.Fatal(err)
		}
		defer st.Close()

		reg := runtime.NewDefaultRegistry()
		eng := engine.New(st, reg)
		srv := New(st, eng, reg)
		defer srv.Close()

		acctMgr := newTestAccountsManager(filepath.Join(t.TempDir(), "accounts.json"))
		srv.SetAccountsManager(acctMgr)
		srv.harnessState.mu.Lock()
		srv.harnessState.cache = []runtime.DetectedHarness{
			{ID: "deepseek", Installed: true, AuthStatus: runtime.AuthStateLoggedOut},
		}
		srv.harnessState.detectFn = func(context.Context) []runtime.DetectedHarness {
			return []runtime.DetectedHarness{{ID: "deepseek", Installed: true, AuthStatus: runtime.AuthStateLoggedOut}}
		}
		srv.harnessState.mu.Unlock()

		ts := httptest.NewServer(srv.Handler())
		defer ts.Close()

		body, _ := json.Marshal(map[string]string{"adapter": accounts.AdapterDeepSeek})
		resp, err := http.Post(ts.URL+"/api/v1/accounts/rediscover", "application/json", bytes.NewReader(body))
		if err != nil {
			t.Fatal(err)
		}
		_ = resp.Body.Close()
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("expected 200, got %d", resp.StatusCode)
		}

		agents, err := st.ListAgents(ctx)
		if err != nil {
			t.Fatal(err)
		}
		if len(agents) != 0 {
			t.Fatalf("expected 0 agents after empty rediscover, got %+v", agents)
		}
		seeded, err := st.GetSetting(ctx, "agents_auto_seeded")
		if err != nil {
			t.Fatal(err)
		}
		if seeded == "1" {
			t.Fatalf("expected agents_auto_seeded to remain unset after empty rediscover")
		}
	})

	t.Run("uninstalled adapter is skipped by auto-provision hook", func(t *testing.T) {
		st, err := store.OpenTest(filepath.Join(t.TempDir(), "uninstalled.db"))
		if err != nil {
			t.Fatal(err)
		}
		defer st.Close()

		reg := runtime.NewDefaultRegistry()
		eng := engine.New(st, reg)
		srv := New(st, eng, reg)
		defer srv.Close()

		srv.harnessState.mu.Lock()
		srv.harnessState.cache = []runtime.DetectedHarness{
			{ID: "deepseek", Installed: false, AuthStatus: runtime.AuthStateUnknown},
		}
		srv.harnessState.mu.Unlock()

		if n := srv.maybeAutoProvisionForAdapter(ctx, "deepseek"); n != 0 {
			t.Fatalf("expected 0 created for uninstalled adapter, got %d", n)
		}
	})
}
