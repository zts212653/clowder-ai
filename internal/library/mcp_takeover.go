package library

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"sort"
	"strings"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
	"gopkg.in/yaml.v3"
)

// CleanupBuiltinMCPResidual backs up each affected agent config file and removes
// only authentic Clowder built-in MCP residual entries matching name.
// Each file and entry is verified independently so third-party servers reusing
// the same name (or entries in secondary DSH profiles) are never deleted.
func (m *Manager) CleanupBuiltinMCPResidual(name string) (MCPCleanupResult, error) {
	name = strings.TrimSpace(name)
	if !isBuiltinMCPName(name) {
		return MCPCleanupResult{}, fmt.Errorf("%q is not a built-in Clowder MCP server", name)
	}

	m.mu.Lock()
	defer m.mu.Unlock()

	lib, _, err := m.loadLocked()
	if err != nil {
		return MCPCleanupResult{}, err
	}
	if slices.ContainsFunc(lib.MCP, func(s MCPServer) bool { return s.Name == name }) {
		return MCPCleanupResult{}, fmt.Errorf("built-in Clowder MCP %q is already registered in library; uninstall it instead", name)
	}

	targets := m.targets()
	res := MCPCleanupResult{
		Name: name,
		Sync: SyncResult{SyncedAt: time.Now().UTC()},
	}
	backupRoot := m.backupRootDir()
	appliedChanged := false
	touchedScopes := map[string]bool{}

	for _, g := range groupMCPTargets(targets) {
		t := g.primary
		allPaths := append([]string{t.MCPPath}, t.MCPAlso...)
		var grpErr error
		removedAny := false
		for _, p := range allPaths {
			if _, serr := os.Stat(p); os.IsNotExist(serr) {
				continue
			}
			// Verify EACH file independently for an authentic built-in residual.
			var verifiedResidual bool
			for _, item := range readAgentMCPServersParsed(p, t.MCPFormat) {
				if item.Server.Name == name && m.isBuiltinMCPResidual(item.Server) {
					verifiedResidual = true
					break
				}
			}
			if !verifiedResidual {
				continue
			}
			touchedScopes[t.ID] = true

			bpath, berr := backupConfigFileInto(backupRoot, t.ID, p)
			if berr != nil {
				grpErr = fmt.Errorf("backup %s: %w", p, berr)
				break
			}
			if bpath != "" && !slices.Contains(res.BackupPaths, bpath) {
				res.BackupPaths = append(res.BackupPaths, bpath)
			}
			changed, rerr := m.removeVerifiedBuiltinEntry(p, t.MCPFormat, name, t.ID == "claude")
			if rerr != nil {
				grpErr = rerr
				break
			}
			if changed {
				removedAny = true
			}
			m.invalidateMCPFileCache(p, t.MCPFormat)
		}

		if grpErr != nil {
			if res.Failed == nil {
				res.Failed = map[string]string{}
			}
			res.Failed[t.ID] = grpErr.Error()
			res.Sync.Problems = append(res.Sync.Problems, Problem{
				Scope: t.ID,
				Kind:  "mcp",
				Item:  name,
				Path:  t.MCPPath,
				Error: grpErr.Error(),
			})
			continue
		}
		if removedAny {
			res.Removed = append(res.Removed, t.ID)
			res.Sync.Changed++
			for _, member := range g.members {
				if ap, ok := lib.Applied[member.ID]; ok && slices.Contains(ap.MCP, name) {
					ap.MCP = slices.DeleteFunc(ap.MCP, func(n string) bool { return n == name })
					lib.Applied[member.ID] = ap
					appliedChanged = true
				}
			}
		}
	}

	sort.Strings(res.Removed)
	sort.Strings(res.BackupPaths)
	if appliedChanged {
		if err := m.saveLocked(lib); err != nil {
			return res, err
		}
	}
	m.problems = mergeScopedProblems(m.problems, touchedScopes, "mcp", name, res.Sync.Problems)
	m.writeSeq++
	return res, nil
}

// TakeoverDiscoveredMCP imports an unregistered discovered external MCP server
// directly from sourceAgentID's config file on disk (so literal env/header secrets
// never pass through the browser) and writes it only to targetAgents after backing
// up each file. When variantID is provided, the server re-reads disk and requires
// an exact fingerprint match before taking over. Already-registered library entries
// are rejected (diff view is read-only).
func (m *Manager) TakeoverDiscoveredMCP(name, sourceAgentID, variantID string, targetAgents []string) (MCPTakeoverResult, error) {
	name = strings.TrimSpace(name)
	sourceAgentID = strings.TrimSpace(sourceAgentID)
	variantID = strings.TrimSpace(variantID)
	if err := validateServerName(name); err != nil {
		return MCPTakeoverResult{}, err
	}
	if sourceAgentID == "" {
		return MCPTakeoverResult{}, errors.New("sourceAgentId is required")
	}
	selected := uniqueSortedStrings(targetAgents)
	if len(selected) == 0 {
		return MCPTakeoverResult{}, errors.New("at least one target agent must be selected")
	}

	res, err := m.takeoverDiscoveredMCPLocked(name, sourceAgentID, variantID, selected)
	if err == nil {
		m.notifyRouterChanged()
	}
	return res, err
}

func (m *Manager) takeoverDiscoveredMCPLocked(name, sourceAgentID, variantID string, selected []string) (MCPTakeoverResult, error) {
	m.mu.Lock()
	defer m.mu.Unlock()

	lib, isFresh, err := m.loadLocked()
	if err != nil {
		return MCPTakeoverResult{}, err
	}
	if slices.ContainsFunc(lib.MCP, func(s MCPServer) bool { return s.Name == name }) {
		return MCPTakeoverResult{}, fmt.Errorf("MCP server %q already exists in library; local diff view is read-only", name)
	}

	targets := m.targets()
	groups := groupMCPTargets(targets)

	var sourceItem *parsedMCPServer
	for _, g := range groups {
		matches := g.primary.ID == sourceAgentID || slices.ContainsFunc(g.members, func(t *Target) bool { return t.ID == sourceAgentID })
		if !matches {
			continue
		}
		for _, p := range append([]string{g.primary.MCPPath}, g.primary.MCPAlso...) {
			for _, item := range readAgentMCPServersParsed(p, g.primary.MCPFormat) {
				if item.Server.Name != name {
					continue
				}
				if variantID != "" {
					fp := mcpConfigFingerprint(normalizeForCompare(m.bindContextBuiltin(item.Server)), item.ParseIncomplete)
					if fp != variantID {
						continue
					}
				}
				cp := item
				sourceItem = &cp
				break
			}
			if sourceItem != nil {
				break
			}
		}
		break
	}
	if sourceItem == nil {
		if variantID != "" {
			return MCPTakeoverResult{}, fmt.Errorf("selected variant %q for MCP server %q not found in agent %q (config may have changed; refresh and retry)", variantID, name, sourceAgentID)
		}
		return MCPTakeoverResult{}, fmt.Errorf("MCP server %q not found in agent %q", name, sourceAgentID)
	}
	if m.isBuiltinMCPResidual(sourceItem.Server) {
		return MCPTakeoverResult{}, fmt.Errorf("built-in Clowder MCP %q must be added from the Built-in Clowder MCP section", name)
	}
	if sourceItem.ParseIncomplete {
		return MCPTakeoverResult{}, fmt.Errorf("MCP server %q in %q has incomplete config parsing and cannot be auto-applied", name, sourceAgentID)
	}

	srv := cloneMCPServer(sourceItem.Server)
	transport, terr := parseTransport(srv)
	if terr != nil {
		return MCPTakeoverResult{}, terr
	}
	srv.Transport = transport
	if srv.Remote() {
		if err := validateMCPURL(srv.URL); err != nil {
			return MCPTakeoverResult{}, err
		}
		srv.Command = ""
		srv.Args = nil
		srv.Env = nil
	} else {
		if strings.TrimSpace(srv.Command) == "" {
			return MCPTakeoverResult{}, errors.New("command is required for stdio MCP server")
		}
		srv.URL = ""
		srv.Headers = nil
	}
	srv.AllAgents = false
	srv.Agents = selected
	srv.Disabled = false

	lib.MCP = append(lib.MCP, srv)
	if err := m.materializeFreshBuiltinsLocked(lib, isFresh); err != nil {
		return MCPTakeoverResult{}, err
	}

	res := MCPTakeoverResult{
		Name: name,
		Sync: SyncResult{SyncedAt: time.Now().UTC()},
	}
	backupRoot := m.backupRootDir()
	selectedSet := map[string]bool{}
	for _, id := range selected {
		selectedSet[id] = true
	}
	touchedScopes := map[string]bool{}

	// Write ONLY to target groups explicitly selected by the user.
	for _, g := range groups {
		targeted := false
		for _, member := range g.members {
			if selectedSet[member.ID] {
				targeted = true
				break
			}
		}
		if !targeted {
			continue
		}
		touchedScopes[g.primary.ID] = true
		m.takeoverMCPGroupLocked(lib, g, name, srv, backupRoot, &res)
	}

	sort.Strings(res.Agents)
	sort.Strings(res.BackupPaths)
	if err := m.saveLocked(lib); err != nil {
		return res, err
	}
	m.problems = mergeScopedProblems(m.problems, touchedScopes, "mcp", name, res.Sync.Problems)
	m.writeSeq++
	return res, nil
}

func (m *Manager) takeoverMCPGroupLocked(lib *Library, g *mcpFileGroup, name string, srv MCPServer, backupRoot string, res *MCPTakeoverResult) {
	t := g.primary
	memberIDs := make([]string, 0, len(g.members))
	for _, member := range g.members {
		memberIDs = append(memberIDs, member.ID)
	}
	agentMode := EffectiveAgentRouterMode(lib, t.ID, memberIDs...)
	useRouter := lib.MCPRouter && agentMode != AgentRouterModeDirect
	routed := useRouter && srv.EffectiveRouteMode() == RouteModeRouter

	var desired map[string]MCPServer
	var owned map[string]bool
	var grpErr error
	if routed {
		fullDesired := m.resolveGroupDesiredMCP(lib, g, t.ID, useRouter)
		routerEntry, ok := fullDesired[RouterEntryName]
		if !ok {
			grpErr = fmt.Errorf("failed to resolve %s entry for agent %q", RouterEntryName, t.ID)
		} else {
			desired = map[string]MCPServer{RouterEntryName: routerEntry}
			owned = map[string]bool{name: true}
		}
	} else {
		desired = map[string]MCPServer{name: srv}
	}

	allPaths := append([]string{t.MCPPath}, t.MCPAlso...)
	if grpErr == nil {
		if err := validateMCPForFormat(t.MCPFormat, srv); err != nil {
			grpErr = err
		} else {
			opts := mcpSyncOpts{
				allowOverwriteUnmanaged: true,
				backupFn: func(p string) error {
					bpath, berr := backupConfigFileInto(backupRoot, t.ID, p)
					if berr != nil {
						return fmt.Errorf("backup %s: %w", p, berr)
					}
					if bpath != "" && !slices.Contains(res.BackupPaths, bpath) {
						res.BackupPaths = append(res.BackupPaths, bpath)
					}
					return nil
				},
			}
			for _, p := range allPaths {
				fileRes, serr := m.syncMCPFile(p, t.MCPFormat, desired, owned, t.ID == "claude", opts)
				if serr != nil {
					grpErr = serr
					break
				}
				if fileRes.changed {
					res.Sync.Changed++
				}
				m.invalidateMCPFileCache(p, t.MCPFormat)
			}
		}
	}
	if grpErr != nil {
		if res.Failed == nil {
			res.Failed = map[string]string{}
		}
		res.Failed[t.ID] = grpErr.Error()
		res.Sync.Problems = append(res.Sync.Problems, Problem{
			Scope: t.ID,
			Kind:  "mcp",
			Item:  name,
			Path:  t.MCPPath,
			Error: grpErr.Error(),
		})
		return
	}
	res.Agents = append(res.Agents, t.ID)
	for _, member := range g.members {
		if lib.Applied == nil {
			lib.Applied = map[string]Applied{}
		}
		ap := lib.Applied[member.ID]
		if routed {
			ap.MCP = slices.DeleteFunc(ap.MCP, func(n string) bool { return n == name })
			if !slices.Contains(ap.MCP, RouterEntryName) {
				ap.MCP = append(ap.MCP, RouterEntryName)
			}
		} else if !slices.Contains(ap.MCP, name) {
			ap.MCP = append(ap.MCP, name)
		}
		sort.Strings(ap.MCP)
		lib.Applied[member.ID] = ap
	}
}

// mergeScopedProblems replaces only problems matching (kind, item) within
// scopeSet and preserves all unrelated global problems.
func mergeScopedProblems(existing []Problem, scopeSet map[string]bool, kind, item string, next []Problem) []Problem {
	out := make([]Problem, 0, len(existing)+len(next))
	for _, p := range existing {
		if p.Kind == kind && p.Item == item && scopeSet[p.Scope] {
			continue
		}
		out = append(out, p)
	}
	out = append(out, next...)
	if len(out) == 0 {
		return nil
	}
	return out
}

// backupConfigFileInto writes a unique backup copy per physical config file so
// multiple profiles sharing a basename (e.g. DSH profiles/*/cordis.patch.yml)
// never overwrite each other.
func backupConfigFileInto(backupRoot, agentID, path string) (string, error) {
	data, err := os.ReadFile(path)
	if err != nil {
		if os.IsNotExist(err) {
			return "", nil
		}
		return "", err
	}
	clean := filepath.Clean(path)
	parent := filepath.Base(filepath.Dir(clean))
	base := filepath.Base(clean)
	h := sha256.Sum256([]byte(procutil.PathKey(clean)))
	short := hex.EncodeToString(h[:4])
	name := agentID + "-" + parent + "-" + short + "-" + base
	dst := filepath.Join(backupRoot, name)
	if err := os.MkdirAll(backupRoot, 0o755); err != nil {
		return "", err
	}
	if err := os.WriteFile(dst, data, 0o600); err != nil {
		return "", err
	}
	return dst, nil
}

func (m *Manager) removeVerifiedBuiltinEntry(path string, format mcpFormat, name string, useClaudeLock bool) (bool, error) {
	if useClaudeLock {
		unlock, lerr := acquireMkdirLock(path, 5*time.Second)
		if lerr != nil {
			return false, lerr
		}
		defer unlock()
	}
	switch format {
	case fmtCodex, fmtGrok:
		return removeTOMLMCPServerEntry(path, name)
	case fmtDsh:
		return m.removeDshBuiltinEntry(path, name)
	default:
		return removeJSONMCPServerEntry(path, format, name)
	}
}

func removeJSONMCPServerEntry(path string, format mcpFormat, name string) (bool, error) {
	raw, err := os.ReadFile(path)
	if err != nil {
		if os.IsNotExist(err) {
			return false, nil
		}
		return false, err
	}
	var root map[string]any
	if err := json.Unmarshal(stripJSONComments(raw), &root); err != nil {
		return false, fmt.Errorf("parse %s: %w", path, err)
	}
	var cur any = root
	for _, k := range jsonMCPKeyPath(format) {
		mp, ok := cur.(map[string]any)
		if !ok {
			return false, nil
		}
		cur = mp[k]
	}
	servers, ok := cur.(map[string]any)
	if !ok {
		return false, nil
	}
	if _, exists := servers[name]; !exists {
		return false, nil
	}
	delete(servers, name)
	out, err := json.MarshalIndent(root, "", "  ")
	if err != nil {
		return false, err
	}
	out = append(out, '\n')
	if err := atomicWriteFile(path, out, 0o600); err != nil {
		return false, err
	}
	return true, nil
}

func removeTOMLMCPServerEntry(path, name string) (bool, error) {
	raw, err := os.ReadFile(path)
	if err != nil {
		if os.IsNotExist(err) {
			return false, nil
		}
		return false, err
	}
	orig := string(raw)
	useCRLF := strings.Contains(orig, "\r\n")
	norm := strings.ReplaceAll(orig, "\r\n", "\n")
	var lines []string
	if strings.TrimSpace(norm) != "" {
		lines = strings.Split(strings.TrimRight(norm, "\n"), "\n")
	}
	outLines := mergeTOMLMCPLines(lines, map[string][]string{}, nil, map[string]bool{name: true})
	next := formatTOMLOutput(outLines, useCRLF)
	if next == orig {
		return false, nil
	}
	if err := atomicWriteFile(path, []byte(next), 0o600); err != nil {
		return false, err
	}
	return true, nil
}

func (m *Manager) removeDshBuiltinEntry(path, name string) (bool, error) {
	return m.removeDshEntry(path, name, m.isBuiltinMCPResidual)
}

func (m *Manager) removeDshEntry(path, name string, match func(MCPServer) bool) (bool, error) {
	raw, err := os.ReadFile(path)
	if err != nil {
		if os.IsNotExist(err) {
			return false, nil
		}
		return false, err
	}
	var root yaml.Node
	if err := yaml.Unmarshal(raw, &root); err != nil || len(root.Content) == 0 {
		return false, err
	}
	seq := root.Content[0]
	if seq.Kind != yaml.SequenceNode {
		return false, nil
	}
	removed := false
	keptEntries := make([]*yaml.Node, 0, len(seq.Content))
	for _, entry := range seq.Content {
		if entry.Kind != yaml.MappingNode {
			keptEntries = append(keptEntries, entry)
			continue
		}
		insertNode := yamlMapValue(entry, "insert")
		if insertNode == nil || insertNode.Kind != yaml.SequenceNode {
			keptEntries = append(keptEntries, entry)
			continue
		}
		keptPlugins := make([]*yaml.Node, 0, len(insertNode.Content))
		for _, plugin := range insertNode.Content {
			if parsed, ok := parseDshPluginNode(plugin); ok && parsed.Server.Name == name && (match == nil || match(parsed.Server)) {
				removed = true
				continue
			}
			keptPlugins = append(keptPlugins, plugin)
		}
		if len(keptPlugins) == 0 {
			continue
		}
		insertNode.Content = keptPlugins
		keptEntries = append(keptEntries, entry)
	}
	if !removed {
		return false, nil
	}
	seq.Content = keptEntries
	var out []byte
	if len(keptEntries) == 0 {
		out = []byte("[]\n")
	} else {
		var merr error
		out, merr = yaml.Marshal(&root)
		if merr != nil {
			return false, merr
		}
	}
	if err := procutil.WriteFileAtomic(path, out, 0o600); err != nil {
		return false, err
	}
	return true, nil
}
