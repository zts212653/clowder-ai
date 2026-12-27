//go:build windows

package runtime

import (
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strings"

	"golang.org/x/sys/windows/registry"
)

var winCodexRegCache winTTLCache[string]

func platformCodexDesktopBinary(root string) (string, bool) {
	bin := filepath.Join(root, "app", "resources", "codex.exe")
	if root != "" && !isCodexPrimaryRuntimeDir(root) && isExecutableFile(bin) {
		return bin, true
	}
	if !pathIncludesSystemDirs(os.Getenv("PATH")) {
		return "", false
	}
	found := winCodexRegCache.get(winDesktopRegistryCacheTTL, readWindowsCodexAppModelBinary)
	if found != "" && !isExecutableFile(found) {
		winCodexRegCache.reset()
		found = winCodexRegCache.get(winDesktopRegistryCacheTTL, readWindowsCodexAppModelBinary)
	}
	return found, found != ""
}

func readWindowsCodexAppModelBinary() string {
	parent, err := registry.OpenKey(registry.CURRENT_USER, `Software\Classes\Local Settings\Software\Microsoft\Windows\CurrentVersion\AppModel\Repository\Packages`, registry.ENUMERATE_SUB_KEYS)
	if err != nil {
		return ""
	}
	defer parent.Close()
	names, err := parent.ReadSubKeyNames(-1)
	if err != nil {
		return ""
	}
	best, bestVer := "", [4]int{}
	for _, name := range names {
		var ver [4]int
		if n, _ := fmt.Sscanf(name, "OpenAI.Codex_%d.%d.%d.%d", &ver[0], &ver[1], &ver[2], &ver[3]); n == 4 {
			if bin, ok := windowsCodexPackageBinary(parent, name); ok && (best == "" || slices.Compare(ver[:], bestVer[:]) > 0) {
				best, bestVer = bin, ver
			}
		}
	}
	return best
}

func windowsCodexPackageBinary(parent registry.Key, name string) (string, bool) {
	key, err := registry.OpenKey(parent, name, registry.QUERY_VALUE)
	if err != nil {
		return "", false
	}
	defer key.Close()
	root, _, err := key.GetStringValue("PackageRootFolder")
	if err != nil || strings.TrimSpace(root) == "" {
		return "", false
	}
	bin := filepath.Join(root, "app", "resources", "codex.exe")
	return bin, isExecutableFile(bin)
}
