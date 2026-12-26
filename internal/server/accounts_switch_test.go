package server

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/accounts"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func makeServerTestCodexAuth(email, accountID, tok string) []byte {
	hdr := base64.RawURLEncoding.EncodeToString([]byte(`{"alg":"none"}`))
	claims, _ := json.Marshal(map[string]any{
		"email": email,
		"https://api.openai.com/auth": map[string]any{
			"chatgpt_plan_type":                 "pro",
			"chatgpt_account_id":                accountID,
			"chatgpt_subscription_active_until": time.Now().Add(30 * 24 * time.Hour).UTC().Format(time.RFC3339),
		},
	})
	idTok := hdr + "." + base64.RawURLEncoding.EncodeToString(claims) + ".sig"
	b, _ := json.Marshal(map[string]any{
		"auth_mode": "chatgpt",
		"tokens": map[string]any{
			"id_token":      idTok,
			"access_token":  tok,
			"refresh_token": "ref-" + tok,
			"account_id":    accountID,
		},
	})
	return b
}

func TestSetAccountsManagerRefreshPreservesAndSwitchClearsUnboundSessions(t *testing.T) {
	ctx := context.Background()
	home := isolateAccountsTestEnv(t)
	codexHome := filepath.Join(home, "codex-home")
	if err := os.MkdirAll(codexHome, 0o700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("CODEX_HOME", codexHome)

	srv, st := newTestSecurityServer(t)
	mgr := accounts.NewManager(filepath.Join(home, "accounts.json"))
	srv.SetAccountsManager(mgr)

	tp, err := st.CreateTopic(ctx, store.Topic{Title: "switch-e2e"}, nil)
	if err != nil {
		t.Fatal(err)
	}
	unbound, err := st.CreateAgent(ctx, store.Agent{
		ID: "unbound-codex", Name: "unbound-codex", DisplayName: "Unbound", Adapter: "codex", Available: true,
	})
	if err != nil {
		t.Fatal(err)
	}
	bound, err := st.CreateAgent(ctx, store.Agent{
		ID: "bound-codex", Name: "bound-codex", DisplayName: "Bound", Adapter: "codex", AccountID: "acct-pinned", Available: true,
	})
	if err != nil {
		t.Fatal(err)
	}
	other, err := st.CreateAgent(ctx, store.Agent{
		ID: "other-claude", Name: "other-claude", DisplayName: "Other", Adapter: "claude", Available: true,
	})
	if err != nil {
		t.Fatal(err)
	}
	msg, err := st.CreateMessage(ctx, store.Message{
		TopicID: tp.ID, SenderType: store.SenderUser, SenderName: "human", Content: "hello", Status: store.StatusComplete,
	})
	if err != nil {
		t.Fatal(err)
	}
	authPath := filepath.Join(codexHome, "auth.json")
	if err := os.WriteFile(authPath, makeServerTestCodexAuth("a@example.com", "acct-a", "tok-1"), 0o600); err != nil {
		t.Fatal(err)
	}
	mgr.ListFresh(ctx)

	for _, ag := range []store.Agent{unbound, bound, other} {
		if err := st.UpsertAgentSession(ctx, store.AgentSession{
			TopicID: tp.ID, AgentID: ag.ID, CLISessionID: "sess-" + ag.ID, LastSeenSeq: msg.Seq,
		}); err != nil {
			t.Fatal(err)
		}
		if err := st.MarkMessagesSeen(ctx, tp.ID, ag.ID, []string{msg.ID}); err != nil {
			t.Fatal(err)
		}
	}

	// 1. Same-account credential refresh preserves unbound session and seen markers.
	if err := os.WriteFile(authPath, makeServerTestCodexAuth("a@example.com", "acct-a", "tok-2"), 0o600); err != nil {
		t.Fatal(err)
	}
	mgr.ListFresh(ctx)
	sess, err := st.GetAgentSession(ctx, tp.ID, unbound.ID)
	if err != nil || sess.CLISessionID != "sess-"+unbound.ID {
		t.Fatalf("refresh should preserve unbound session, got %q err=%v", sess.CLISessionID, err)
	}
	seen, err := st.ListSeenMessageIDs(ctx, tp.ID, unbound.ID)
	if err != nil || !seen[msg.ID] {
		t.Fatalf("refresh should preserve unbound seen marker, err=%v", err)
	}

	// 2. Host active switch A->B clears unbound codex session/seen while isolating bound & other adapters.
	if err := os.WriteFile(authPath, makeServerTestCodexAuth("b@example.com", "acct-b", "tok-b"), 0o600); err != nil {
		t.Fatal(err)
	}
	mgr.ListFresh(ctx)

	sess, err = st.GetAgentSession(ctx, tp.ID, unbound.ID)
	if err != nil || sess.CLISessionID != "" {
		t.Fatalf("active switch should clear unbound session, got %q err=%v", sess.CLISessionID, err)
	}
	seen, err = st.ListSeenMessageIDs(ctx, tp.ID, unbound.ID)
	if err != nil || seen[msg.ID] {
		t.Fatalf("active switch should clear unbound seen marker, err=%v", err)
	}
	for _, ag := range []store.Agent{bound, other} {
		sess, err := st.GetAgentSession(ctx, tp.ID, ag.ID)
		if err != nil || sess.CLISessionID != "sess-"+ag.ID {
			t.Fatalf("%s session should be preserved, got %q err=%v", ag.ID, sess.CLISessionID, err)
		}
		seen, err := st.ListSeenMessageIDs(ctx, tp.ID, ag.ID)
		if err != nil || !seen[msg.ID] {
			t.Fatalf("%s seen marker should be preserved, err=%v", ag.ID, err)
		}
	}
}
