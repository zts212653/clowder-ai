//go:build windows

package runtime

import (
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
	"golang.org/x/sys/windows/registry"
)

const winDesktopRegistryCacheTTL = 30 * time.Second

type winTTLCache[T any] struct {
	mu       sync.Mutex
	loadedAt time.Time
	val      T
}

func (c *winTTLCache[T]) get(ttl time.Duration, load func() T) T {
	c.mu.Lock()
	if !c.loadedAt.IsZero() && time.Since(c.loadedAt) < ttl {
		v := c.val
		c.mu.Unlock()
		return v
	}
	c.mu.Unlock()

	v := load()
	c.mu.Lock()
	c.val = v
	c.loadedAt = time.Now()
	c.mu.Unlock()
	return v
}

func (c *winTTLCache[T]) reset() {
	c.mu.Lock()
	c.loadedAt = time.Time{}
	var zero T
	c.val = zero
	c.mu.Unlock()
}

var (
	winRegPathMu     sync.Mutex
	winRegPathLoaded bool
	winRegPathCache  []string
)

// platformExtraPATHDirs returns directories from the live Windows User and Machine
// registry Path values (plus NVM_SYMLINK / NVM_HOME / PNPM_HOME / VOLTA_HOME / FNM_DIR / BUN_INSTALL),
// so GUI launches and stale Explorer sessions immediately see newly installed CLIs without rebooting.
func platformExtraPATHDirs() []string {
	if !pathIncludesSystemDirs(os.Getenv("PATH")) {
		return nil
	}
	winRegPathMu.Lock()
	if winRegPathLoaded {
		out := append([]string(nil), winRegPathCache...)
		winRegPathMu.Unlock()
		return out
	}
	winRegPathMu.Unlock()

	dirs := readWindowsRegistryPATHDirs()

	winRegPathMu.Lock()
	winRegPathCache = dirs
	winRegPathLoaded = true
	winRegPathMu.Unlock()
	return append([]string(nil), dirs...)
}

func resetPlatformPATHCache() {
	winRegPathMu.Lock()
	winRegPathLoaded = false
	winRegPathCache = nil
	winRegPathMu.Unlock()
	winDSHRegCache.reset()
	winCodexRegCache.reset()
}

func readWindowsRegistryPATHDirs() []string {
	extraEnv := map[string]string{}
	readRegStr := func(root registry.Key, subkey, name string) string {
		k, err := registry.OpenKey(root, subkey, registry.QUERY_VALUE)
		if err != nil {
			return ""
		}
		defer k.Close()
		val, _, err := k.GetStringValue(name)
		if err != nil {
			return ""
		}
		return strings.TrimSpace(val)
	}

	const (
		userSubkey    = `Environment`
		machineSubkey = `SYSTEM\CurrentControlSet\Control\Session Manager\Environment`
	)

	// Collect auxiliary version-manager env vars from User/Machine registry first so %NVM_SYMLINK% etc. expand.
	for _, varName := range []string{"NVM_HOME", "NVM_SYMLINK", "PNPM_HOME", "VOLTA_HOME", "FNM_DIR", "BUN_INSTALL", "NPM_CONFIG_PREFIX"} {
		if v := readRegStr(registry.LOCAL_MACHINE, machineSubkey, varName); v != "" {
			extraEnv[strings.ToUpper(varName)] = v
		}
		if v := readRegStr(registry.CURRENT_USER, userSubkey, varName); v != "" {
			extraEnv[strings.ToUpper(varName)] = v
		}
	}

	var rawDirs []string
	appendPathList := func(raw string) {
		raw = strings.TrimSpace(raw)
		if raw == "" {
			return
		}
		for _, seg := range filepath.SplitList(raw) {
			seg = strings.Trim(strings.TrimSpace(seg), `"`)
			if seg == "" {
				continue
			}
			expanded := expandWindowsEnvVars(seg, extraEnv)
			if expanded != "" {
				rawDirs = append(rawDirs, expanded)
			}
		}
	}

	// User Path takes precedence over Machine Path (matching Windows shell resolution).
	appendPathList(readRegStr(registry.CURRENT_USER, userSubkey, "Path"))
	appendPathList(readRegStr(registry.LOCAL_MACHINE, machineSubkey, "Path"))

	if sym := expandWindowsEnvVars(extraEnv["NVM_SYMLINK"], extraEnv); sym != "" {
		rawDirs = append(rawDirs, sym)
	}
	if nvmHome := expandWindowsEnvVars(extraEnv["NVM_HOME"], extraEnv); nvmHome != "" {
		rawDirs = append(rawDirs, scanVersionSubdirs(nvmHome, "")...)
	}
	if pnpmHome := expandWindowsEnvVars(extraEnv["PNPM_HOME"], extraEnv); pnpmHome != "" {
		rawDirs = append(rawDirs, pnpmHome)
	}
	if voltaHome := expandWindowsEnvVars(extraEnv["VOLTA_HOME"], extraEnv); voltaHome != "" {
		rawDirs = append(rawDirs, filepath.Join(voltaHome, "bin"))
	}
	if fnmDir := expandWindowsEnvVars(extraEnv["FNM_DIR"], extraEnv); fnmDir != "" {
		rawDirs = append(rawDirs, filepath.Join(fnmDir, "aliases", "default"))
		rawDirs = append(rawDirs, scanVersionSubdirs(filepath.Join(fnmDir, "node-versions"), "installation")...)
	}
	if bunInstall := expandWindowsEnvVars(extraEnv["BUN_INSTALL"], extraEnv); bunInstall != "" {
		rawDirs = append(rawDirs, filepath.Join(bunInstall, "bin"))
	}
	if npmPrefix := expandWindowsEnvVars(extraEnv["NPM_CONFIG_PREFIX"], extraEnv); npmPrefix != "" {
		rawDirs = append(rawDirs, npmPrefix, filepath.Join(npmPrefix, "bin"))
	}

	seen := map[string]bool{}
	out := make([]string, 0, len(rawDirs))
	for _, d := range rawDirs {
		clean := filepath.Clean(strings.TrimSpace(d))
		if clean == "" || clean == "." {
			continue
		}
		key := procutil.PathKey(clean)
		if seen[key] {
			continue
		}
		seen[key] = true
		out = append(out, clean)
	}
	return out
}

func expandWindowsEnvVars(s string, extra map[string]string) string {
	s = strings.TrimSpace(s)
	if !strings.Contains(s, "%") {
		return s
	}
	envMap := map[string]string{}
	for _, kv := range os.Environ() {
		if k, v, ok := strings.Cut(kv, "="); ok {
			envMap[strings.ToUpper(k)] = v
		}
	}
	for k, v := range extra {
		if strings.TrimSpace(v) != "" {
			envMap[strings.ToUpper(k)] = v
		}
	}

	var b strings.Builder
	for i := 0; i < len(s); {
		if s[i] == '%' {
			end := strings.IndexByte(s[i+1:], '%')
			if end > 0 {
				varName := strings.ToUpper(s[i+1 : i+1+end])
				if val, ok := envMap[varName]; ok && val != "" {
					b.WriteString(val)
					i += end + 2
					continue
				}
			}
		}
		b.WriteByte(s[i])
		i++
	}
	return strings.TrimSpace(b.String())
}
