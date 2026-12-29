package procutil

import (
	"os"
	"strings"
	"testing"
)

func envToMap(env []string) map[string]string {
	m := make(map[string]string, len(env))
	for _, kv := range env {
		if k, v, ok := strings.Cut(kv, "="); ok {
			m[k] = v
		}
	}
	return m
}

func TestCleanDaemonEnv(t *testing.T) {
	t.Parallel()
	sep := string(os.PathListSeparator)

	t.Run("strips agent turn and antigravity pollution", func(t *testing.T) {
		t.Parallel()
		in := []string{
			"HOME=/Users/alice",
			"HTTPS_PROXY=http://127.0.0.1:7890",
			"CLOWDER_LOG_LEVEL=debug",
			"CLOWDER_AGENT_ID=antigravity",
			"CLOWDER_TOPIC_ID=topic-1", "CLOWDER_SCRATCH_DIR=scratch",
			"CLOWDER_MESSAGE_ID=msg-1",
			"CLOWDER_API_URL=http://127.0.0.1:3030",
			"CLOWDER_DATA_PATH=/Users/alice/.clowder-l/clowder.db",
			"CLOWDER_LOCALE=zh-CN",
			"CLOWDER_AGY_GEMINI_DIR=/Users/alice/.clowder-l/account-profiles/antigravity/a1/.gemini",
			"AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1",
			"ANTIGRAVITY_AGENT=1",
			"ANTIGRAVITY_GEMINI_DIR=/Users/alice/.clowder-l/account-profiles/antigravity/a1/.gemini",
			"JETSKI_APP_DATA_DIR=antigravity-cli",
			"CLAUDECODE=1",
			"CODEX_HOME=/Users/alice/.clowder-l/account-profiles/codex/c1",
			"PATH=/Users/alice/.clowder-l/account-profiles/antigravity/a1/.gemini/antigravity-cli/plugin_cli_shims/s1" + sep + "/usr/local/bin" + sep + "/usr/bin",
		}
		got := envToMap(CleanDaemonEnv(in))
		for _, wantDrop := range []string{
			"CLOWDER_AGENT_ID", "CLOWDER_TOPIC_ID", "CLOWDER_MESSAGE_ID", "CLOWDER_SCRATCH_DIR",
			"CLOWDER_API_URL", "CLOWDER_DATA_PATH", "CLOWDER_LOCALE", "CLOWDER_AGY_GEMINI_DIR",
			"AGY_CLI_FORCE_FILE_TOKEN_STORAGE", "ANTIGRAVITY_AGENT", "ANTIGRAVITY_GEMINI_DIR",
			"JETSKI_APP_DATA_DIR", "CLAUDECODE", "CODEX_HOME",
		} {
			if _, exists := got[wantDrop]; exists {
				t.Errorf("expected %s stripped, got %q", wantDrop, got[wantDrop])
			}
		}
		if got["HOME"] != "/Users/alice" || got["HTTPS_PROXY"] != "http://127.0.0.1:7890" || got["CLOWDER_LOG_LEVEL"] != "debug" {
			t.Errorf("preserved host vars corrupted: %+v", got)
		}
		if want := "/usr/local/bin" + sep + "/usr/bin"; got["PATH"] != want {
			t.Errorf("PATH = %q, want %q", got["PATH"], want)
		}
	})

	t.Run("preserves manual terminal settings and handles mixed case Path", func(t *testing.T) {
		t.Parallel()
		in := []string{
			"CLOWDER_DATA_PATH=/custom/clowder.db",
			"CLOWDER_LOCALE=en",
			"AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1",
			"CODEX_HOME=/Users/alice/.my-codex",
			`CLAUDE_CONFIG_DIR=C:\Users\alice\.clowder-l\account-profiles\claude\c1`,
			`Path=\Users\alice\.clowder-l\account-profiles\antigravity\a1\bin` + sep + `\Windows\System32`,
		}
		got := envToMap(CleanDaemonEnv(in))
		for _, keep := range []string{"CLOWDER_DATA_PATH", "CLOWDER_LOCALE", "AGY_CLI_FORCE_FILE_TOKEN_STORAGE", "CODEX_HOME"} {
			if got[keep] == "" {
				t.Errorf("expected manual %s preserved", keep)
			}
		}
		if _, exists := got["CLAUDE_CONFIG_DIR"]; exists {
			t.Errorf("expected Windows account-profiles CLAUDE_CONFIG_DIR stripped")
		}
		if got["Path"] != `\Windows\System32` {
			t.Errorf("Path = %q, want %q", got["Path"], `\Windows\System32`)
		}
	})
}

func TestSanitizeProcessEnvForDaemon(t *testing.T) {
	t.Setenv("CLOWDER_AGENT_ID", "antigravity")
	t.Setenv("CLOWDER_TOPIC_ID", "topic-1")
	t.Setenv("AGY_CLI_FORCE_FILE_TOKEN_STORAGE", "1")
	t.Setenv("ANTIGRAVITY_AGENT", "1")

	SanitizeProcessEnvForDaemon()

	for _, key := range []string{"CLOWDER_AGENT_ID", "CLOWDER_TOPIC_ID", "AGY_CLI_FORCE_FILE_TOKEN_STORAGE", "ANTIGRAVITY_AGENT"} {
		if v, ok := os.LookupEnv(key); ok {
			t.Errorf("expected %s unset, still %q", key, v)
		}
	}
}
