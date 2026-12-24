package server

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	goruntime "runtime"
	"strings"
	"testing"

	"github.com/meow-club/clowder-ai-air/internal/accounts"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func isolateExternalLoginTestEnv(t *testing.T) string {
	t.Helper()
	tmp := t.TempDir()
	home := filepath.Join(tmp, "home")
	binDir := filepath.Join(tmp, "bin")
	piDir := filepath.Join(home, "pi-agent")
	for _, dir := range []string{home, binDir} {
		if err := os.MkdirAll(dir, 0o755); err != nil {
			t.Fatal(err)
		}
	}

	ext, script := "", "#!/bin/sh\nif [ \"$1\" = \"--version\" ]; then echo 1.2.3; fi\n"
	if goruntime.GOOS == "windows" {
		ext, script = ".cmd", "@echo off\r\nif \"%1\"==\"--version\" echo 1.2.3\r\n"
	}
	if err := os.WriteFile(filepath.Join(binDir, "pi"+ext), []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}

	for key, val := range map[string]string{
		"PATH": binDir, "HOME": home, "USERPROFILE": home,
		"XDG_DATA_HOME":       filepath.Join(home, ".local", "share"),
		"XDG_CONFIG_HOME":     filepath.Join(home, ".config"),
		"APPDATA":             filepath.Join(home, "AppData", "Roaming"),
		"LOCALAPPDATA":        filepath.Join(home, "AppData", "Local"),
		"PI_CODING_AGENT_DIR": piDir,
	} {
		t.Setenv(key, val)
	}
	for _, key := range strings.Fields(
		"CODEX_HOME CLAUDE_CONFIG_DIR GROK_HOME KIMI_SHARE_DIR GEMINI_CLI_HOME DSH_HOME " +
			"NPM_CONFIG_PREFIX NVM_DIR NVM_HOME NVM_SYMLINK FNM_DIR PNPM_HOME VOLTA_HOME GROK_BIN_DIR " +
			"KIMI_INSTALL_DIR ANTHROPIC_API_KEY ANTHROPIC_AUTH_TOKEN CLAUDE_CODE_OAUTH_TOKEN " +
			"OPENAI_API_KEY CODEX_API_KEY GEMINI_API_KEY GOOGLE_API_KEY OPENROUTER_API_KEY " +
			"DEEPSEEK_API_KEY KIMI_API_KEY MOONSHOT_API_KEY XAI_API_KEY ZHIPU_API_KEY ZAI_API_KEY",
	) {
		t.Setenv(key, "")
	}

	// Keep macOS keychain fallbacks out of tests with non-empty invalid local files.
	for _, path := range []string{
		filepath.Join(home, ".claude", ".credentials.json"),
		filepath.Join(home, ".gemini", "antigravity-cli", "antigravity-oauth-token"),
	} {
		if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, []byte("{}"), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	return piDir
}

func TestExternalPiLoginInvalidatesHarnessesAndReadiness(t *testing.T) {
	ctx := context.Background()
	piDir := isolateExternalLoginTestEnv(t)
	srv, st := newTestSecurityServer(t)
	mgr := accounts.NewManager(filepath.Join(t.TempDir(), "accounts.json"))
	srv.SetAccountsManager(mgr)

	agent, err := st.CreateAgent(ctx, store.Agent{
		Name: "pi-member", DisplayName: "Pi Member", Adapter: "pi", Available: true,
	})
	if err != nil {
		t.Fatal(err)
	}
	getHarnesses := func() runtime.DetectedHarness {
		t.Helper()
		rec := httptest.NewRecorder()
		srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/harnesses", nil))
		if rec.Code != http.StatusOK {
			t.Fatalf("GET /api/v1/harnesses status=%d body=%s", rec.Code, rec.Body.String())
		}
		var out struct {
			Harnesses []runtime.DetectedHarness `json:"harnesses"`
		}
		if err := json.Unmarshal(rec.Body.Bytes(), &out); err != nil {
			t.Fatal(err)
		}
		for _, h := range out.Harnesses {
			if h.ID == "pi" {
				return h
			}
		}
		t.Fatalf("pi harness missing from %+v", out.Harnesses)
		return runtime.DetectedHarness{}
	}

	// Prime cold cache via non-blocking GET + wait for background singleflight probe.
	_ = getHarnesses()
	srv.lifecycle.bgWG.Wait()
	before := getHarnesses()
	if !before.Installed || before.AuthStatus != runtime.AuthStateLoggedOut {
		t.Fatalf("expected installed logged_out pi before login, got %+v", before)
	}
	if ready := srv.EvaluateAgentsReadiness(ctx, []store.Agent{agent}); !ready[0].RuntimeUnavailable {
		t.Fatalf("expected pi member unavailable before login, got %+v", ready[0])
	}

	piAuth := `{"openai-codex":{"type":"oauth","access":"tok"},"zai-coding-cn":{"type":"api_key","key":"k"}}`
	if err := os.MkdirAll(piDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(piDir, "auth.json"), []byte(piAuth), 0o600); err != nil {
		t.Fatal(err)
	}
	mgr.ListFresh(ctx)
	srv.lifecycle.bgWG.Wait()

	after := getHarnesses()
	if !after.Installed || after.AuthStatus != runtime.AuthStateLoggedIn {
		t.Fatalf("expected plain GET harnesses logged_in after external login, got %+v", after)
	}
	if ready := srv.EvaluateAgentsReadiness(ctx, []store.Agent{agent}); ready[0].RuntimeUnavailable {
		t.Fatalf("expected pi member ready after external login, got reason=%q", ready[0].RuntimeUnavailableReason)
	}
}
