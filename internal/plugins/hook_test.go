package plugins

import (
	"context"
	"encoding/json"
	"os"
	"slices"
	"strings"
	"sync"
	"testing"
)

func envEntriesCaseInsensitive(env []string, key string) []string {
	var out []string
	for _, kv := range env {
		if k, _, ok := strings.Cut(kv, "="); ok && strings.EqualFold(k, key) {
			out = append(out, kv)
		}
	}
	return out
}

func TestHookCommandEnv(t *testing.T) {
	t.Parallel()
	t.Run("injects defaults when absent", func(t *testing.T) {
		got := hookCommandEnv([]string{"FOO=bar"})
		if matches := envEntriesCaseInsensitive(got, "GIT_TERMINAL_PROMPT"); !slices.Equal(matches, []string{"GIT_TERMINAL_PROMPT=0"}) {
			t.Fatalf("GIT_TERMINAL_PROMPT = %v", matches)
		}
		if matches := envEntriesCaseInsensitive(got, "GCM_INTERACTIVE"); !slices.Equal(matches, []string{"GCM_INTERACTIVE=never"}) {
			t.Fatalf("GCM_INTERACTIVE = %v", matches)
		}
		if matches := envEntriesCaseInsensitive(got, "MISE_AUTO_INSTALL"); !slices.Equal(matches, []string{"MISE_AUTO_INSTALL=0"}) {
			t.Fatalf("MISE_AUTO_INSTALL = %v", matches)
		}
		if !slices.Contains(got, "FOO=bar") {
			t.Fatalf("expected FOO=bar preserved, got %v", got)
		}
	})

	t.Run("overrides interactive git env and preserves non-empty mise setting", func(t *testing.T) {
		base := []string{
			"GIT_TERMINAL_PROMPT=1",
			"GCM_INTERACTIVE=always",
			"gcm_interactive=auto",
			"MISE_AUTO_INSTALL=1",
			"KEEP=yes",
		}
		got := hookCommandEnv(base)
		if matches := envEntriesCaseInsensitive(got, "GIT_TERMINAL_PROMPT"); !slices.Equal(matches, []string{"GIT_TERMINAL_PROMPT=0"}) {
			t.Fatalf("GIT_TERMINAL_PROMPT = %v", matches)
		}
		if matches := envEntriesCaseInsensitive(got, "GCM_INTERACTIVE"); !slices.Equal(matches, []string{"GCM_INTERACTIVE=never"}) {
			t.Fatalf("GCM_INTERACTIVE = %v", matches)
		}
		if matches := envEntriesCaseInsensitive(got, "MISE_AUTO_INSTALL"); !slices.Equal(matches, []string{"MISE_AUTO_INSTALL=1"}) {
			t.Fatalf("MISE_AUTO_INSTALL = %v, want preserved [MISE_AUTO_INSTALL=1]", matches)
		}
		if !slices.Contains(got, "KEEP=yes") {
			t.Fatalf("expected KEEP=yes preserved, got %v", got)
		}
	})

	t.Run("replaces empty MISE_AUTO_INSTALL with 0 without duplicating", func(t *testing.T) {
		got := hookCommandEnv([]string{"MISE_AUTO_INSTALL="})
		if matches := envEntriesCaseInsensitive(got, "MISE_AUTO_INSTALL"); !slices.Equal(matches, []string{"MISE_AUTO_INSTALL=0"}) {
			t.Fatalf("MISE_AUTO_INSTALL = %v, want [MISE_AUTO_INSTALL=0]", matches)
		}
	})
}

func TestHookEnvHelperProcess(t *testing.T) {
	if os.Getenv("CLOWDER_TEST_HOOK_ENV_HELPER") != "1" {
		return
	}
	payload := map[string]string{
		"GIT_TERMINAL_PROMPT": os.Getenv("GIT_TERMINAL_PROMPT"),
		"GCM_INTERACTIVE":     os.Getenv("GCM_INTERACTIVE"),
		"MISE_AUTO_INSTALL":   os.Getenv("MISE_AUTO_INSTALL"),
		"BROWSER":             os.Getenv("BROWSER"),
		"CUSTOM_MARKER":       os.Getenv("CLOWDER_TEST_CUSTOM_MARKER"),
	}
	raw, _ := json.Marshal(HookResponse{OK: true, Result: mustMarshalRaw(payload)})
	_, _ = os.Stdout.Write(append(raw, '\n'))
	os.Exit(0)
}

func mustMarshalRaw(v any) json.RawMessage {
	b, _ := json.Marshal(v)
	return b
}

func TestInvokeHookInjectsNonInteractiveGitEnv(t *testing.T) {
	exe, err := os.Executable()
	if err != nil {
		t.Fatalf("os.Executable: %v", err)
	}

	t.Setenv("CLOWDER_TEST_HOOK_ENV_HELPER", "1")
	t.Setenv("CLOWDER_TEST_CUSTOM_MARKER", "present")
	t.Setenv("GIT_TERMINAL_PROMPT", "1")
	t.Setenv("GCM_INTERACTIVE", "always")
	t.Setenv("MISE_AUTO_INSTALL", "")

	spec := &HookSpec{
		Command:        []string{exe, "-test.run=^TestHookEnvHelperProcess$"},
		TimeoutSeconds: 15,
	}
	t.Setenv("BROWSER", "parent")
	var (
		wg  sync.WaitGroup
		got map[string]string
	)
	for action, want := range map[string]string{"check_auth": "", "install_cli": "parent"} {
		wg.Go(func() {
			raw, err := invokeHook(context.Background(), t.TempDir(), "test-plugin", spec, HookRequest{Action: action})
			var payload map[string]string
			if err != nil || json.Unmarshal(raw, &payload) != nil || payload["BROWSER"] != want {
				t.Errorf("%s: %s %v", action, raw, err)
				return
			}
			if action == "install_cli" {
				got = payload
			}
		})
	}
	wg.Wait()
	if got["GIT_TERMINAL_PROMPT"] != "0" {
		t.Fatalf("hook GIT_TERMINAL_PROMPT = %q, want 0", got["GIT_TERMINAL_PROMPT"])
	}
	if got["GCM_INTERACTIVE"] != "never" {
		t.Fatalf("hook GCM_INTERACTIVE = %q, want never", got["GCM_INTERACTIVE"])
	}
	if got["MISE_AUTO_INSTALL"] != "0" {
		t.Fatalf("hook MISE_AUTO_INSTALL = %q, want 0", got["MISE_AUTO_INSTALL"])
	}
	if got["CUSTOM_MARKER"] != "present" {
		t.Fatalf("hook CUSTOM_MARKER = %q, want present", got["CUSTOM_MARKER"])
	}
}

func TestSpeechHookProxyURLAndScoping(t *testing.T) {
	t.Parallel()
	if got := speechHookProxyURL(Manifest{}); got != "" {
		t.Fatalf("non-speech plugin must not get proxy URL, got %q", got)
	}
	if got := speechHookProxyURL(Manifest{Speech: &SpeechSpec{}}); got != "https://github.com" {
		t.Fatalf("speech plugin got proxy URL %q", got)
	}
}
