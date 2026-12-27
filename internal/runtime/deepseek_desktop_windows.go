//go:build windows

package runtime

import (
	"os"
	"path/filepath"
	"strings"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
	"golang.org/x/sys/windows/registry"
)

var winDSHRegCache winTTLCache[[]string]

func platformDSHDesktopRoots() []string {
	var roots []string
	seen := map[string]bool{}
	add := func(dir string) {
		dir = strings.Trim(strings.TrimSpace(dir), `"`)
		if dir == "" {
			return
		}
		clean := filepath.Clean(dir)
		key := procutil.PathKey(clean)
		if seen[key] {
			return
		}
		seen[key] = true
		roots = append(roots, clean)
	}

	if pathIncludesSystemDirs(os.Getenv("PATH")) {
		for _, dir := range winDSHRegCache.get(winDesktopRegistryCacheTTL, readWindowsDSHDesktopRegistryRoots) {
			add(dir)
		}
	}
	if local := strings.TrimSpace(os.Getenv("LOCALAPPDATA")); local != "" {
		add(filepath.Join(local, "Programs", "DeepSeek Harness"))
		add(filepath.Join(local, "DeepSeek Harness"))
	} else if home, err := os.UserHomeDir(); err == nil && home != "" {
		add(filepath.Join(home, "AppData", "Local", "Programs", "DeepSeek Harness"))
		add(filepath.Join(home, "AppData", "Local", "DeepSeek Harness"))
	}
	if pathIncludesSystemDirs(os.Getenv("PATH")) {
		if pf := strings.TrimSpace(os.Getenv("ProgramFiles")); pf != "" {
			add(filepath.Join(pf, "DeepSeek Harness"))
		} else {
			add(`C:\Program Files\DeepSeek Harness`)
		}
	}
	return roots
}

func readWindowsDSHDesktopRegistryRoots() []string {
	type regRoot struct {
		hive   registry.Key
		subkey string
	}
	hives := []regRoot{
		{registry.CURRENT_USER, `Software\Microsoft\Windows\CurrentVersion\Uninstall`},
		{registry.LOCAL_MACHINE, `Software\Microsoft\Windows\CurrentVersion\Uninstall`},
		{registry.LOCAL_MACHINE, `Software\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall`},
	}
	var out []string
	for _, h := range hives {
		parent, err := registry.OpenKey(h.hive, h.subkey, registry.ENUMERATE_SUB_KEYS)
		if err != nil {
			continue
		}
		names, err := parent.ReadSubKeyNames(-1)
		parent.Close()
		if err != nil {
			continue
		}
		for _, name := range names {
			k, err := registry.OpenKey(h.hive, h.subkey+`\`+name, registry.QUERY_VALUE)
			if err != nil {
				continue
			}
			displayName, _, err := k.GetStringValue("DisplayName")
			if err != nil || !strings.EqualFold(strings.TrimSpace(displayName), "DeepSeek Harness") {
				k.Close()
				continue
			}
			loc, _, _ := k.GetStringValue("InstallLocation")
			if strings.TrimSpace(loc) == "" {
				if uninstallStr, _, uerr := k.GetStringValue("UninstallString"); uerr == nil {
					loc = extractInstallDirFromCommand(uninstallStr)
				}
			}
			if strings.TrimSpace(loc) == "" {
				if iconStr, _, ierr := k.GetStringValue("DisplayIcon"); ierr == nil {
					loc = extractInstallDirFromCommand(iconStr)
				}
			}
			k.Close()
			if expanded := expandWindowsEnvVars(loc, nil); expanded != "" {
				out = append(out, expanded)
			}
		}
	}
	return out
}

func extractInstallDirFromCommand(raw string) string {
	s := strings.TrimSpace(raw)
	if s == "" {
		return ""
	}
	var exe string
	if strings.HasPrefix(s, `"`) {
		if end := strings.Index(s[1:], `"`); end > 0 {
			exe = s[1 : 1+end]
		}
	} else {
		if idx := strings.IndexAny(s, " ,"); idx > 0 {
			exe = s[:idx]
		} else {
			exe = s
		}
	}
	exe = strings.TrimSpace(exe)
	if exe == "" {
		return ""
	}
	return filepath.Dir(exe)
}
