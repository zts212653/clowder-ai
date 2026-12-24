package plugins

import (
	"strconv"
	"strings"
)

func selectBestInstalledPlugin(dirID string, cand *scannedPluginCandidates, reg RegistryFile, builtins map[string]bool) *loadedPlugin {
	var bestBundled *loadedPlugin
	for _, p := range cand.bundledPaths {
		cur := loadSingleInstalledPlugin(dirID, p, true, reg, builtins)
		if bestBundled == nil {
			bestBundled = cur
			continue
		}
		if bestBundled.Err != "" && cur.Err == "" {
			bestBundled = cur
			continue
		}
		if bestBundled.Err == "" && cur.Err == "" {
			if cmp, ok := comparePluginSemver(cur.Manifest.Version, bestBundled.Manifest.Version); ok && cmp > 0 {
				bestBundled = cur
			}
		}
	}
	if cand.userPath == "" {
		return bestBundled
	}
	userLP := loadSingleInstalledPlugin(dirID, cand.userPath, false, reg, builtins)
	if bestBundled == nil {
		return userLP
	}
	if preferBundledOverUser(bestBundled, userLP) {
		return bestBundled
	}
	return userLP
}

// preferBundledOverUser ensures a newer pre-installed plugin shipped with an app upgrade
// is not permanently shadowed by an older user-installed copy in `<dataDir>/plugins`.
// Equal or newer user versions (as well as non-semver local dev overrides) still win.
func preferBundledOverUser(bundled, user *loadedPlugin) bool {
	if bundled == nil || user == nil || bundled.Err != "" || user.Err != "" {
		return false
	}
	cmp, ok := comparePluginSemver(bundled.Manifest.Version, user.Manifest.Version)
	return ok && cmp > 0
}

type pluginSemver struct {
	nums [3]int
	pre  string
}

func parsePluginSemver(raw string) (pluginSemver, bool) {
	s := strings.TrimPrefix(strings.TrimPrefix(strings.TrimSpace(raw), "v"), "V")
	if i := strings.IndexByte(s, '+'); i >= 0 {
		s = s[:i]
	}
	var pre string
	if i := strings.IndexByte(s, '-'); i >= 0 {
		pre, s = s[i+1:], s[:i]
	}
	parts := strings.Split(s, ".")
	if len(parts) < 2 || len(parts) > 3 {
		return pluginSemver{}, false
	}
	var sv pluginSemver
	sv.pre = pre
	for i, p := range parts {
		n, ok := parsePluginNonNegInt(p)
		if !ok {
			return pluginSemver{}, false
		}
		sv.nums[i] = n
	}
	return sv, true
}

func comparePluginSemver(a, b string) (int, bool) {
	sa, okA := parsePluginSemver(a)
	sb, okB := parsePluginSemver(b)
	if !okA || !okB {
		return 0, false
	}
	for i := 0; i < 3; i++ {
		if sa.nums[i] != sb.nums[i] {
			if sa.nums[i] < sb.nums[i] {
				return -1, true
			}
			return 1, true
		}
	}
	if sa.pre == sb.pre {
		return 0, true
	}
	if sa.pre == "" {
		return 1, true
	}
	if sb.pre == "" {
		return -1, true
	}
	pa, pb := strings.Split(sa.pre, "."), strings.Split(sb.pre, ".")
	for i := 0; i < len(pa) && i < len(pb); i++ {
		if pa[i] == pb[i] {
			continue
		}
		na, aNum := parsePluginNonNegInt(pa[i])
		nb, bNum := parsePluginNonNegInt(pb[i])
		if aNum && bNum {
			if na < nb {
				return -1, true
			}
			return 1, true
		}
		if aNum != bNum {
			if aNum {
				return -1, true
			}
			return 1, true
		}
		if pa[i] < pb[i] {
			return -1, true
		}
		return 1, true
	}
	if len(pa) < len(pb) {
		return -1, true
	}
	return 1, true
}

func parsePluginNonNegInt(s string) (int, bool) {
	if s == "" {
		return 0, false
	}
	for i := 0; i < len(s); i++ {
		if s[i] < '0' || s[i] > '9' {
			return 0, false
		}
	}
	v, err := strconv.Atoi(s)
	return v, err == nil
}
