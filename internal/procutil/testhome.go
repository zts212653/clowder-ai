package procutil

import (
	"os"
	"path/filepath"
)

// IsolateTestHome redirects host home, XDG, Windows profile, and CLI config
// override environment variables to a dedicated temporary directory for the
// duration of a package's TestMain. This prevents unit tests from walking the
// developer's real ~/.clowder-l, ~/.claude, ~/.gemini, ~/.codex, etc. — keeping
// tests deterministic and preventing bloated/invalidated go-test cache logs.
func IsolateTestHome() func() {
	home, err := os.MkdirTemp("", "clowder-test-home-*")
	if err != nil {
		panic("procutil.IsolateTestHome: " + err.Error())
	}

	setVars := [][2]string{
		{"HOME", home},
		{"USERPROFILE", home},
		{"APPDATA", filepath.Join(home, "AppData", "Roaming")},
		{"LOCALAPPDATA", filepath.Join(home, "AppData", "Local")},
		{"XDG_CONFIG_HOME", filepath.Join(home, ".config")},
		{"XDG_CACHE_HOME", filepath.Join(home, ".cache")},
		{"XDG_DATA_HOME", filepath.Join(home, ".local", "share")},
		{"XDG_STATE_HOME", filepath.Join(home, ".local", "state")},
	}
	clearVars := []string{
		"CLAUDE_CONFIG_DIR",
		"CODEX_HOME",
		"CODEX_DESKTOP_ROOT",
		"GEMINI_CLI_HOME",
		"DSH_HOME",
		"DSH_DESKTOP_ROOT",
		"GROK_HOME",
		"GROK_BIN_DIR",
		"KIMI_CODE_HOME",
		"KIMI_SHARE_DIR",
		"KIMI_INSTALL_DIR",
		"PI_CODING_AGENT_DIR",
		"OPENCODE_CONFIG_DIR",
		"PNPM_HOME",
		"NPM_CONFIG_PREFIX",
		"npm_config_cache",
		"NVM_DIR",
		"NVM_HOME",
		"NVM_SYMLINK",
		"FNM_DIR",
	}

	type savedEnv struct {
		key string
		val string
		ok  bool
	}
	saved := make([]savedEnv, 0, len(setVars)+len(clearVars))

	for _, kv := range setVars {
		val, ok := os.LookupEnv(kv[0])
		saved = append(saved, savedEnv{key: kv[0], val: val, ok: ok})
		_ = os.Setenv(kv[0], kv[1])
	}
	for _, k := range clearVars {
		val, ok := os.LookupEnv(k)
		saved = append(saved, savedEnv{key: k, val: val, ok: ok})
		_ = os.Unsetenv(k)
	}

	return func() {
		for _, s := range saved {
			if s.ok {
				_ = os.Setenv(s.key, s.val)
			} else {
				_ = os.Unsetenv(s.key)
			}
		}
		_ = RemoveAll(home)
	}
}

// IsolateTestHomeUnless skips IsolateTestHome when any helperEnv is "1".
// Subprocess test helpers that os.Exit before m.Run finishes must skip
// isolation so they do not leak clowder-test-home-* directories on every run.
func IsolateTestHomeUnless(helperEnv ...string) func() {
	for _, key := range helperEnv {
		if os.Getenv(key) == "1" {
			return func() {}
		}
	}
	return IsolateTestHome()
}
