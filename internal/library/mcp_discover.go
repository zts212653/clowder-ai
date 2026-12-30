package library

import (
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"slices"
	"sort"
	"strings"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
)

// ============================================================================
// Discovery: classify built-in residuals, aggregate external MCP servers,
// and redact credentials before leaving the backend.
// ============================================================================

const redactedPlaceholder = "••••"

var builtinMCPSubcommands = map[string]string{
	"clowder-browser":    "browser",
	"clowder-memory":     "memory",
	"clowder-artifacts":  "artifacts",
	"clowder-web-search": "web-search",
}

var builtinAutoInjectedEnvKeys = map[string]bool{
	"CLOWDER_AGENT_ID":  true,
	"CLOWDER_API_URL":   true,
	"CLOWDER_DATA_PATH": true,
	"CLOWDER_TOPIC_ID":  true,
}

func (s MCPServer) isContextBuiltin() bool {
	if len(s.Args) != 2 || s.Args[0] != "mcp" || (s.Args[1] != "memory" && s.Args[1] != "artifacts") {
		return false
	}
	if transport, err := parseTransport(s); err != nil || transport != "stdio" || !filepath.IsAbs(s.Command) {
		return false
	}
	host := s.hostBin
	if host == "" {
		host, _ = os.Executable()
	}
	return procutil.SamePath(s.Command, host)
}

func (m *Manager) bindContextBuiltin(s MCPServer) MCPServer {
	s.hostBin = m.hostPath()
	if s.isContextBuiltin() {
		s.Local = true
	}
	return s
}

func isBuiltinMCPName(name string) bool {
	_, ok := builtinMCPSubcommands[name]
	return ok
}

func (m *Manager) isBuiltinMCPResidual(srv MCPServer) bool {
	expectedSub, ok := builtinMCPSubcommands[srv.Name]
	if !ok {
		return false
	}
	t := strings.ToLower(strings.TrimSpace(srv.Transport))
	if t != "" && t != "stdio" {
		return false
	}
	if strings.TrimSpace(srv.Command) == "" || len(srv.Args) < 2 {
		return false
	}
	if srv.Args[0] != "mcp" || srv.Args[1] != expectedSub {
		return false
	}
	if expectedSub == "memory" || expectedSub == "artifacts" {
		return m.bindContextBuiltin(srv).isContextBuiltin()
	}
	return m.isClowderExecutable(srv.Command)
}

func (m *Manager) isClowderExecutable(cmd string) bool {
	base := strings.ToLower(strings.TrimSuffix(filepath.Base(strings.TrimSpace(cmd)), ".exe"))
	switch base {
	case "clowder", "clowder-ai-air", "clowder-l":
		return true
	}
	if m != nil && strings.TrimSpace(m.hostPath()) != "" {
		curBase := strings.ToLower(strings.TrimSuffix(filepath.Base(strings.TrimSpace(m.hostPath())), ".exe"))
		if curBase != "" && base == curBase {
			return true
		}
	}
	return false
}

func (m *Manager) isStaleClowderBin(cmd string) bool {
	cmd = strings.TrimSpace(cmd)
	if cmd == "" {
		return true
	}
	if filepath.IsAbs(cmd) {
		if _, err := os.Stat(cmd); err != nil {
			return true
		}
		if cur := m.resolvedClowderBin(); cur != "" && filepath.IsAbs(cur) {
			if _, err := os.Stat(cur); err == nil && !procutil.SamePath(cmd, cur) {
				return true
			}
		}
	}
	return false
}

func (m *Manager) discoverMCPState(lib *Library, targets []*Target) ([]DiscoveredMCP, []DiscoveredMCPGroup, []BuiltinMCPResidual, []MCPObservation) {
	libByName := make(map[string]MCPServer, len(lib.MCP))
	for _, s := range lib.MCP {
		libByName[s.Name] = m.bindContextBuiltin(s)
	}

	obs := newMCPObservations(libByName)
	var discovered []DiscoveredMCP
	residualMap := map[string]*BuiltinMCPResidual{}
	extByName := map[string][]discoveredEntry{}
	libDiffByName := map[string][]discoveredEntry{}
	seenDiscovered := map[string]bool{}

	for _, g := range groupAllMCPTargets(targets) {
		t := g.primary
		ids := make([]string, 0, len(g.members))
		anyInstalled := false
		for _, member := range g.members {
			ids = append(ids, member.ID)
			if member.Installed {
				anyInstalled = true
			}
		}
		routed := lib.MCPRouter && EffectiveAgentRouterMode(lib, t.ID, ids...) != AgentRouterModeDirect
		if anyInstalled {
			obs.expectDirect(ids, routed, libByName)
		}
		allPaths := append([]string{t.MCPPath}, t.MCPAlso...)
		for _, p := range allPaths {
			found := m.readTargetMCPServersCached(t, p)
			for _, item := range found {
				item.Server = m.bindContextBuiltin(item.Server)
				srv := item.Server
				if strings.EqualFold(srv.Name, RouterEntryName) {
					continue
				}
				if t.ID == "codex" && (srv.Name == "computer-use" || srv.Name == "node_repl") {
					continue
				}

				managed := false
				if anyInstalled {
					for _, member := range g.members {
						if member.Installed && slices.Contains(lib.Applied[member.ID].MCP, srv.Name) {
							managed = true
							break
						}
					}
				}
				o, diff := obs.record(item, ids, p, routed && libByName[srv.Name].EffectiveRouteMode() == RouteModeRouter, managed)
				if o.InLibrary {
					if diff && anyInstalled {
						libDiffByName[srv.Name] = append(libDiffByName[srv.Name], discoveredEntry{
							AgentID:         t.ID,
							AgentName:       t.Name,
							Server:          srv,
							ParseIncomplete: item.ParseIncomplete,
						})
					}
					continue
				}

				if m.isBuiltinMCPResidual(srv) {
					res, ok := residualMap[srv.Name]
					if !ok {
						sample := strings.TrimSpace(strings.Join(append([]string{srv.Command}, redactArgs(srv.Args)...), " "))
						res = &BuiltinMCPResidual{
							Name:          srv.Name,
							Agents:        []string{},
							SampleCommand: sample,
						}
						residualMap[srv.Name] = res
					}
					if !slices.Contains(res.Agents, t.ID) {
						res.Agents = append(res.Agents, t.ID)
					}
					if m.isStaleClowderBin(srv.Command) {
						res.StalePath = true
					}
					continue
				}
				if !anyInstalled {
					continue
				}

				discKey := t.ID + "\x00" + srv.Name + "\x00" + mcpConfigFingerprint(normalizeForCompare(srv), item.ParseIncomplete)
				if !seenDiscovered[discKey] {
					seenDiscovered[discKey] = true
					discovered = append(discovered, DiscoveredMCP{
						Name:            srv.Name,
						AgentID:         t.ID,
						AgentName:       t.Name,
						Transport:       normalizeTransport(srv),
						Command:         srv.Command,
						Args:            redactArgs(srv.Args),
						Env:             redactKVMap(srv.Env),
						URL:             redactURL(srv.URL),
						Headers:         redactKVMap(srv.Headers),
						ParseIncomplete: item.ParseIncomplete,
					})
				}
				extByName[srv.Name] = append(extByName[srv.Name], discoveredEntry{
					AgentID:         t.ID,
					AgentName:       t.Name,
					Server:          srv,
					ParseIncomplete: item.ParseIncomplete,
				})
			}
		}
	}

	sort.Slice(discovered, func(i, j int) bool {
		if discovered[i].Name != discovered[j].Name {
			return discovered[i].Name < discovered[j].Name
		}
		return discovered[i].AgentID < discovered[j].AgentID
	})

	residuals := make([]BuiltinMCPResidual, 0, len(residualMap))
	for _, r := range residualMap {
		sort.Strings(r.Agents)
		residuals = append(residuals, *r)
	}
	sort.Slice(residuals, func(i, j int) bool { return residuals[i].Name < residuals[j].Name })

	var groups []DiscoveredMCPGroup
	for name, entries := range extByName {
		groups = append(groups, buildDiscoveredMCPGroup(name, entries, nil))
	}
	for name, entries := range libDiffByName {
		libSrv := libByName[name]
		groups = append(groups, buildDiscoveredMCPGroup(name, entries, &libSrv))
	}
	sort.Slice(groups, func(i, j int) bool {
		if groups[i].InLibrary != groups[j].InLibrary {
			return !groups[i].InLibrary
		}
		return groups[i].Name < groups[j].Name
	})

	return discovered, groups, residuals, buildMCPObservations(obs)
}

type discoveredEntry struct {
	AgentID         string
	AgentName       string
	Server          MCPServer
	ParseIncomplete bool
}

func buildDiscoveredMCPGroup(name string, entries []discoveredEntry, libSrv *MCPServer) DiscoveredMCPGroup {
	grp := DiscoveredMCPGroup{
		Name:      name,
		InLibrary: libSrv != nil,
		Agents:    []string{},
		Variants:  []DiscoveredMCPVariant{},
	}
	byFP := map[string]*DiscoveredMCPVariant{}
	var order []string
	allAgents := map[string]bool{}

	if libSrv != nil {
		norm := normalizeForCompare(*libSrv)
		fp := mcpConfigFingerprint(norm, false)
		v := buildVariant(fp, *libSrv, false)
		v.SameAsLibrary = true
		byFP[fp] = &v
		order = append(order, fp)
		grp.Transport = v.Transport
	}

	for _, e := range entries {
		allAgents[e.AgentID] = true
		norm := normalizeForCompare(e.Server)
		fp := mcpConfigFingerprint(norm, e.ParseIncomplete)
		v, ok := byFP[fp]
		if !ok {
			nv := buildVariant(fp, e.Server, e.ParseIncomplete)
			byFP[fp] = &nv
			v = byFP[fp]
			order = append(order, fp)
		}
		if !slices.Contains(v.Agents, e.AgentID) {
			v.Agents = append(v.Agents, e.AgentID)
		}
		if e.ParseIncomplete {
			grp.ParseIncomplete = true
		}
		if grp.Transport == "" {
			grp.Transport = v.Transport
		}
	}

	for _, fp := range order {
		v := byFP[fp]
		if v.Agents == nil {
			v.Agents = []string{}
		}
		sort.Strings(v.Agents)
		grp.Variants = append(grp.Variants, *v)
	}
	for id := range allAgents {
		grp.Agents = append(grp.Agents, id)
	}
	sort.Strings(grp.Agents)
	if libSrv != nil {
		grp.HasDiff = true
	} else {
		grp.HasDiff = len(grp.Variants) > 1
	}
	return grp
}

func buildVariant(fp string, srv MCPServer, parseIncomplete bool) DiscoveredMCPVariant {
	return DiscoveredMCPVariant{
		ID:              fp,
		Agents:          []string{},
		Transport:       normalizeTransport(srv),
		Command:         srv.Command,
		Args:            redactArgs(srv.Args),
		URL:             redactURL(srv.URL),
		EnvKeys:         sortedKeysOrNil(srv.Env),
		EnvSummary:      redactKVMap(srv.Env),
		HeaderKeys:      sortedKeysOrNil(srv.Headers),
		HeaderSummary:   redactKVMap(srv.Headers),
		ParseIncomplete: parseIncomplete,
	}
}

func normalizeForCompare(srv MCPServer) MCPServer {
	cp := cloneMCPServer(srv)
	cp.Transport = normalizeTransport(cp)
	if srv.isContextBuiltin() {
		for k := range builtinAutoInjectedEnvKeys {
			delete(cp.Env, k)
		}
	}
	return cp
}

func mcpConfigFingerprint(srv MCPServer, parseIncomplete bool) string {
	h := sha256.New()
	write := func(s string) {
		_, _ = h.Write([]byte(s))
		_, _ = h.Write([]byte{0})
	}
	write(normalizeTransport(srv))
	write(srv.Command)
	for _, a := range srv.Args {
		write("arg:" + a)
	}
	write("url:" + srv.URL)
	if srv.StartupTimeout > 0 {
		write("st:" + itoa(srv.StartupTimeout))
	}
	if srv.CallTimeout > 0 {
		write("ct:" + itoa(srv.CallTimeout))
	}
	for _, k := range sortedKeys(srv.Env) {
		write("env:" + k + "=" + srv.Env[k])
	}
	for _, k := range sortedKeys(srv.Headers) {
		write("hdr:" + k + "=" + srv.Headers[k])
	}
	if parseIncomplete {
		write("incomplete:1")
	}
	return "v_" + hex.EncodeToString(h.Sum(nil)[:8])
}

func itoa(n int) string {
	if n == 0 {
		return "0"
	}
	var buf [20]byte
	i := len(buf)
	for n > 0 {
		i--
		buf[i] = byte('0' + n%10)
		n /= 10
	}
	return string(buf[i:])
}

func sortedKeysOrNil(m map[string]string) []string {
	if len(m) == 0 {
		return nil
	}
	return sortedKeys(m)
}

var sensitiveKeyWords = map[string]bool{
	"key":           true,
	"apikey":        true,
	"token":         true,
	"secret":        true,
	"pass":          true,
	"password":      true,
	"passwd":        true,
	"pwd":           true,
	"auth":          true,
	"authorization": true,
	"credential":    true,
	"credentials":   true,
	"bearer":        true,
	"cookie":        true,
	"session":       true,
	"sig":           true,
	"signature":     true,
	"signing":       true,
}

func splitKeyWords(s string) []string {
	var words []string
	var buf strings.Builder
	flush := func() {
		if buf.Len() > 0 {
			words = append(words, strings.ToLower(buf.String()))
			buf.Reset()
		}
	}
	rs := []rune(s)
	for i, r := range rs {
		isAlphaNum := (r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9')
		if !isAlphaNum {
			flush()
			continue
		}
		isUpper := r >= 'A' && r <= 'Z'
		if isUpper && buf.Len() > 0 {
			prev := rs[i-1]
			prevLower := prev >= 'a' && prev <= 'z'
			prevDigit := prev >= '0' && prev <= '9'
			nextLower := i+1 < len(rs) && rs[i+1] >= 'a' && rs[i+1] <= 'z'
			prevUpper := prev >= 'A' && prev <= 'Z'
			if prevLower || prevDigit || (prevUpper && nextLower) {
				flush()
			}
		}
		buf.WriteRune(r)
	}
	flush()
	return words
}

func isSensitiveKey(k string) bool {
	for _, w := range splitKeyWords(k) {
		if sensitiveKeyWords[w] {
			return true
		}
	}
	return false
}

func isSensitiveAuthScheme(v string) bool {
	lv := strings.ToLower(strings.TrimSpace(v))
	return strings.HasPrefix(lv, "bearer ") || strings.HasPrefix(lv, "basic ")
}

func redactSecretValue(v string) string {
	if v == "" {
		return ""
	}
	if envRefWhole.MatchString(v) || envRefBearer.MatchString(v) {
		return v
	}
	return redactedPlaceholder
}

func redactHeaderPair(raw string) (string, bool) {
	name, val, ok := strings.Cut(raw, ":")
	if !ok {
		return raw, false
	}
	trimVal := strings.TrimSpace(val)
	if !isSensitiveKey(strings.TrimSpace(name)) && !isSensitiveAuthScheme(trimVal) {
		return raw, true
	}
	return name + ": " + redactSecretValue(trimVal), true
}

// redactKVMap masks sensitive keys, Bearer/Basic auth values, and URL credentials
// while leaving non-sensitive values and pure env references untouched.
func redactKVMap(m map[string]string) map[string]string {
	if len(m) == 0 {
		return nil
	}
	out := make(map[string]string, len(m))
	for k, v := range m {
		switch {
		case isSensitiveKey(k) || isSensitiveAuthScheme(v):
			out[k] = redactSecretValue(v)
		case strings.Contains(v, "://"):
			out[k] = redactURL(v)
		default:
			out[k] = v
		}
	}
	return out
}

// redactURL masks URL userinfo and sensitive query parameter values directly on
// the raw string so non-sensitive bytes are untouched and placeholders are never
// percent-encoded as %E2%80%A2.
func redactURL(raw string) string {
	if raw == "" {
		return ""
	}
	schemeEnd := strings.Index(raw, "://")
	if schemeEnd < 0 {
		return raw
	}
	authStart := schemeEnd + 3
	authEnd := len(raw)
	if idx := strings.IndexAny(raw[authStart:], "/?#"); idx >= 0 {
		authEnd = authStart + idx
	}

	var b strings.Builder
	b.Grow(len(raw))
	b.WriteString(raw[:authStart])

	authority := raw[authStart:authEnd]
	if atIdx := strings.LastIndex(authority, "@"); atIdx >= 0 {
		b.WriteString(redactedPlaceholder)
		b.WriteString(authority[atIdx:])
	} else {
		b.WriteString(authority)
	}

	rest := raw[authEnd:]
	qIdx := strings.IndexByte(rest, '?')
	if qIdx < 0 {
		b.WriteString(rest)
		return b.String()
	}
	hashIdx := strings.IndexByte(rest[qIdx:], '#')
	if hashIdx >= 0 {
		hashIdx += qIdx
	} else {
		hashIdx = len(rest)
	}

	b.WriteString(rest[:qIdx+1])
	query := rest[qIdx+1 : hashIdx]
	for i, part := range strings.Split(query, "&") {
		if i > 0 {
			b.WriteByte('&')
		}
		k, v, hasEq := strings.Cut(part, "=")
		if !hasEq || v == "" {
			b.WriteString(part)
			continue
		}
		decodedKey, err := url.QueryUnescape(k)
		if err != nil {
			decodedKey = k
		}
		if !isSensitiveKey(decodedKey) {
			b.WriteString(part)
			continue
		}
		b.WriteString(k)
		b.WriteByte('=')
		b.WriteString(redactSecretValue(v))
	}
	b.WriteString(rest[hashIdx:])
	return b.String()
}

// redactArgs masks sensitive CLI flags (--token=..., --api-key xxx, KEY=VAL),
// sensitive HTTP headers (--header / -H), and URLs carrying credentials.
func redactArgs(args []string) []string {
	if len(args) == 0 {
		return nil
	}
	out := slices.Clone(args)
	for i := 0; i < len(out); i++ {
		a := out[i]
		if a == "--header" || a == "-H" {
			if i+1 < len(out) {
				if redacted, ok := redactHeaderPair(out[i+1]); ok {
					out[i+1] = redacted
				} else {
					out[i+1] = redactSecretValue(out[i+1])
				}
				i++
			}
			continue
		}
		if k, v, ok := strings.Cut(a, "="); ok && !strings.Contains(k, "://") {
			if k == "--header" || k == "-H" {
				if redacted, hok := redactHeaderPair(v); hok {
					out[i] = k + "=" + redacted
				} else {
					out[i] = k + "=" + redactSecretValue(v)
				}
				continue
			}
			if isSensitiveKey(k) {
				out[i] = k + "=" + redactSecretValue(v)
				continue
			}
			if strings.Contains(v, "://") {
				out[i] = k + "=" + redactURL(v)
				continue
			}
		}
		if strings.Contains(a, "://") {
			out[i] = redactURL(a)
			continue
		}
		if strings.HasPrefix(a, "-") && isSensitiveKey(a) && i+1 < len(out) && !strings.HasPrefix(out[i+1], "-") {
			out[i+1] = redactSecretValue(out[i+1])
			i++
		}
	}
	return out
}

func redactMCPServerForView(srv MCPServer) MCPServer {
	cp := cloneMCPServer(srv)
	cp.Args = redactArgs(cp.Args)
	cp.URL = redactURL(cp.URL)
	cp.Env = redactKVMap(cp.Env)
	cp.Headers = redactKVMap(cp.Headers)
	return cp
}

func containsRedactedToken(s string) bool {
	return strings.Contains(s, redactedPlaceholder) || strings.Contains(strings.ToLower(s), "%e2%80%a2")
}

// rejectRedactedPlaceholders prevents masked placeholder tokens (raw or URL-encoded)
// from ever being persisted into library.json on either create or update.
func rejectRedactedPlaceholders(srv MCPServer) error {
	if containsRedactedToken(srv.URL) {
		return fmt.Errorf("url contains a redacted placeholder; please re-enter the credential")
	}
	if containsRedactedToken(srv.Command) {
		return fmt.Errorf("command contains a redacted placeholder; please re-enter the command")
	}
	for i, a := range srv.Args {
		if containsRedactedToken(a) {
			return fmt.Errorf("arg at position %d contains a redacted placeholder; please re-enter the credential", i)
		}
	}
	for k, v := range srv.Env {
		if containsRedactedToken(k) || containsRedactedToken(v) {
			return fmt.Errorf("env %q contains a redacted placeholder; please re-enter the credential", k)
		}
	}
	for k, v := range srv.Headers {
		if containsRedactedToken(k) || containsRedactedToken(v) {
			return fmt.Errorf("header %q contains a redacted placeholder; please re-enter the credential", k)
		}
	}
	return nil
}

func targetMCPCacheKey(t *Target, path string) string {
	if t == nil {
		return "\x00" + procutil.PathKey(path)
	}
	var b strings.Builder
	b.WriteString(string(t.MCPFormat))
	if len(t.MCPKeyPath) > 0 {
		b.WriteByte('\x00')
		b.WriteString(strings.Join(t.MCPKeyPath, "."))
	}
	if t.ReadMCPHook != nil {
		b.WriteString("\x00hook:")
		b.WriteString(t.ID)
	}
	b.WriteByte('\x00')
	b.WriteString(procutil.PathKey(path))
	return b.String()
}

func (m *Manager) readTargetMCPServersCached(t *Target, path string) []parsedMCPServer {
	if m.mcpFileCache == nil {
		return readTargetMCPServersParsed(t, path)
	}
	key := targetMCPCacheKey(t, path)
	srvs, _ := m.mcpFileCache.getOrLoad(key, path, func() ([]parsedMCPServer, bool) {
		return readTargetMCPServersParsed(t, path), true
	})
	return srvs
}

func (m *Manager) invalidateTargetMCPFileCache(t *Target, path string) {
	if m.mcpFileCache == nil {
		return
	}
	m.mcpFileCache.delete(targetMCPCacheKey(t, path))
}
