package accounts

import (
	"context"
	"os"
	"path/filepath"
	"slices"
	"sync"
	"testing"
)

type switchLog struct {
	mu  sync.Mutex
	got []string
}

func (l *switchLog) add(adapter string) {
	l.mu.Lock()
	l.got = append(l.got, adapter)
	l.mu.Unlock()
}

func (l *switchLog) want(t *testing.T, want ...string) {
	t.Helper()
	l.mu.Lock()
	got := l.got
	l.got = nil
	l.mu.Unlock()
	if !slices.Equal(got, want) {
		t.Fatalf("notified adapters = %v, want %v", got, want)
	}
}

func writeTestFile(t *testing.T, path string, data []byte) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, data, 0o600); err != nil {
		t.Fatal(err)
	}
}

func TestSyncLiveNotifiesOnCredentialChangesOnly(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	m, codexHome, claudeDir, _ := newIsolatedTestManager(t)
	var log switchLog
	m.OnSwitch(log.add)

	codexAuth := filepath.Join(codexHome, "auth.json")
	writeTestFile(t, codexAuth, makeCodexAuthJSON("sync@example.com", "pro", "acct-sync", "tok-1", "ref-1"))
	m.List(ctx)
	log.want(t, AdapterCodex)
	m.List(ctx)
	m.ListFresh(ctx)
	log.want(t)

	writeTestFile(t, filepath.Join(m.piAgentDirFn(), "auth.json"),
		[]byte(`{"openai-codex":{"type":"oauth","access":"tok"},"zai-coding-cn":{"type":"api_key","key":"k"}}`))
	m.ListFresh(ctx)
	log.want(t, AdapterPi)
	m.ListFresh(ctx)
	log.want(t)

	writeTestFile(t, codexAuth, makeCodexAuthJSON("sync@example.com", "pro", "acct-sync", "tok-2", "ref-2"))
	m.ListFresh(ctx)
	log.want(t, AdapterCodex)
	m.ListFresh(ctx)
	log.want(t)

	// Two live Claude accounts discovered together must notify the adapter only once.
	writeTestFile(t, filepath.Join(claudeDir, ".credentials.json"),
		[]byte(`{"claudeAiOauth":{"accessToken":"cl-access","refreshToken":"cl-ref","expiresAt":4102444800000,"subscriptionType":"max"}}`))
	writeTestFile(t, m.claudeProfilePathFn(), []byte(`{"oauthAccount":{"emailAddress":"claude@example.com"}}`))
	writeTestFile(t, filepath.Join(claudeDir, "settings.json"),
		[]byte(`{"env":{"CLAUDE_CODE_OAUTH_TOKEN":"sk-ant-oat01-AbCdEfGh1234567890"}}`))
	m.ListFresh(ctx)
	log.want(t, AdapterClaude)
	m.ListFresh(ctx)
	log.want(t)
}

func TestSyncLiveNotifyCallbackCanReenterManager(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	m, codexHome, _, _ := newIsolatedTestManager(t)
	writeTestFile(t, filepath.Join(codexHome, "auth.json"),
		makeCodexAuthJSON("reenter@example.com", "pro", "acct-reenter", "tok", "ref"))

	var (
		calls        int
		accountsSeen int
	)
	m.OnSwitch(func(adapter string) {
		calls++
		if adapter != AdapterCodex {
			t.Errorf("unexpected adapter notification %q", adapter)
		}
		accountsSeen = len(m.List(ctx).Accounts)
	})
	m.ListFresh(ctx)
	if calls != 1 {
		t.Fatalf("OnSwitch callback calls = %d, want 1", calls)
	}
	if accountsSeen != 1 {
		t.Fatalf("reentrant List saw %d accounts, want 1", accountsSeen)
	}
}
