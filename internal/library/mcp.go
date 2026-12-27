package library

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/netip"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"sort"
	"strconv"
	"strings"
	"time"
	"unicode"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
)

var (
	mcpNameRe    = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$`)
	dshNameRe    = regexp.MustCompile(`^[A-Za-z0-9_-]{1,32}$`)
	envRefWhole  = regexp.MustCompile(`^\$\{([A-Za-z_][A-Za-z0-9_]*)\}$`)
	envRefBearer = regexp.MustCompile(`^Bearer \$\{([A-Za-z_][A-Za-z0-9_]*)\}$`)
	envRefAny    = regexp.MustCompile(`\$\{([A-Za-z_][A-Za-z0-9_]*)\}`)
)

func validateServerName(name string) error {
	name = strings.TrimSpace(name)
	if !mcpNameRe.MatchString(name) {
		return fmt.Errorf("invalid MCP server name %q (use letters, digits, ., _, -; max 64 chars)", name)
	}
	if strings.EqualFold(name, RouterEntryName) {
		return fmt.Errorf("MCP server name %q is reserved for Clowder MCP Router", RouterEntryName)
	}
	return nil
}

type mcpFileGroup struct {
	primary *Target
	members []*Target
}

type mcpSyncOpts struct {
	allowOverwriteUnmanaged bool
	backupFn                func(path string) error
	keyPath                 []string
	syncHook                func(path string, desired map[string]MCPServer, owned []string, allowOverwriteUnmanaged bool) (written []string, changed bool, conflicts []string, err error)
}

func (m *Manager) runMCPBackup(path string, opts mcpSyncOpts) error {
	if opts.backupFn != nil {
		return opts.backupFn(path)
	}
	_ = m.backupFile(path)
	return nil
}

type unmanagedMCPConflict struct {
	name string
	path string
}

type mcpFileSyncResult struct {
	written   []string
	changed   bool
	conflicts []unmanagedMCPConflict
}

func (m *Manager) isUnmanagedExistingMCP(name string, owned map[string]bool, opts mcpSyncOpts, isBuiltinResidual func() bool) bool {
	if opts.allowOverwriteUnmanaged || owned[name] || strings.EqualFold(name, RouterEntryName) {
		return false
	}
	if isBuiltinMCPName(name) && isBuiltinResidual != nil && isBuiltinResidual() {
		return false
	}
	return true
}

func newUnmanagedMCPProblem(scope, kind string, agents []string, c unmanagedMCPConflict) Problem {
	return Problem{
		Scope:  scope,
		Kind:   kind,
		Item:   c.name,
		Code:   ProblemCodeMCPUnmanaged,
		Path:   c.path,
		Agents: agents,
		Error:  (&unmanagedMCPError{Name: c.name, Path: c.path}).Error(),
	}
}

// syncMCP syncs all library MCP servers to installed targets, only touching entries owned by Clowder.
func (m *Manager) syncMCP(lib *Library, targets []*Target, res *SyncResult) {
	for _, s := range lib.MCP {
		if s.isContextBuiltin() && strings.EqualFold(strings.TrimSpace(s.RouteMode), RouteModeRouter) {
			res.Problems = append(res.Problems, Problem{
				Kind: "mcp", Item: s.Name, Code: ProblemCodeMCPDirectRequired,
				Error: fmt.Sprintf("MCP server %q requires direct session context and will stay in direct mode", s.Name),
			})
		}
	}
	if lib.Applied == nil {
		lib.Applied = map[string]Applied{}
	}
	for _, g := range groupMCPTargets(targets) {
		m.syncMCPGroup(lib, g, res)
	}
}

func groupMCPTargets(targets []*Target) []*mcpFileGroup {
	return groupMCPTargetsBy(targets, false)
}

func groupAllMCPTargets(targets []*Target) []*mcpFileGroup {
	return groupMCPTargetsBy(targets, true)
}

func groupMCPTargetsBy(targets []*Target, includeUninstalled bool) []*mcpFileGroup {
	// Group targets by normalized physical MCP file path so twins (agy + antigravity) handle once.
	var groups []*mcpFileGroup
	byPath := map[string]*mcpFileGroup{}
	for _, t := range targets {
		if (!includeUninstalled && !t.Installed) || t.MCPPath == "" {
			continue
		}
		key := procutil.PathKey(t.MCPPath)
		g, ok := byPath[key]
		if !ok {
			g = &mcpFileGroup{primary: t}
			byPath[key] = g
			groups = append(groups, g)
		}
		g.members = append(g.members, t)
	}
	return groups
}

func (m *Manager) syncMCPGroup(lib *Library, g *mcpFileGroup, res *SyncResult) {
	t := g.primary
	memberIDs := make([]string, 0, len(g.members))
	for _, member := range g.members {
		memberIDs = append(memberIDs, member.ID)
	}
	agentMode := EffectiveAgentRouterMode(lib, t.ID, memberIDs...)
	useRouter := lib.MCPRouter && agentMode != AgentRouterModeDirect

	desired := m.resolveGroupDesiredMCP(lib, g, t.ID, useRouter)
	ownedSet := map[string]bool{}
	for _, member := range g.members {
		for _, name := range lib.Applied[member.ID].MCP {
			ownedSet[name] = true
		}
	}
	if len(desired) == 0 && len(ownedSet) == 0 {
		return
	}

	allPaths := append([]string{t.MCPPath}, t.MCPAlso...)
	effectiveDesired := desired
	if len(allPaths) > 1 && len(desired) > 0 {
		effectiveDesired = m.filterMultiPathUnmanagedConflicts(t, memberIDs, allPaths, desired, res)
	}

	var writtenNames []string
	wroteOK := true
	syncOpt := mcpSyncOpts{
		keyPath:  t.MCPKeyPath,
		syncHook: t.SyncMCPHook,
	}
	for i, p := range allPaths {
		fileRes, err := m.syncMCPFile(p, t.MCPFormat, effectiveDesired, ownedSet, t.ID == "claude", syncOpt)
		if err != nil {
			wroteOK = false
			res.Problems = append(res.Problems, Problem{Scope: t.ID, Kind: "mcp", Item: p, Error: err.Error()})
			continue
		}
		for _, c := range fileRes.conflicts {
			res.Problems = append(res.Problems, newUnmanagedMCPProblem(t.ID, "mcp", nonNilStrings(memberIDs), c))
		}
		if fileRes.changed {
			res.Changed++
			m.invalidateTargetMCPFileCache(t, p)
		}
		if i == 0 {
			writtenNames = fileRes.written
		}
	}
	if wroteOK {
		sort.Strings(writtenNames)
		for _, member := range g.members {
			ap := lib.Applied[member.ID]
			ap.MCP = append([]string(nil), writtenNames...)
			lib.Applied[member.ID] = ap
		}
	}
}

func (m *Manager) filterMultiPathUnmanagedConflicts(
	t *Target,
	memberIDs []string,
	allPaths []string,
	desired map[string]MCPServer,
	res *SyncResult,
) map[string]MCPServer {
	blocked := map[string]bool{}
	for _, p := range allPaths {
		var conflicts []unmanagedMCPConflict
		if t.MCPFormat == fmtDsh {
			conflicts = m.detectDshUnmanagedConflicts(p, desired)
		}
		for _, c := range conflicts {
			blocked[c.name] = true
			res.Problems = append(res.Problems, newUnmanagedMCPProblem(t.ID, "mcp", nonNilStrings(memberIDs), c))
		}
	}
	if len(blocked) == 0 {
		return desired
	}
	filtered := make(map[string]MCPServer, len(desired))
	for name, srv := range desired {
		if !blocked[name] {
			filtered[name] = srv
		}
	}
	return filtered
}

func (m *Manager) resolveGroupDesiredMCP(lib *Library, g *mcpFileGroup, primaryID string, useRouter bool) map[string]MCPServer {
	desired := map[string]MCPServer{}
	hasRouted := false
	for _, srv := range lib.MCP {
		if srv.Disabled {
			continue
		}
		assigned := false
		for _, member := range g.members {
			if srv.AllAgents || slices.Contains(srv.Agents, member.ID) {
				assigned = true
				break
			}
		}
		if !assigned {
			continue
		}
		if useRouter && srv.EffectiveRouteMode() == RouteModeRouter {
			hasRouted = true
			continue
		}
		desired[srv.Name] = srv
	}
	if hasRouted {
		desired[RouterEntryName] = MCPServer{
			Name: RouterEntryName, Transport: "stdio", Command: m.resolvedClowderBin(),
			Args: []string{"mcp", "router", "--agent", primaryID}, Local: true,
		}
	}
	return desired
}

func (m *Manager) syncMCPFile(path string, format mcpFormat, desired map[string]MCPServer, owned map[string]bool, useClaudeLock bool, opts ...mcpSyncOpts) (mcpFileSyncResult, error) {
	if useClaudeLock {
		unlock, lerr := acquireMkdirLock(path, 5*time.Second)
		if lerr != nil {
			return mcpFileSyncResult{}, lerr
		}
		defer unlock()
	}
	var opt mcpSyncOpts
	if len(opts) > 0 {
		opt = opts[0]
	}

	if opt.syncHook != nil {
		return m.syncHookMCPFile(path, desired, owned, opt)
	}

	switch format {
	case fmtCodex, fmtGrok:
		return m.syncTOMLMCPFile(path, format, desired, owned, opt)
	case fmtDsh:
		return m.syncDshMCPFile(path, desired, owned, opt)
	default:
		return m.syncJSONMCPFile(path, format, desired, owned, opt)
	}
}

func (m *Manager) syncHookMCPFile(path string, desired map[string]MCPServer, owned map[string]bool, opts mcpSyncOpts) (mcpFileSyncResult, error) {
	if _, err := os.Stat(path); err == nil && (len(desired) > 0 || len(owned) > 0) {
		if berr := m.runMCPBackup(path, opts); berr != nil {
			return mcpFileSyncResult{}, berr
		}
	}
	ownedList := make([]string, 0, len(owned))
	for name := range owned {
		ownedList = append(ownedList, name)
	}
	sort.Strings(ownedList)
	written, changed, conflictNames, err := opts.syncHook(path, desired, ownedList, opts.allowOverwriteUnmanaged)
	if err != nil {
		return mcpFileSyncResult{}, err
	}
	var conflicts []unmanagedMCPConflict
	for _, name := range conflictNames {
		if n := strings.TrimSpace(name); n != "" {
			conflicts = append(conflicts, unmanagedMCPConflict{name: n, path: path})
		}
	}
	return mcpFileSyncResult{written: written, changed: changed, conflicts: conflicts}, nil
}

// ============================================================================
// JSON MCP writer (Claude, Gemini, Antigravity, Devin, Pi, ZCode, Cursor, OpenCode, CodeBuddy, WorkBuddy)
// ============================================================================

func jsonMCPKeyPath(format mcpFormat) []string {
	switch format {
	case fmtZCode:
		return []string{"mcp", "servers"}
	case fmtOpenCode:
		return []string{"mcp"}
	default:
		return []string{"mcpServers"}
	}
}

func jsonMCPKeyPathFor(format mcpFormat, override []string) []string {
	if len(override) > 0 {
		return override
	}
	return jsonMCPKeyPath(format)
}

func (m *Manager) syncJSONMCPFile(path string, format mcpFormat, desired map[string]MCPServer, owned map[string]bool, opts mcpSyncOpts) (mcpFileSyncResult, error) {
	raw, err := os.ReadFile(path)
	existed := err == nil
	if err != nil && !os.IsNotExist(err) {
		return mcpFileSyncResult{}, err
	}
	if !existed && len(desired) == 0 {
		return mcpFileSyncResult{}, nil
	}

	root := map[string]any{}
	if existed && len(strings.TrimSpace(string(raw))) > 0 {
		cleaned := stripJSONComments(raw)
		if err := json.Unmarshal(cleaned, &root); err != nil {
			return mcpFileSyncResult{}, fmt.Errorf("parse %s: %w", path, err)
		}
		if root == nil {
			root = map[string]any{}
		}
	}

	keyPath := jsonMCPKeyPathFor(format, opts.keyPath)
	servers := ensureNestedMap(root, keyPath)

	didChange := false
	// Remove servers previously owned by Clowder that are no longer desired.
	for name := range owned {
		if _, want := desired[name]; !want {
			if _, exists := servers[name]; exists {
				delete(servers, name)
				didChange = true
			}
		}
	}

	// Upsert desired servers, skipping unmanaged same-named entries without explicit takeover.
	var written []string
	var conflicts []unmanagedMCPConflict
	names := make([]string, 0, len(desired))
	for name := range desired {
		names = append(names, name)
	}
	sort.Strings(names)
	for _, name := range names {
		srv := desired[name]
		entry, ok := buildJSONMCPEntry(format, srv)
		if !ok {
			continue
		}
		if rawExisting, exists := servers[name]; exists {
			isResidual := func() bool {
				parsed, pok := parseJSONMCPServerEntry(name, rawExisting, format)
				return pok && m.isBuiltinMCPResidual(parsed.Server)
			}
			if m.isUnmanagedExistingMCP(name, owned, opts, isResidual) {
				conflicts = append(conflicts, unmanagedMCPConflict{name: name, path: path})
				continue
			}
		}
		existing, _ := servers[name].(map[string]any)
		merged := mergeJSONMCPEntry(existing, entry, format)
		if !jsonEqual(existing, merged) {
			servers[name] = merged
			didChange = true
		}
		written = append(written, name)
	}

	if !didChange {
		return mcpFileSyncResult{written: written, conflicts: conflicts}, nil
	}

	if existed {
		if err := m.runMCPBackup(path, opts); err != nil {
			return mcpFileSyncResult{}, err
		}
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		return mcpFileSyncResult{}, err
	}
	out, err := json.MarshalIndent(root, "", "  ")
	if err != nil {
		return mcpFileSyncResult{}, err
	}
	out = append(out, '\n')
	if err := atomicWriteFile(path, out, 0o600); err != nil {
		return mcpFileSyncResult{}, err
	}
	return mcpFileSyncResult{written: written, changed: true, conflicts: conflicts}, nil
}

func buildJSONMCPEntry(format mcpFormat, s MCPServer) (map[string]any, bool) {
	args := s.Args
	if args == nil {
		args = []string{}
	}
	if format == fmtOpenCode {
		return buildOpenCodeMCPEntry(s, args), true
	}
	e := map[string]any{}
	populateCommonJSONMCPEntry(e, format, s, args)
	return e, true
}

func buildOpenCodeMCPEntry(s MCPServer, args []string) map[string]any {
	e := map[string]any{"enabled": true}
	if s.Remote() {
		e["type"] = "remote"
		e["url"] = s.URL
		if len(s.Headers) > 0 {
			e["headers"] = cloneStringMap(s.Headers)
		}
		return e
	}
	e["type"] = "local"
	e["command"] = append([]string{s.Command}, args...)
	if len(s.Env) > 0 {
		e["environment"] = cloneStringMap(s.Env)
	}
	return e
}

func populateCommonJSONMCPEntry(e map[string]any, format mcpFormat, s MCPServer, args []string) {
	switch format {
	case fmtClaude, fmtZCode:
		e["type"] = normalizeTransport(s)
	case fmtCopilot:
		if s.Remote() {
			e["type"] = normalizeTransport(s)
		} else {
			e["type"] = "local"
		}
		e["tools"] = []string{"*"}
	case fmtDevin, fmtKimi:
		e["transport"] = normalizeTransport(s)
	}
	if s.Remote() {
		switch format {
		case fmtGemini:
			if s.Transport == "http" {
				e["httpUrl"] = s.URL
			} else {
				e["url"] = s.URL
			}
		case fmtQwen:
			if s.Transport == "http" {
				e["httpUrl"] = s.URL
			} else {
				e["type"] = "sse"
				e["url"] = s.URL
			}
		case fmtAntigravity:
			if s.Transport == "sse" {
				e["type"] = "sse"
			}
			e["serverUrl"] = s.URL
		default:
			e["url"] = s.URL
		}
		if len(s.Headers) > 0 {
			e["headers"] = cloneStringMap(s.Headers)
		}
	} else {
		e["command"] = s.Command
		e["args"] = args
		if format == fmtClaude || format == fmtZCode {
			env := s.Env
			if env == nil {
				env = map[string]string{}
			}
			e["env"] = cloneStringMap(env)
		} else if len(s.Env) > 0 {
			e["env"] = cloneStringMap(s.Env)
		}
	}
	if s.CallTimeout > 0 {
		switch format {
		case fmtClaude, fmtGemini, fmtQwen:
			e["timeout"] = s.CallTimeout * 1000
		case fmtKimi:
			e["toolTimeoutMs"] = s.CallTimeout * 1000
		}
	}
}

func ownedJSONKeys(format mcpFormat) []string {
	switch format {
	case fmtGemini, fmtQwen:
		return []string{"type", "httpUrl", "url", "headers", "command", "args", "env"}
	case fmtCopilot:
		return []string{"type", "url", "headers", "command", "args", "env", "tools"}
	case fmtAntigravity:
		return []string{"type", "serverUrl", "url", "headers", "command", "args", "env"}
	case fmtOpenCode:
		return []string{"type", "url", "headers", "command", "environment", "enabled"}
	default:
		return []string{"type", "transport", "url", "headers", "command", "args", "env"}
	}
}

func mergeJSONMCPEntry(existing, fresh map[string]any, format mcpFormat) map[string]any {
	out := map[string]any{}
	for k, v := range existing {
		out[k] = v
	}
	for _, k := range ownedJSONKeys(format) {
		delete(out, k)
	}
	for k, v := range fresh {
		out[k] = v
	}
	return out
}

// ============================================================================
// Helpers
// ============================================================================

func parseTransport(s MCPServer) (string, error) {
	raw := strings.TrimSpace(s.Transport)
	switch strings.ToLower(raw) {
	case "":
		if strings.TrimSpace(s.URL) != "" && strings.TrimSpace(s.Command) == "" {
			return "http", nil
		}
		return "stdio", nil
	case "stdio":
		return "stdio", nil
	case "http", "streamable-http":
		return "http", nil
	case "sse":
		return "sse", nil
	default:
		return "", fmt.Errorf("invalid transport %q (expected stdio, http, streamable-http, or sse)", raw)
	}
}

func normalizeTransport(s MCPServer) string {
	if t, err := parseTransport(s); err == nil {
		return t
	}
	if strings.TrimSpace(s.URL) != "" && strings.TrimSpace(s.Command) == "" {
		return "http"
	}
	return "stdio"
}

func validateMCPURL(raw string) error {
	s := strings.TrimSpace(raw)
	if s == "" {
		return errors.New("url is required for http/sse MCP server")
	}
	if hasSpaceOrControl(s) {
		return fmt.Errorf("invalid url %q: must not contain whitespace or control characters", s)
	}
	u, err := url.Parse(s)
	if err != nil || u.Opaque != "" {
		return fmt.Errorf("invalid url %q: must be a valid http:// or https:// URL", s)
	}
	switch strings.ToLower(u.Scheme) {
	case "http", "https":
	default:
		return fmt.Errorf("invalid url %q: scheme must be http or https", s)
	}
	if u.Host == "" || strings.HasSuffix(u.Host, ":") {
		return fmt.Errorf("invalid url %q: missing or malformed host", s)
	}
	if !isValidPort(u.Port()) {
		return fmt.Errorf("invalid url %q: port must be between 1 and 65535", s)
	}
	if !isValidMCPHost(u.Hostname()) {
		return fmt.Errorf("invalid url %q: invalid host %q", s, u.Hostname())
	}
	return nil
}

func hasSpaceOrControl(s string) bool {
	for _, r := range s {
		if r <= 0x1f || r == 0x7f || unicode.IsSpace(r) {
			return true
		}
	}
	return false
}

func isValidPort(port string) bool {
	if port == "" {
		return true
	}
	for i := 0; i < len(port); i++ {
		if port[i] < '0' || port[i] > '9' {
			return false
		}
	}
	n, err := strconv.Atoi(port)
	return err == nil && n >= 1 && n <= 65535
}

func isValidMCPHost(host string) bool {
	if host == "" {
		return false
	}
	if addr, err := netip.ParseAddr(host); err == nil {
		return addr.IsValid()
	}
	if strings.Contains(host, ":") {
		return false
	}
	trimmed := strings.TrimSuffix(host, ".")
	if trimmed == "" || len(trimmed) > 253 {
		return false
	}
	labels := strings.Split(trimmed, ".")
	allDigits := true
	for _, label := range labels {
		if len(label) == 0 || len(label) > 63 {
			return false
		}
		if label[0] == '-' || label[len(label)-1] == '-' {
			return false
		}
		for i := 0; i < len(label); i++ {
			c := label[i]
			isDigit := c >= '0' && c <= '9'
			isAlpha := (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z')
			if !isDigit && !isAlpha && c != '-' {
				return false
			}
			if !isDigit {
				allDigits = false
			}
		}
	}
	// Reject all-numeric dotted/single labels that failed netip.ParseAddr (e.g. 999.999.999.999 or 12345).
	return !allDigits
}

func ensureNestedMap(root map[string]any, keys []string) map[string]any {
	cur := root
	for _, k := range keys {
		next, ok := cur[k].(map[string]any)
		if !ok || next == nil {
			next = map[string]any{}
			cur[k] = next
		}
		cur = next
	}
	return cur
}

func cloneStringMap(m map[string]string) map[string]string {
	if m == nil {
		return nil
	}
	out := make(map[string]string, len(m))
	for k, v := range m {
		out[k] = v
	}
	return out
}

func sortedKeys(m map[string]string) []string {
	keys := make([]string, 0, len(m))
	for k := range m {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	return keys
}

func jsonEqual(a, b any) bool {
	if a == nil && b == nil {
		return true
	}
	ba, ea := json.Marshal(a)
	bb, eb := json.Marshal(b)
	return ea == nil && eb == nil && string(ba) == string(bb)
}

func firstString(m map[string]any, keys ...string) string {
	for _, k := range keys {
		if v, ok := m[k].(string); ok && strings.TrimSpace(v) != "" {
			return strings.TrimSpace(v)
		}
	}
	return ""
}

// stripJSONComments strips // and /* */ comments while preserving string literals (for JSONC like Gemini settings.json).
func stripJSONComments(src []byte) []byte {
	var out []byte
	inStr := false
	escaped := false
	for i := 0; i < len(src); i++ {
		c := src[i]
		if inStr {
			out = append(out, c)
			if escaped {
				escaped = false
			} else if c == '\\' {
				escaped = true
			} else if c == '"' {
				inStr = false
			}
			continue
		}
		if c == '"' {
			inStr = true
			out = append(out, c)
			continue
		}
		if c == '/' && i+1 < len(src) {
			if src[i+1] == '/' {
				i += 2
				for i < len(src) && src[i] != '\n' {
					i++
				}
				if i < len(src) {
					out = append(out, '\n')
				}
				continue
			}
			if src[i+1] == '*' {
				i += 2
				for i+1 < len(src) && !(src[i] == '*' && src[i+1] == '/') {
					i++
				}
				i++
				continue
			}
		}
		out = append(out, c)
	}
	return out
}

// acquireMkdirLock implements proper-lockfile-compatible mkdir locking (e.g. for ~/.claude.json).
func acquireMkdirLock(targetPath string, timeout time.Duration) (func(), error) {
	realPath := targetPath
	if r, err := procutil.EvalPath(targetPath); err == nil {
		realPath = r
	}
	lockDir := realPath + ".lock"
	deadline := time.Now().Add(timeout)
	for {
		err := os.Mkdir(lockDir, 0o700)
		if err == nil {
			return func() { _ = procutil.Remove(lockDir) }, nil
		}
		if fi, statErr := os.Stat(lockDir); statErr == nil && time.Since(fi.ModTime()) > 10*time.Second {
			_ = procutil.Remove(lockDir)
			continue
		}
		if time.Now().After(deadline) {
			return nil, fmt.Errorf("timeout waiting for lock %s", lockDir)
		}
		time.Sleep(40 * time.Millisecond)
	}
}
