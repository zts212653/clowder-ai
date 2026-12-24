package procutil

import (
	"os"
	"strings"
)

// WithNonInteractiveProbeEnv requests silent operation for background queries.
func WithNonInteractiveProbeEnv(env []string) []string {
	if env == nil {
		env = os.Environ()
	}
	env = SetEnv(env, "NO_BROWSER", "1")
	env = SetEnv(env, "CI", "1")
	return SetEnv(env, "BROWSER", "")
}

// SetEnv returns a copy of env with any existing entries matching key
// (case-insensitively, so Windows env keys are deduplicated safely) replaced by
// a single "key=value" entry.
func SetEnv(env []string, key, value string) []string {
	out := make([]string, 0, len(env)+1)
	replaced := false
	for _, kv := range env {
		k, _, ok := strings.Cut(kv, "=")
		if ok && strings.EqualFold(k, key) {
			if !replaced {
				out = append(out, key+"="+value)
				replaced = true
			}
			continue
		}
		out = append(out, kv)
	}
	if !replaced {
		out = append(out, key+"="+value)
	}
	return out
}

// WithNonInteractiveGitEnv disables interactive Git terminal prompts and
// Git Credential Manager (GCM) GUI dialogs in background child processes.
func WithNonInteractiveGitEnv(env []string) []string {
	out := SetEnv(env, "GIT_TERMINAL_PROMPT", "0")
	return SetEnv(out, "GCM_INTERACTIVE", "never")
}

// NonInteractiveGitArgs prefixes git subcommand arguments with config flags
// that disable interactive credential helpers (such as GCM on Windows).
func NonInteractiveGitArgs(args ...string) []string {
	out := make([]string, 0, 2+len(args))
	out = append(out, "-c", "credential.interactive=false")
	return append(out, args...)
}
