//go:build !windows

package runtime

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
)

var (
	unixShellPathMu     sync.Mutex
	unixShellPathLoaded bool
	unixShellPathCache  []string
)

const shellPathMarker = "__CLOWDER_PATH__"

// platformExtraPATHDirs probes the user's login shell PATH once (cached, bounded timeout)
// so macOS .app / Linux daemon launches inherit PATH entries configured in ~/.zprofile,
// ~/.zshrc, ~/.bash_profile, or ~/.bashrc (fnm, mise, nvm, conda, custom npm prefix, etc.).
func platformExtraPATHDirs() []string {
	if !pathIncludesSystemDirs(os.Getenv("PATH")) {
		return nil
	}
	unixShellPathMu.Lock()
	if unixShellPathLoaded {
		out := append([]string(nil), unixShellPathCache...)
		unixShellPathMu.Unlock()
		return out
	}
	unixShellPathMu.Unlock()

	dirs := probeUnixLoginShellPATH()

	unixShellPathMu.Lock()
	unixShellPathCache = dirs
	unixShellPathLoaded = true
	unixShellPathMu.Unlock()
	return append([]string(nil), dirs...)
}

func resetPlatformPATHCache() {
	unixShellPathMu.Lock()
	unixShellPathLoaded = false
	unixShellPathCache = nil
	unixShellPathMu.Unlock()
}

func probeUnixLoginShellPATH() []string {
	shell := strings.TrimSpace(os.Getenv("SHELL"))
	if shell == "" || !isExecutableFile(shell) {
		for _, cand := range []string{"/bin/zsh", "/bin/bash", "/bin/sh"} {
			if isExecutableFile(cand) {
				shell = cand
				break
			}
		}
	}
	if shell == "" {
		return nil
	}

	base := strings.ToLower(filepath.Base(shell))
	var script string
	switch base {
	case "zsh":
		// Login shell reads ~/.zprofile; explicitly source ~/.zshrc quietly so fnm/mise/nvm/npm PATH exports are captured.
		script = `if [ -r "$HOME/.zshrc" ]; then source "$HOME/.zshrc" >/dev/null 2>&1 || true; fi; printf '%s%s%s' "` + shellPathMarker + `" "$PATH" "` + shellPathMarker + `"`
	case "bash":
		script = `if [ -r "$HOME/.bashrc" ]; then source "$HOME/.bashrc" >/dev/null 2>&1 || true; fi; printf '%s%s%s' "` + shellPathMarker + `" "$PATH" "` + shellPathMarker + `"`
	case "fish":
		script = `printf '%s%s%s' '` + shellPathMarker + `' (string join ':' $PATH) '` + shellPathMarker + `'`
	default:
		script = `printf '%s%s%s' "` + shellPathMarker + `" "$PATH" "` + shellPathMarker + `"`
	}

	ctx, cancel := context.WithTimeout(context.Background(), 1500*time.Millisecond)
	defer cancel()

	cmd := procutil.CommandContext(ctx, shell, "-lc", script)
	cmd.Stdin = nil
	cmd.Env = append(os.Environ(), "TERM=dumb", "CI=1")
	out, err := cmd.Output()
	if err != nil && len(out) == 0 {
		return nil
	}
	raw := extractMarkedShellPATH(string(out))
	if raw == "" {
		return nil
	}
	return splitUniqueDirs(raw)
}

func extractMarkedShellPATH(output string) string {
	start := strings.Index(output, shellPathMarker)
	if start < 0 {
		return ""
	}
	rest := output[start+len(shellPathMarker):]
	end := strings.Index(rest, shellPathMarker)
	if end < 0 {
		return ""
	}
	return strings.TrimSpace(rest[:end])
}

func splitUniqueDirs(pathList string) []string {
	seen := map[string]bool{}
	var out []string
	for _, seg := range filepath.SplitList(pathList) {
		seg = strings.TrimSpace(seg)
		if seg == "" {
			continue
		}
		clean := filepath.Clean(seg)
		key := procutil.PathKey(clean)
		if seen[key] {
			continue
		}
		seen[key] = true
		out = append(out, clean)
	}
	return out
}
