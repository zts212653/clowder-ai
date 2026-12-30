package plugins

import (
	"log"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"time"
)

type bundledSeed struct {
	id       string
	dir      string
	manifest Manifest
	meta     RegistryEntry
}

func (m *Manager) suspendBundledUpgrades() func(reconcile bool) {
	if strings.TrimSpace(m.dir) == "" {
		return func(bool) {}
	}
	m.mu.RLock()
	bundledDirs := append([]string(nil), m.bundledDirs...)
	m.mu.RUnlock()
	if len(bundledDirs) == 0 {
		return func(bool) {}
	}
	seeds := collectBestBundledSeeds(bundledDirs, builtinIDSet())
	if len(seeds) == 0 {
		return func(bool) {}
	}
	reg := readRegistryFile(m.dir)
	var upgradeIDs []string
	for id, seed := range seeds {
		if reg.DismissedBundled[id] {
			continue
		}
		userDir := filepath.Join(m.dir, id)
		userMF, err := ParseManifest(userDir)
		if err != nil {
			continue
		}
		if cmp, ok := comparePluginSemver(seed.manifest.Version, userMF.Version); ok && cmp > 0 {
			upgradeIDs = append(upgradeIDs, id)
		}
	}
	return m.suspendServicesScope(upgradeIDs...)
}

func (m *Manager) seedBundledPluginsLocked(reg *RegistryFile) {
	if strings.TrimSpace(m.dir) == "" || len(m.bundledDirs) == 0 {
		return
	}
	builtins := builtinIDSet()
	seeds := collectBestBundledSeeds(m.bundledDirs, builtins)
	if len(seeds) == 0 {
		return
	}
	ids := make([]string, 0, len(seeds))
	for id := range seeds {
		ids = append(ids, id)
	}
	sort.Strings(ids)

	now := time.Now().UTC().Format(time.RFC3339Nano)
	changed := false
	for _, id := range ids {
		if reg.DismissedBundled[id] {
			continue
		}
		seed := seeds[id]
		userDir := filepath.Join(m.dir, id)
		prev, hasPrev := reg.Plugins[id]
		if _, err := os.Stat(userDir); err != nil {
			if err := installPluginDirAtomic(m.dir, id, seed.dir); err != nil {
				log.Printf("warn: seed bundled plugin %q failed: %v", id, err)
				continue
			}
			reg.Plugins[id] = buildSeededRegistryEntry(id, seed, prev, hasPrev, now)
			changed = true
			continue
		}

		userMF, err := ParseManifest(userDir)
		if err != nil {
			continue
		}
		cmp, ok := comparePluginSemver(seed.manifest.Version, userMF.Version)
		if ok && cmp > 0 {
			if err := installPluginDirAtomic(m.dir, id, seed.dir); err != nil {
				log.Printf("warn: upgrade seeded plugin %q to v%s failed: %v", id, seed.manifest.Version, err)
				continue
			}
			reg.Plugins[id] = buildSeededRegistryEntry(id, seed, prev, hasPrev, now)
			changed = true
			continue
		}
		// Backfill provenance for an already-seeded equal-version copy lacking a source.
		if ok && cmp == 0 && prev.Source == "" && seed.meta.Source != "" {
			reg.Plugins[id] = buildSeededRegistryEntry(id, seed, prev, hasPrev, now)
			changed = true
		}
	}
	if changed {
		if err := m.writeRegistryLocked(*reg); err != nil {
			log.Printf("warn: persist seeded plugin registry failed: %v", err)
		}
	}
}

func collectBestBundledSeeds(bundledDirs []string, builtins map[string]bool) map[string]bundledSeed {
	best := map[string]bundledSeed{}
	for _, root := range bundledDirs {
		if strings.TrimSpace(root) == "" {
			continue
		}
		entries, err := os.ReadDir(root)
		if err != nil {
			continue
		}
		seedReg := readRegistryFile(root)
		for _, e := range entries {
			if !e.IsDir() || strings.HasPrefix(e.Name(), ".") {
				continue
			}
			id := strings.ToLower(strings.TrimSpace(e.Name()))
			if id == "" || builtins[id] {
				continue
			}
			dirPath := filepath.Join(root, e.Name())
			mf, err := ParseManifest(dirPath)
			if err != nil || mf.ID != id {
				continue
			}
			cur := bundledSeed{id: id, dir: dirPath, manifest: mf, meta: seedReg.Plugins[id]}
			if prev, exists := best[id]; exists {
				if cmp, ok := comparePluginSemver(cur.manifest.Version, prev.manifest.Version); !ok || cmp <= 0 {
					continue
				}
			}
			best[id] = cur
		}
	}
	return best
}

func buildSeededRegistryEntry(id string, seed bundledSeed, prev RegistryEntry, hasPrev bool, now string) RegistryEntry {
	enabled := true
	installedAt := now
	if hasPrev {
		enabled = prev.Enabled
		if prev.InstalledAt != "" {
			installedAt = prev.InstalledAt
		}
	}
	entry := RegistryEntry{
		ID:               id,
		Enabled:          enabled,
		SourceType:       "manual",
		InstalledVersion: seed.manifest.Version,
		InstalledAt:      installedAt,
		UpdatedAt:        now,
	}
	if seed.meta.Source != "" {
		entry.SourceType = firstNonEmpty(seed.meta.SourceType, "git")
		entry.Source = seed.meta.Source
		entry.Subpath = seed.meta.Subpath
		entry.Ref = seed.meta.Ref
		entry.Commit = seed.meta.Commit
	} else if hasPrev && prev.Source != "" && prev.SourceType != "bundled" {
		entry.SourceType = firstNonEmpty(prev.SourceType, "git")
		entry.Source = prev.Source
		entry.Subpath = prev.Subpath
		entry.Ref = prev.Ref
	}
	return entry
}

func (m *Manager) hasBundledSeedLocked(id string) bool {
	for _, root := range m.bundledDirs {
		if strings.TrimSpace(root) == "" {
			continue
		}
		if fi, err := os.Stat(filepath.Join(root, id)); err == nil && fi.IsDir() {
			return true
		}
	}
	return false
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
