package procutil

import (
	"os"
	"path/filepath"
	"strings"
)

func testHomeSetVars(home string) [][2]string {
	return [][2]string{
		{"HOME", home},
		{"USERPROFILE", home},
		{"APPDATA", filepath.Join(home, "AppData", "Roaming")},
		{"LOCALAPPDATA", filepath.Join(home, "AppData", "Local")},
		{"XDG_CONFIG_HOME", filepath.Join(home, ".config")},
		{"XDG_CACHE_HOME", filepath.Join(home, ".cache")},
		{"XDG_DATA_HOME", filepath.Join(home, ".local", "share")},
		{"XDG_STATE_HOME", filepath.Join(home, ".local", "state")},
	}
}

var testHomeClearVars = []string{
	"CLAUDE_CONFIG_DIR", "CODEX_HOME", "CODEX_DESKTOP_ROOT", "GEMINI_CLI_HOME",
	"DSH_HOME", "DSH_DESKTOP_ROOT", "GROK_HOME", "GROK_BIN_DIR",
	"KIMI_CODE_HOME", "KIMI_SHARE_DIR", "KIMI_INSTALL_DIR",
	"PI_CODING_AGENT_DIR", "OPENCODE_CONFIG_DIR", "OPENCODE_DB",
	"COPILOT_HOME", "CURSOR_CONFIG_DIR", "QWEN_HOME", "CODEBUDDY_CONFIG_DIR",
	"TRAE_HOME", "TRAEX_HOME", "TRAECLI_HOME", "KERNEL_CONFIG_DIR",
	"PNPM_HOME", "NPM_CONFIG_PREFIX", "npm_config_cache",
	"NVM_DIR", "NVM_HOME", "NVM_SYMLINK", "FNM_DIR",
}

// isolatedTestEnvAllowKeys lists the minimal cross-platform OS runtime variables
// retained for isolated test subprocesses; all user home, PATH, Clowder, and
// CLI/provider config variables are excluded by default.
var isolatedTestEnvAllowKeys = upperKeySet(
	"TMPDIR", "TEMP", "TMP",
	"LANG", "LC_ALL", "TZ",
	"SYSTEMROOT", "WINDIR", "COMSPEC", "PATHEXT", "OS",
	"SYSTEMDRIVE", "NUMBER_OF_PROCESSORS", "PROCESSOR_ARCHITECTURE",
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

	setVars := testHomeSetVars(home)
	clearVars := testHomeClearVars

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

// IsolatedTestEnv returns a minimal subprocess environment keeping only core OS
// runtime variables from baseEnv (defaulting to os.Environ()), with home/XDG/Windows
// profile dirs redirected to homeDir and PATH replaced with binDir so spawned test
// binaries cannot read or mutate host CLI configs, credentials, or binaries.
func IsolatedTestEnv(baseEnv []string, homeDir, binDir string, extra ...string) []string {
	if baseEnv == nil {
		baseEnv = os.Environ()
	}
	extraKeys := make(map[string]bool, len(extra))
	for _, kv := range extra {
		if k, _, ok := strings.Cut(kv, "="); ok && k != "" {
			extraKeys[strings.ToUpper(k)] = true
		}
	}

	out := make([]string, 0, len(isolatedTestEnvAllowKeys)+len(extra)+10)
	seen := make(map[string]bool, len(isolatedTestEnvAllowKeys))
	for _, kv := range baseEnv {
		k, _, ok := strings.Cut(kv, "=")
		if !ok {
			continue
		}
		uk := strings.ToUpper(k)
		if !isolatedTestEnvAllowKeys[uk] || extraKeys[uk] || seen[uk] {
			continue
		}
		seen[uk] = true
		out = append(out, kv)
	}
	if homeDir != "" {
		for _, kv := range testHomeSetVars(homeDir) {
			if !extraKeys[strings.ToUpper(kv[0])] {
				out = append(out, kv[0]+"="+kv[1])
			}
		}
	}
	if binDir != "" && !extraKeys["PATH"] {
		out = append(out, "PATH="+binDir)
	}
	return append(out, extra...)
}

// IsolateTestHomeWith redirects home, XDG, Windows profile, and all CLI config
// override environment variables to home using the caller-provided setter
// (typically t.Setenv in per-test helpers), sharing the single source of truth
// with IsolateTestHome.
func IsolateTestHomeWith(home string, setenv func(key, value string)) string {
	for _, kv := range testHomeSetVars(home) {
		setenv(kv[0], kv[1])
	}
	for _, k := range testHomeClearVars {
		setenv(k, "")
	}
	return home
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
