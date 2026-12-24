package runtime

import (
	"context"
	"os"
	"path/filepath"
	"strings"

	"gopkg.in/yaml.v3"
)

// ExtractDSHAPIKeyFromCredentialsYAML extracts a non-empty DEEPSEEK_API_KEY from
// DSH's `.credentials.yaml` (`version: 1` nested `refs:` block or pre-release flat layout).
// Browser session / platform grant tokens under `records:` do NOT satisfy DSH's
// `deepseek-official` route and are intentionally ignored.
func ExtractDSHAPIKeyFromCredentialsYAML(raw []byte) string {
	lines := strings.Split(string(raw), "\n")
	inRefs := false
	refsIndent := -1
	for _, rawLine := range lines {
		trimmed := strings.TrimSpace(rawLine)
		if trimmed == "" || strings.HasPrefix(trimmed, "#") {
			continue
		}
		indent := len(rawLine) - len(strings.TrimLeft(rawLine, " \t"))
		if inRefs {
			if indent <= refsIndent {
				inRefs = false
			} else if k, v, ok := strings.Cut(trimmed, ":"); ok && strings.TrimSpace(k) == "DEEPSEEK_API_KEY" {
				if val := unquoteYAMLValue(v); val != "" {
					return val
				}
			}
		}
		if indent == 0 {
			if k, v, ok := strings.Cut(trimmed, ":"); ok {
				key := strings.TrimSpace(k)
				if key == "refs" && strings.TrimSpace(stripYAMLComment(v)) == "" {
					inRefs = true
					refsIndent = indent
					continue
				}
				// Support pre-release flat `.credentials.yaml` layout.
				if key == "DEEPSEEK_API_KEY" {
					if val := unquoteYAMLValue(v); val != "" {
						return val
					}
				}
			}
		}
	}
	return ""
}

func stripYAMLComment(v string) string {
	v = strings.TrimSpace(v)
	if v == "" {
		return ""
	}
	if v[0] == '"' || v[0] == '\'' {
		quote := v[0]
		for i := 1; i < len(v); i++ {
			if v[i] == quote && (quote == '\'' || v[i-1] != '\\') {
				return v[:i+1]
			}
		}
		return v
	}
	if idx := strings.Index(v, " #"); idx >= 0 {
		return strings.TrimSpace(v[:idx])
	}
	return v
}

func unquoteYAMLValue(v string) string {
	s := strings.TrimSpace(stripYAMLComment(v))
	if s == "" || s == "null" || s == "~" || s == `""` || s == "''" {
		return ""
	}
	if len(s) >= 2 && ((s[0] == '"' && s[len(s)-1] == '"') || (s[0] == '\'' && s[len(s)-1] == '\'')) {
		s = s[1 : len(s)-1]
	}
	return strings.TrimSpace(s)
}

// HasDSHDesktopAccountGrant reports whether DSH's `.credentials.yaml` contains a
// non-empty `deepseek-account-platform/*` (excluding anonymous `device`) login
// grant token written by DeepSeek Harness Desktop / `dsh` account sign-in.
// Local web `client-connection/browser-session` secrets and device IDs do not count.
func HasDSHDesktopAccountGrant(raw []byte) bool {
	var creds map[string]any
	return yaml.Unmarshal(raw, &creds) == nil && hasDSHGrant(creds)
}
func hasDSHGrant(creds map[string]any) bool {
	for key, record := range dshMap(creds["records"]) {
		id, ok := strings.CutPrefix(key, "deepseek-account-platform/")
		if ok && id != "" && id != "device" && dshText(dshMap(dshMap(record)["payload"])["token"]) != "" {
			return true
		}
	}
	return false
}

func resolveDSHHomeDir(env map[string]string) string {
	if env != nil {
		if d := strings.TrimSpace(env["DSH_HOME"]); d != "" {
			return d
		}
	}
	if d := strings.TrimSpace(os.Getenv("DSH_HOME")); d != "" {
		return d
	}
	home, err := os.UserHomeDir()
	if err != nil || home == "" {
		return ""
	}
	return filepath.Join(home, ".dsh")
}

func checkDeepSeekAuth(_ context.Context, _ string) AuthStatus {
	routes := loadDSHRoutes(nil, nil)
	if routes.official {
		return AuthStatus{State: AuthStateLoggedIn, Account: "DEEPSEEK_API_KEY"}
	}
	if resolveDSHHomeDir(nil) == "" {
		return AuthStatus{State: AuthStateUnknown}
	}
	if routes.account {
		return AuthStatus{State: AuthStateLoggedIn, Account: "DeepSeek 账号"}
	}
	if len(routes.names) > 0 {
		return AuthStatus{State: AuthStateLoggedIn, Account: routes.label()}
	}
	return AuthStatus{State: AuthStateLoggedOut, Detail: "请配置本机模型、API 服务商或 DeepSeek 账号"}
}
