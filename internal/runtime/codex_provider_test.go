package runtime

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestCodexProviderAuth(t *testing.T) {
	home := t.TempDir()
	t.Setenv("CODEX_HOME", home)
	t.Setenv("OPENAI_API_KEY", "official")
	t.Setenv("RD_KEY", "")
	custom := "model_provider='demo'\n[model_providers.'demo']\nname='Gateway'\nbase_url='http://localhost:1234/v1'\n"
	keyed := custom + "env_key='RD_KEY'"
	for _, tc := range []struct{ cfg, provider, state string }{
		{"model_provider='ollama'", "ollama", AuthStateLoggedIn},
		{"model_provider='lmstudio'", "lmstudio", AuthStateLoggedIn},
		{"model_provider='ollama-chat'", "", AuthStateLoggedIn},
		{"openai_base_url='http://localhost'", "", AuthStateLoggedIn},
		{custom, "Gateway", AuthStateLoggedIn},
		{custom + "experimental_bearer_token='fixture'", "Gateway", AuthStateLoggedIn},
		{custom + "requires_openai_auth=true", "", AuthStateLoggedIn},
		{"model_provider='x'\nmodel_providers.x={name='Test',base_url='http://127.0.0.1:1/v1',wire_api='responses'}", "Test", AuthStateLoggedIn},
		{"model_provider='x'\nmodel_providers.x.name='Test'", "Test", AuthStateLoggedIn},
		{"model_provider='x'\nmodel_providers.x={name='Test',requires_openai_auth=true}", "", AuthStateLoggedIn},
		{"model_provider='x'\n[model_providers.x]\nname='NoBase'", "NoBase", AuthStateLoggedIn},
		{keyed + "\nexperimental_bearer_token='fixture'", "Gateway", AuthStateLoggedOut},
		{keyed, "Gateway", AuthStateLoggedOut},
	} {
		if err := os.WriteFile(filepath.Join(home, "config.toml"), []byte(tc.cfg), 0600); err != nil {
			t.Fatal(err)
		}
		if got := checkCodexAuth(t.Context(), ""); got.Provider != tc.provider || got.State != tc.state {
			t.Errorf("%s: %+v", tc.cfg, got)
		}
	}
	t.Setenv("RD_KEY", "  ")
	if got := checkCodexAuth(t.Context(), ""); got.State != AuthStateLoggedOut || !strings.Contains(got.Detail, "RD_KEY") {
		t.Fatal(got)
	}
	t.Setenv("RD_KEY", "process")
	if got := checkCodexAuth(t.Context(), ""); got.State != AuthStateLoggedIn {
		t.Fatal(got)
	}
	t.Setenv("RD_KEY", "")
	if err := os.WriteFile(filepath.Join(home, ".env"), []byte("export RD_KEY='fixture' # local"), 0600); err != nil {
		t.Fatal(err)
	}
	if got := checkCodexAuth(t.Context(), ""); got.State != AuthStateLoggedIn {
		t.Fatal(got)
	}
}

func TestCodexLoginStatus(t *testing.T) {
	t.Parallel()
	if got := parseCodexLoginStatus([]byte("Not logged in"), true); got.State != AuthStateLoggedOut {
		t.Fatal(got)
	}
	if got := parseCodexLoginStatus([]byte("Logged in using ChatGPT"), true); got.State != AuthStateLoggedIn || got.Account != "ChatGPT" {
		t.Fatal(got)
	}
}

func TestCodexLoginStatusFailure(t *testing.T) {
	t.Parallel()
	if got := parseCodexLoginStatus([]byte("Not logged in"), false); got.State != AuthStateLoggedOut {
		t.Fatal(got)
	}
	for _, out := range []string{`Error loading configuration: CODEX_HOME points to "C:\\missing", but that path does not exist`, "Logged in using ChatGPT"} {
		if got := parseCodexLoginStatus([]byte(out), false); got.State != AuthStateUnknown {
			t.Errorf("%q: %+v", out, got)
		}
	}
}
