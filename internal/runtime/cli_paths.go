package runtime

import (
	"os"
	"path/filepath"
	goruntime "runtime"
	"strings"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
)

// ClaudeConfigDir resolves the active Claude Code configuration directory
// (CLAUDE_CONFIG_DIR or ~/.claude).
func ClaudeConfigDir() string {
	if v := strings.TrimSpace(os.Getenv("CLAUDE_CONFIG_DIR")); v != "" {
		return v
	}
	home := procutil.HostHomeDir()
	if home == "" {
		return ""
	}
	return filepath.Join(home, ".claude")
}

// CodexHomeDir resolves the active Codex home directory (CODEX_HOME or ~/.codex).
func CodexHomeDir() string { return codexHomeDir(os.Getenv) }

func codexHomeDir(getenv func(string) string) string {
	if v := strings.TrimSpace(getenv("CODEX_HOME")); v != "" {
		return v
	}
	home := procutil.HostHomeDir()
	if home == "" {
		return ""
	}
	return filepath.Join(home, ".codex")
}

// AgyTokenPath resolves the plaintext Antigravity OAuth token file path.
func AgyTokenPath() string {
	home := procutil.HostHomeDir()
	if home == "" {
		return ""
	}
	return filepath.Join(home, ".gemini", "antigravity-cli", "antigravity-oauth-token")
}

// GrokHomeDir resolves the active Grok CLI directory (GROK_HOME or ~/.grok).
func GrokHomeDir() string { return grokHomeDir(os.Getenv) }

func grokHomeDir(getenv func(string) string) string {
	if v := strings.TrimSpace(getenv("GROK_HOME")); v != "" {
		return v
	}
	home := procutil.HostHomeDir()
	if home == "" {
		return ""
	}
	return filepath.Join(home, ".grok")
}

// DevinCredPath resolves the active Devin credentials.toml path.
func DevinCredPath() string { return devinCredPath(os.Getenv) }

func devinCredPath(getenv func(string) string) string {
	if goruntime.GOOS == "windows" {
		if app := strings.TrimSpace(getenv("APPDATA")); app != "" {
			return filepath.Join(app, "devin", "credentials.toml")
		}
	}
	if xdg := strings.TrimSpace(getenv("XDG_DATA_HOME")); xdg != "" {
		return filepath.Join(xdg, "devin", "credentials.toml")
	}
	home := procutil.HostHomeDir()
	if home == "" {
		return ""
	}
	return filepath.Join(home, ".local", "share", "devin", "credentials.toml")
}

// KimiHomeDir resolves the active Kimi CLI data directory, supporting both
// modern KIMI_CODE_HOME (~/.kimi-code) and legacy KIMI_SHARE_DIR (~/.kimi).
func KimiHomeDir() string { return kimiHomeDir(os.Getenv) }

func kimiHomeDir(getenv func(string) string) string {
	if v := strings.TrimSpace(getenv("KIMI_CODE_HOME")); v != "" {
		return v
	}
	if v := strings.TrimSpace(getenv("KIMI_SHARE_DIR")); v != "" {
		return v
	}
	home := procutil.HostHomeDir()
	if home == "" {
		return ""
	}
	kimiCodeDir := filepath.Join(home, ".kimi-code")
	kimiLegacyDir := filepath.Join(home, ".kimi")
	if _, ok := ResolveKimiCredential(kimiCodeDir); ok || dirHasAnyFile(kimiCodeDir, "credentials.json", "oauth.json", "auth.json", "config.toml", "region") {
		return kimiCodeDir
	}
	if info, err := os.Stat(kimiCodeDir); err == nil && info.IsDir() {
		return kimiCodeDir
	}
	if _, ok := ResolveKimiCredential(kimiLegacyDir); ok || dirHasAnyFile(kimiLegacyDir, "credentials.json", "oauth.json", "auth.json", "config.toml") {
		return kimiLegacyDir
	}
	return kimiCodeDir
}

// GeminiConfigDir resolves the Gemini CLI `.gemini` directory.
// Official `@google/gemini-cli` treats GEMINI_CLI_HOME as a parent home root
// and stores config/auth under `$GEMINI_CLI_HOME/.gemini/`. For backwards
// compatibility with callers that point GEMINI_CLI_HOME directly at a `.gemini`
// directory or flat test fixture directory, direct `.gemini` paths or flat
// directories containing Gemini files (without a nested `.gemini`) are accepted.
func GeminiConfigDir() string { return geminiConfigDir(os.Getenv) }

func geminiConfigDir(getenv func(string) string) string {
	if v := strings.TrimSpace(getenv("GEMINI_CLI_HOME")); v != "" {
		clean := filepath.Clean(v)
		if filepath.Base(clean) == ".gemini" {
			return clean
		}
		nested := filepath.Join(clean, ".gemini")
		if info, err := os.Stat(nested); err == nil && info.IsDir() {
			return nested
		}
		if dirHasAnyFile(clean, "oauth_creds.json", "google_accounts.json", "settings.json") {
			return clean
		}
		return nested
	}
	home := procutil.HostHomeDir()
	if home == "" {
		return ""
	}
	return filepath.Join(home, ".gemini")
}

// DSHHomeDir resolves the active DeepSeek Harness directory (DSH_HOME or ~/.dsh).
func DSHHomeDir() string {
	if v := strings.TrimSpace(os.Getenv("DSH_HOME")); v != "" {
		return v
	}
	home := procutil.HostHomeDir()
	if home == "" {
		return ""
	}
	return filepath.Join(home, ".dsh")
}

// OpenCodeAuthPath resolves the active OpenCode auth.json path.
func OpenCodeAuthPath() string {
	if xdg := strings.TrimSpace(os.Getenv("XDG_DATA_HOME")); xdg != "" {
		return filepath.Join(xdg, "opencode", "auth.json")
	}
	home := procutil.HostHomeDir()
	if home == "" {
		return ""
	}
	return filepath.Join(home, ".local", "share", "opencode", "auth.json")
}

// PiAgentDir resolves the active Pi coding agent directory (PI_CODING_AGENT_DIR or ~/.pi/agent).
func PiAgentDir() string { return piAgentDir(os.Getenv) }

func piAgentDir(getenv func(string) string) string {
	return envOrHomeSubdir(getenv, "PI_CODING_AGENT_DIR", ".pi", "agent")
}

// CopilotHomeDir resolves the active GitHub Copilot CLI directory (COPILOT_HOME or ~/.copilot).
func CopilotHomeDir() string { return copilotHomeDir(os.Getenv) }

func copilotHomeDir(getenv func(string) string) string {
	return envOrHomeSubdir(getenv, "COPILOT_HOME", ".copilot")
}

// CursorConfigDir resolves the active Cursor CLI configuration directory (CURSOR_CONFIG_DIR or ~/.cursor).
func CursorConfigDir() string { return cursorConfigDir(os.Getenv) }

func cursorConfigDir(getenv func(string) string) string {
	return envOrHomeSubdir(getenv, "CURSOR_CONFIG_DIR", ".cursor")
}

// QwenHomeDir resolves the active Qwen Code configuration directory (QWEN_HOME or ~/.qwen).
func QwenHomeDir() string { return qwenHomeDir(os.Getenv) }

func qwenHomeDir(getenv func(string) string) string {
	return envOrHomeSubdir(getenv, "QWEN_HOME", ".qwen")
}

// CodeBuddyAuthFileName is the native OAuth session file written by CodeBuddy Code CLI
// under CodeBuddyExtension/Data/Public/auth/ inside the OS user data directory.
const CodeBuddyAuthFileName = "Tencent-Cloud.coding-copilot.info"

// CodeBuddyConfigDir resolves the active CodeBuddy Code directory (CODEBUDDY_CONFIG_DIR or ~/.codebuddy).
func CodeBuddyConfigDir() string { return codebuddyConfigDir(os.Getenv) }

func codebuddyConfigDir(getenv func(string) string) string {
	return envOrHomeSubdir(getenv, "CODEBUDDY_CONFIG_DIR", ".codebuddy")
}

// CodeBuddyAuthPath resolves the active host CodeBuddy OAuth session file path.
func CodeBuddyAuthPath() string { return codebuddyAuthPath(nil) }

// CodeBuddyAuthPathForHome returns the CodeBuddy OAuth session file path under home,
// matching CodeBuddy CLI's FilePathServiceImpl layout on macOS, Windows, and Linux.
func CodeBuddyAuthPathForHome(home string) string {
	home = strings.TrimSpace(home)
	if home == "" {
		return ""
	}
	return codeBuddyAuthPathForGOOS(home, goruntime.GOOS)
}

func codebuddyAuthPath(getenv func(string) string) string {
	var home string
	if getenv != nil {
		if goruntime.GOOS == "windows" {
			home = strings.TrimSpace(getenv("USERPROFILE"))
		}
		if home == "" {
			home = strings.TrimSpace(getenv("HOME"))
		}
	}
	if home == "" {
		home = procutil.HostHomeDir()
	}
	return CodeBuddyAuthPathForHome(home)
}

func codeBuddyAuthPathForGOOS(home, goos string) string {
	switch goos {
	case "darwin":
		return filepath.Join(home, "Library", "Application Support", "CodeBuddyExtension", "Data", "Public", "auth", CodeBuddyAuthFileName)
	case "windows":
		return filepath.Join(home, "AppData", "Local", "CodeBuddyExtension", "Data", "Public", "auth", CodeBuddyAuthFileName)
	default:
		return filepath.Join(home, ".local", "share", "CodeBuddyExtension", "Data", "Public", "auth", CodeBuddyAuthFileName)
	}
}

// TraeHomeDir resolves the active TRAE shared configuration directory (TRAE_HOME, TRAEX_HOME, or ~/.trae).
func TraeHomeDir() string { return traeHomeDir(os.Getenv) }

func traeHomeDir(getenv func(string) string) string {
	if getenv != nil {
		if v := strings.TrimSpace(getenv("TRAE_HOME")); v != "" {
			return v
		}
		if v := strings.TrimSpace(getenv("TRAEX_HOME")); v != "" {
			return v
		}
	}
	return envOrHomeSubdir(nil, "", ".trae")
}

// TraeCLIHomeDir resolves the active TRAE CLI private runtime directory (TRAECLI_HOME or $TRAE_HOME/cli).
func TraeCLIHomeDir() string { return traeCLIHomeDir(os.Getenv) }

func traeCLIHomeDir(getenv func(string) string) string {
	if getenv != nil {
		if v := strings.TrimSpace(getenv("TRAECLI_HOME")); v != "" {
			return v
		}
	}
	base := traeHomeDir(getenv)
	if base == "" {
		return ""
	}
	return filepath.Join(base, "cli")
}

// CodeArtsConfigDir resolves the active Huawei Cloud CodeArts CLI directory
// (KERNEL_CONFIG_DIR or ~/.codeartsdoer).
func CodeArtsConfigDir() string { return codeartsConfigDir(os.Getenv) }

func codeartsConfigDir(getenv func(string) string) string {
	return envOrHomeSubdir(getenv, "KERNEL_CONFIG_DIR", ".codeartsdoer")
}

func envOrHomeSubdir(getenv func(string) string, envKey string, elems ...string) string {
	if envKey != "" && getenv != nil {
		if v := strings.TrimSpace(getenv(envKey)); v != "" {
			return v
		}
	}
	home := procutil.HostHomeDir()
	if home == "" {
		return ""
	}
	parts := append([]string{home}, elems...)
	return filepath.Join(parts...)
}

func dirHasAnyFile(dir string, names ...string) bool {
	if dir == "" {
		return false
	}
	for _, n := range names {
		if info, err := os.Stat(filepath.Join(dir, n)); err == nil && !info.IsDir() {
			return true
		}
	}
	return false
}
