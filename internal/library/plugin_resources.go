package library

import (
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"maps"
	"os"
	"path/filepath"
	"slices"
	"sort"
	"strings"
	"time"

	"github.com/meow-club/clowder-ai-air"
	"github.com/meow-club/clowder-ai-air/internal/procutil"
)

type builtinSkillSpec struct {
	name string
	src  fs.FS
}

// SyncBuiltinSkills seeds each bundled skill once and refreshes only owned copies.
func (m *Manager) SyncBuiltinSkills() (res SyncResult, err error) {
	err = m.withLockedLibrary(func(lib *Library, fresh bool) (lockErr error) {
		specs := m.builtinSkills
		if specs == nil {
			src, sErr := fs.Sub(clowder.EmbeddedBuiltinSkills, ".agents/skills/rsi-evolution")
			if sErr != nil {
				return sErr
			}
			specs = []builtinSkillSpec{{"rsi-evolution", src}}
		}
		seeded := len(lib.SeededBuiltinSkills)
		var changed, created []string
		defer func() {
			for _, dir := range created {
				lockErr = errors.Join(lockErr, removeAllForce(dir))
			}
		}()
		for _, spec := range specs {
			name, src := spec.name, spec.src
			dst, source := m.skillPath(name), "builtin:"+name
			sk := findSkillByName(lib, name)
			first := !slices.Contains(lib.SeededBuiltinSkills, name)
			if first {
				lib.SeededBuiltinSkills = append(lib.SeededBuiltinSkills, name)
				if sk != nil {
					continue
				}
				if _, sErr := os.Lstat(dst); sErr == nil {
					continue
				} else if !os.IsNotExist(sErr) {
					return sErr
				}
				lib.Skills = append(lib.Skills, Skill{Name: name, Source: source, AllAgents: true, Agents: []string{}})
				sk = &lib.Skills[len(lib.Skills)-1]
			} else if sk == nil || sk.Source != source || sk.PluginID != "" {
				continue // Deleted or taken over by the user or a plugin.
			}
			b, rErr := fs.ReadFile(src, "SKILL.md")
			if rErr != nil {
				return rErr
			}
			_, desc, _ := parseSkillMeta(b)
			same, mErr := skillDirsMatch(src, dst)
			if mErr != nil {
				return mErr
			}
			if same && sk.Description == desc {
				continue
			}
			if rErr := m.replaceSkillDirWith(dst, name, func(stage string) error { return os.CopyFS(stage, src) }); rErr != nil {
				return rErr
			}
			if first {
				created = append(created, dst)
			}
			sk.Description, sk.UpdatedAt = desc, time.Now().UTC().Format(time.RFC3339)
			changed = append(changed, name)
		}
		if len(changed) == 0 && len(lib.SeededBuiltinSkills) == seeded {
			return nil
		}
		if mErr := m.materializeFreshBuiltinsLocked(lib, fresh); mErr != nil {
			return mErr
		}
		if len(lib.SeededBuiltinSkills) != seeded {
			if sErr := m.saveLocked(lib); sErr != nil {
				return sErr
			}
			created = nil // Ownership is durable before any CLI receives the skill.
		}
		if len(changed) == 0 {
			return nil
		}
		res = m.newSyncRound().syncWithOptions(lib, m.targets(), syncOptions{skipInstr: true, skipMCP: true, skillNames: changed, refresh: true})
		return m.saveLocked(lib)
	})
	return res, err
}

// PluginBundledSkill describes a skill directory provided by an active plugin.
type PluginBundledSkill struct {
	PluginID string
	Name     string
	Dir      string
}

// PluginBundledMCP describes an MCP server provided by an active plugin.
type PluginBundledMCP struct {
	PluginID       string
	Name           string
	Transport      string
	Command        string
	Args           []string
	Env            map[string]string
	URL            string
	Headers        map[string]string
	StartupTimeout int
	CallTimeout    int
	RouteMode      string
	Note           string
}

// PluginBundledResources aggregates all native library items contributed by active plugins.
type PluginBundledResources struct {
	Skills     []PluginBundledSkill
	MCPServers []PluginBundledMCP
}

// SyncPluginResources reconciles all plugin-owned skills and MCP servers in the native
// library in a single atomic pass. User-owned items (PluginID == "") are never overwritten,
// unchanged plugin items are a fast no-op, and items from disabled or uninstalled plugins
// are removed and withdrawn from all synced agents.
func (m *Manager) SyncPluginResources(desired PluginBundledResources) (SyncResult, error) {
	desiredSkills := indexValidPluginSkills(desired.Skills)
	desiredMCP := indexValidPluginMCP(desired.MCPServers)

	var (
		res        SyncResult
		mcpChanged bool
		noChange   bool
	)
	err := m.withLockedLibrary(func(lib *Library, isFresh bool) error {
		changedSkills, err := m.reconcilePluginSkillsLocked(lib, desiredSkills)
		if err != nil {
			return err
		}
		mcpChanged = reconcilePluginMCPLocked(lib, desiredMCP)
		if len(changedSkills) == 0 && !mcpChanged {
			noChange = true
			return nil
		}
		if err := m.materializeFreshBuiltinsLocked(lib, isFresh); err != nil {
			return err
		}
		res = m.newSyncRound().syncWithOptions(lib, m.targets(), syncOptions{
			skipInstr:  true,
			skipMCP:    !mcpChanged,
			skipSkills: len(changedSkills) == 0,
			skillNames: changedSkills,
		})
		return m.saveLocked(lib)
	})
	if err != nil {
		return res, err
	}
	if noChange {
		_, backfillRes, backfillErr := m.SyncIfMissingForAllAgents()
		return backfillRes, backfillErr
	}
	if mcpChanged {
		m.notifyRouterChanged()
	}
	if _, backfillRes, backfillErr := m.SyncIfMissingForAllAgents(); backfillErr != nil {
		return res, backfillErr
	} else {
		res.Changed += backfillRes.Changed
		res.Problems = append(res.Problems, backfillRes.Problems...)
	}
	return res, nil
}

func indexValidPluginSkills(desired []PluginBundledSkill) map[string]PluginBundledSkill {
	out := make(map[string]PluginBundledSkill, len(desired))
	for _, item := range desired {
		pid := strings.TrimSpace(item.PluginID)
		name := strings.TrimSpace(item.Name)
		dir := strings.TrimSpace(item.Dir)
		if pid == "" || dir == "" || validateSkillName(name) != nil {
			continue
		}
		if _, dup := out[name]; dup {
			continue
		}
		if _, _, hasMD := readSkillMeta(dir); !hasMD {
			continue
		}
		out[name] = PluginBundledSkill{PluginID: pid, Name: name, Dir: dir}
	}
	return out
}

func indexValidPluginMCP(desired []PluginBundledMCP) map[string]MCPServer {
	out := make(map[string]MCPServer, len(desired))
	for _, item := range desired {
		pid := strings.TrimSpace(item.PluginID)
		name := strings.TrimSpace(item.Name)
		if pid == "" || validateServerName(name) != nil {
			continue
		}
		if _, dup := out[name]; dup {
			continue
		}
		srv := MCPServer{
			Name:           name,
			PluginID:       pid,
			Transport:      strings.ToLower(strings.TrimSpace(item.Transport)),
			Command:        strings.TrimSpace(item.Command),
			Args:           slices.Clone(item.Args),
			Env:            maps.Clone(item.Env),
			URL:            strings.TrimSpace(item.URL),
			Headers:        maps.Clone(item.Headers),
			StartupTimeout: item.StartupTimeout,
			CallTimeout:    item.CallTimeout,
			Note:           strings.TrimSpace(item.Note),
			AllAgents:      true,
			Agents:         []string{},
		}
		transport, err := parseTransport(srv)
		if err != nil {
			continue
		}
		srv.Transport = transport
		if srv.Remote() {
			if err := validateMCPURL(srv.URL); err != nil {
				continue
			}
			srv.Command, srv.Args, srv.Env = "", nil, nil
		} else {
			if srv.Command == "" {
				continue
			}
			srv.URL, srv.Headers = "", nil
		}
		if normRoute, err := NormalizeRouteMode(item.RouteMode); err == nil {
			srv.RouteMode = normRoute
		}
		out[name] = srv
	}
	return out
}

func reconcilePluginMCPLocked(lib *Library, desiredByName map[string]MCPServer) bool {
	changed := false
	// 1. Remove MCP servers whose owning plugin was disabled, uninstalled, or dropped the server.
	for i := len(lib.MCP) - 1; i >= 0; i-- {
		srv := lib.MCP[i]
		if strings.TrimSpace(srv.PluginID) == "" {
			continue
		}
		want, ok := desiredByName[srv.Name]
		if ok && want.PluginID == srv.PluginID {
			continue
		}
		lib.MCP = slices.Delete(lib.MCP, i, i+1)
		for _, p := range lib.Projects {
			delete(p.Servers, srv.Name)
		}
		changed = true
	}

	// 2. Install or update desired plugin-owned MCP servers without touching user-owned ones.
	existingByName := make(map[string]int, len(lib.MCP))
	for i := range lib.MCP {
		existingByName[lib.MCP[i].Name] = i
	}
	names := make([]string, 0, len(desiredByName))
	for name := range desiredByName {
		names = append(names, name)
	}
	sort.Strings(names)

	for _, name := range names {
		want := desiredByName[name]
		if idx, exists := existingByName[name]; exists {
			cur := &lib.MCP[idx]
			if strings.TrimSpace(cur.PluginID) != want.PluginID {
				// Owned by the user or another plugin: never overwrite.
				continue
			}
			if pluginMCPSpecMatches(*cur, want) {
				continue
			}
			// Preserve user scope, disabled/paused state, and custom route mode across plugin updates.
			cur.Transport = want.Transport
			cur.Command = want.Command
			cur.Args = slices.Clone(want.Args)
			cur.Env = maps.Clone(want.Env)
			cur.URL = want.URL
			cur.Headers = maps.Clone(want.Headers)
			cur.StartupTimeout = want.StartupTimeout
			cur.CallTimeout = want.CallTimeout
			cur.Note = want.Note
			if cur.RouteMode == "" && want.RouteMode != "" {
				cur.RouteMode = want.RouteMode
			}
			changed = true
			continue
		}
		lib.MCP = append(lib.MCP, want)
		existingByName[name] = len(lib.MCP) - 1
		changed = true
	}
	return changed
}

func pluginMCPSpecMatches(a, b MCPServer) bool {
	if a.Transport != b.Transport ||
		a.Command != b.Command ||
		a.URL != b.URL ||
		a.StartupTimeout != b.StartupTimeout ||
		a.CallTimeout != b.CallTimeout ||
		a.Note != b.Note {
		return false
	}
	if !slices.Equal(a.Args, b.Args) {
		return false
	}
	if !maps.Equal(a.Env, b.Env) || !maps.Equal(a.Headers, b.Headers) {
		return false
	}
	return true
}

func (m *Manager) reconcilePluginSkillsLocked(lib *Library, desiredByName map[string]PluginBundledSkill) ([]string, error) {
	var changed []string
	// 1. Remove skills whose owning plugin was disabled, uninstalled, or dropped the skill.
	for i := len(lib.Skills) - 1; i >= 0; i-- {
		sk := lib.Skills[i]
		if strings.TrimSpace(sk.PluginID) == "" {
			continue
		}
		want, ok := desiredByName[sk.Name]
		if ok && want.PluginID == sk.PluginID {
			continue
		}
		lib.Skills = slices.Delete(lib.Skills, i, i+1)
		for _, p := range lib.Projects {
			delete(p.Skills, sk.Name)
		}
		_ = removeAllForce(m.skillPath(sk.Name))
		changed = append(changed, sk.Name)
	}

	// 2. Install or update desired plugin-owned skills without touching user-owned ones.
	existingByName := make(map[string]int, len(lib.Skills))
	for i := range lib.Skills {
		existingByName[lib.Skills[i].Name] = i
	}
	names := make([]string, 0, len(desiredByName))
	for name := range desiredByName {
		names = append(names, name)
	}
	sort.Strings(names)

	now := time.Now().UTC().Format(time.RFC3339)
	for _, name := range names {
		want := desiredByName[name]
		updated, err := m.reconcileOnePluginSkillLocked(lib, existingByName, want, now)
		if err != nil {
			return uniqueSortedStrings(changed), err
		}
		if updated {
			changed = append(changed, want.Name)
		}
	}
	return uniqueSortedStrings(changed), nil
}

func (m *Manager) reconcileOnePluginSkillLocked(
	lib *Library,
	existingByName map[string]int,
	want PluginBundledSkill,
	now string,
) (bool, error) {
	dst := m.skillPath(want.Name)
	_, desc, _ := readSkillMeta(want.Dir)

	if idx, exists := existingByName[want.Name]; exists {
		sk := &lib.Skills[idx]
		if strings.TrimSpace(sk.PluginID) != want.PluginID {
			// Owned by the user or another plugin: never overwrite.
			return false, nil
		}
		same, err := skillDirsMatch(os.DirFS(want.Dir), dst)
		if err != nil {
			return false, err
		}
		if same && sk.Description == desc {
			return false, nil
		}
		if err := m.replaceSkillDirAtomic(want.Dir, dst, want.Name); err != nil {
			return false, err
		}
		sk.Description = desc
		sk.Source = "plugin:" + want.PluginID
		sk.UpdatedAt = now
		return true, nil
	}

	if _, err := os.Lstat(dst); err == nil {
		// Unmanaged folder already exists on disk in library/skills; leave it untouched.
		return false, nil
	}
	if err := m.replaceSkillDirAtomic(want.Dir, dst, want.Name); err != nil {
		return false, err
	}
	lib.Skills = append(lib.Skills, Skill{
		Name:        want.Name,
		Description: desc,
		Agents:      []string{},
		AllAgents:   true,
		PluginID:    want.PluginID,
		Source:      "plugin:" + want.PluginID,
		UpdatedAt:   now,
	})
	existingByName[want.Name] = len(lib.Skills) - 1
	return true, nil
}

func (m *Manager) replaceSkillDirAtomic(srcDir, dstDir, name string) error {
	return m.replaceSkillDirWith(dstDir, name, func(stage string) error { return copyDirContents(srcDir, stage) })
}

func (m *Manager) replaceSkillDirWith(dstDir, name string, writeStage func(string) error) error {
	if err := os.MkdirAll(m.skillsRoot(), 0o755); err != nil {
		return err
	}
	stage := filepath.Join(m.skillsRoot(), ".clowder-stage-"+name+"-"+generateShortID())
	if err := writeStage(stage); err != nil {
		_ = removeAllForce(stage)
		return fmt.Errorf("copy skill %s: %w", name, err)
	}
	var oldDir string
	if _, err := os.Lstat(dstDir); err == nil {
		oldDir = filepath.Join(m.skillsRoot(), ".clowder-old-"+name+"-"+generateShortID())
		if err := procutil.RenameWithRetry(dstDir, oldDir); err != nil {
			_ = removeAllForce(stage)
			return err
		}
	}
	if err := procutil.RenameWithRetry(stage, dstDir); err != nil {
		if oldDir != "" {
			_ = procutil.RenameWithRetry(oldDir, dstDir)
		}
		_ = removeAllForce(stage)
		return err
	}
	if oldDir != "" {
		_ = removeAllForce(oldDir)
	}
	return nil
}

func skillDirsMatch(dirA fs.FS, dirB string) (bool, error) {
	if fi, err := os.Stat(dirB); err != nil || !fi.IsDir() {
		return false, nil
	}
	hashA, err := skillFSFingerprint(dirA)
	if err != nil {
		return false, err
	}
	hashB, err := skillDirFingerprint(dirB)
	if err != nil {
		return false, err
	}
	return hashA == hashB, nil
}

func skillDirFingerprint(root string) (string, error) {
	return skillFSFingerprint(os.DirFS(root))
}

func skillFSFingerprint(fsys fs.FS) (string, error) {
	var files []string
	err := fs.WalkDir(fsys, ".", func(p string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if d.IsDir() {
			if p != "." && strings.HasPrefix(d.Name(), ".") {
				return fs.SkipDir
			}
			return nil
		}
		if d.Name() == skillCopyMarker || d.Name() == legacyMagpieCopyMark {
			return nil
		}
		files = append(files, p)
		return nil
	})
	if err != nil {
		return "", err
	}
	sort.Strings(files)
	h := sha256.New()
	for _, rel := range files {
		h.Write([]byte(rel))
		h.Write([]byte{0})
		f, err := fsys.Open(rel)
		if err != nil {
			return "", err
		}
		_, copyErr := io.Copy(h, f)
		f.Close()
		if copyErr != nil {
			return "", copyErr
		}
		h.Write([]byte{0})
	}
	return hex.EncodeToString(h.Sum(nil)), nil
}
