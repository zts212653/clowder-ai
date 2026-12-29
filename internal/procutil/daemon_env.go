package procutil

import (
	"os"
	"path/filepath"
	"slices"
	"strings"
)

// antigravityParentEnvVars lists parent-session variables injected by Antigravity
// CLI/IDE into tool subprocesses.
var antigravityParentEnvVars = []string{
	"ANTIGRAVITY_AGENT", "ANTIGRAVITY_TRAJECTORY_ID", "ANTIGRAVITY_CONVERSATION_ID",
	"ANTIGRAVITY_ROOT_CONVERSATION_ID", "ANTIGRAVITY_AGENTAPI_EXE", "ANTIGRAVITY_CSRF_TOKEN",
	"ANTIGRAVITY_LS_ADDRESS", "ANTIGRAVITY_LS_VERSION", "ANTIGRAVITY_PROJECT_ID",
	"ANTIGRAVITY_SOURCE_METADATA", "ANTIGRAVITY_GEMINI_DIR", "ANTIGRAVITY_APP_DATA_DIR",
	"ANTIGRAVITY_PLUGIN_SHIM_DIR", "ANTIGRAVITY_CREDENTIAL_SCOPE", "ANTIGRAVITY_CONFIG_REL_DIR",
	"ANTIGRAVITY_USE_REMOTE_PLUGIN_OAUTH", "ANTIGRAVITY_DISABLE_LEGACY_PLUGIN_OAUTH_FALLBACK",
	"JETSKI_APP_DATA_DIR",
}

// AntigravityParentEnvVars returns a fresh copy of parent-session variables
// that nested Antigravity CLI invocations and daemons must not inherit.
func AntigravityParentEnvVars() []string { return slices.Clone(antigravityParentEnvVars) }

var (
	daemonAlwaysStripKeys = upperKeySet(append([]string{
		"CLOWDER_TOPIC_ID", "CLOWDER_AGENT_ID", "CLOWDER_MESSAGE_ID", "CLOWDER_VISUAL_DIR", "CLOWDER_SCRATCH_DIR",
		"CLOWDER_DEVICE_ID", "CLOWDER_DEVICE_THREAD_ID", "CLOWDER_AGY_GEMINI_DIR",
		"CLAUDECODE", "CLAUDE_CODE_ENTRYPOINT",
	}, antigravityParentEnvVars...)...)
	daemonTurnHostKeys = upperKeySet(
		"CLOWDER_API_URL", "CLOWDER_BIN", "CLOWDER_DATA_PATH", "CLOWDER_LOCALE",
	)
	daemonAccountProfilePathKeys = upperKeySet(
		"CLAUDE_CONFIG_DIR", "CODEX_HOME", "GROK_HOME", "KIMI_SHARE_DIR", "KIMI_CODE_HOME",
		"GEMINI_CLI_HOME", "DSH_HOME", "PI_CODING_AGENT_DIR", "XDG_DATA_HOME", "APPDATA",
	)
)

func upperKeySet(keys ...string) map[string]bool {
	m := make(map[string]bool, len(keys))
	for _, k := range keys {
		m[strings.ToUpper(k)] = true
	}
	return m
}

func isAccountProfilePath(val string) bool {
	norm := "/" + strings.ToLower(strings.ReplaceAll(strings.TrimSpace(val), "\\", "/")) + "/"
	return strings.Contains(norm, "/account-profiles/")
}

func stripAccountProfilePathEntries(rawPath string) string {
	if rawPath == "" {
		return ""
	}
	parts := filepath.SplitList(rawPath)
	out := parts[:0]
	for _, p := range parts {
		if !isAccountProfilePath(p) {
			out = append(out, p)
		}
	}
	return strings.Join(out, string(os.PathListSeparator))
}

// CleanDaemonEnv strips Clowder agent-turn context, parent-CLI session markers,
// and per-account isolation overrides so detached `clowder serve` / desktop
// processes launched from an agent turn never permanently inherit turn state.
func CleanDaemonEnv(env []string) []string {
	if env == nil {
		env = os.Environ()
	}
	fromClowderTurn, fromAntigravityParent := false, false
	for _, kv := range env {
		k, v, ok := strings.Cut(kv, "=")
		if !ok || strings.TrimSpace(v) == "" {
			continue
		}
		switch strings.ToUpper(k) {
		case "CLOWDER_AGENT_ID", "CLOWDER_TOPIC_ID":
			fromClowderTurn = true
		case "ANTIGRAVITY_AGENT", "ANTIGRAVITY_CONVERSATION_ID", "ANTIGRAVITY_TRAJECTORY_ID",
			"ANTIGRAVITY_LS_ADDRESS", "ANTIGRAVITY_GEMINI_DIR", "ANTIGRAVITY_APP_DATA_DIR":
			fromAntigravityParent = true
		}
	}

	out := make([]string, 0, len(env))
	for _, kv := range env {
		k, v, ok := strings.Cut(kv, "=")
		if !ok {
			out = append(out, kv)
			continue
		}
		uk := strings.ToUpper(k)
		if daemonAlwaysStripKeys[uk] ||
			(fromClowderTurn && daemonTurnHostKeys[uk]) ||
			((fromClowderTurn || fromAntigravityParent) && uk == "AGY_CLI_FORCE_FILE_TOKEN_STORAGE") ||
			(daemonAccountProfilePathKeys[uk] && isAccountProfilePath(v)) {
			continue
		}
		if uk == "PATH" {
			out = append(out, k+"="+stripAccountProfilePathEntries(v))
			continue
		}
		out = append(out, kv)
	}
	return out
}

// SanitizeProcessEnvForDaemon applies CleanDaemonEnv to the current process in place.
func SanitizeProcessEnvForDaemon() {
	orig := os.Environ()
	keep := make(map[string]string, len(orig))
	for _, kv := range CleanDaemonEnv(orig) {
		if k, v, ok := strings.Cut(kv, "="); ok {
			keep[strings.ToUpper(k)] = v
		}
	}
	for _, kv := range orig {
		k, v, ok := strings.Cut(kv, "=")
		if !ok {
			continue
		}
		if newVal, exists := keep[strings.ToUpper(k)]; !exists {
			_ = os.Unsetenv(k)
		} else if newVal != v {
			_ = os.Setenv(k, newVal)
		}
	}
}
