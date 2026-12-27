package library

import (
	"fmt"
	"os"
	"slices"
	"strings"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
)

// NativeLazyTarget reports whether a CLI natively lazy-loads or searches its own MCP tools,
// so passthrough avoids double-searching while still sharing the router's process pool.
func NativeLazyTarget(id string) bool {
	norm := strings.ToLower(strings.TrimSpace(id))
	switch norm {
	case "antigravity", "agy", "claude", "pi":
		return true
	}
	for _, sp := range snapshotPluginTargets() {
		if sp.ID == norm && sp.NativeLazyMCP {
			return true
		}
	}
	return false
}

// DefaultAgentRouterMode returns the recommended default router mode for a CLI target.
func DefaultAgentRouterMode(id string) string {
	if NativeLazyTarget(id) {
		return AgentRouterModePassthrough
	}
	return AgentRouterModeOnDemand
}

// NormalizeRouteMode validates and normalizes a per-server routeMode value.
func NormalizeRouteMode(raw string) (string, error) {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "":
		return "", nil
	case RouteModeRouter:
		return RouteModeRouter, nil
	case RouteModeDirect:
		return RouteModeDirect, nil
	default:
		return "", fmt.Errorf("invalid route mode %q (expected router or direct)", raw)
	}
}

// NormalizeAgentRouterMode validates and normalizes a per-agent router mode value.
func NormalizeAgentRouterMode(raw string) (string, error) {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "", "auto", "default":
		return "", nil
	case AgentRouterModeOnDemand, "on-demand", "search":
		return AgentRouterModeOnDemand, nil
	case AgentRouterModePassthrough, "full":
		return AgentRouterModePassthrough, nil
	case AgentRouterModeDirect:
		return AgentRouterModeDirect, nil
	default:
		return "", fmt.Errorf("invalid agent router mode %q (expected ondemand, passthrough, direct, or default)", raw)
	}
}

// IsRouterSelfServer detects an MCP server definition pointing at Clowder's own router
// so the router never tries to route itself recursively.
func IsRouterSelfServer(s MCPServer) bool {
	if strings.EqualFold(strings.TrimSpace(s.Name), RouterEntryName) {
		return true
	}
	if s.Remote() {
		u := strings.ToLower(strings.TrimSpace(s.URL))
		return strings.Contains(u, "/api/v1/mcp/router")
	}
	if len(s.Args) >= 2 && strings.EqualFold(strings.TrimSpace(s.Args[0]), "mcp") && strings.EqualFold(strings.TrimSpace(s.Args[1]), "router") {
		return true
	}
	return false
}

// EffectiveRouteMode returns whether a library MCP server is routed or kept direct.
// `clowder-browser` defaults to direct when unset so each agent session keeps its own browser tab pool.
func (s MCPServer) EffectiveRouteMode() string {
	if IsRouterSelfServer(s) || s.isContextBuiltin() {
		return RouteModeDirect
	}
	switch strings.ToLower(strings.TrimSpace(s.RouteMode)) {
	case RouteModeDirect:
		return RouteModeDirect
	case RouteModeRouter:
		return RouteModeRouter
	default:
		if s.Name == "clowder-browser" {
			return RouteModeDirect
		}
		return RouteModeRouter
	}
}

// EffectiveAgentRouterMode resolves the active router mode for one agent ID (checking twins if provided).
func EffectiveAgentRouterMode(lib *Library, id string, twins ...string) string {
	id = strings.ToLower(strings.TrimSpace(id))
	if lib != nil && len(lib.MCPRouterAgents) > 0 {
		if v := strings.TrimSpace(lib.MCPRouterAgents[id]); v != "" {
			return v
		}
		for _, tw := range twins {
			tw = strings.ToLower(strings.TrimSpace(tw))
			if v := strings.TrimSpace(lib.MCPRouterAgents[tw]); v != "" {
				return v
			}
		}
	}
	return DefaultAgentRouterMode(id)
}

func (m *Manager) resolvedClowderBin() string {
	if bin := m.hostPath(); bin != "" {
		return bin
	}
	exe, err := os.Executable()
	if err != nil || strings.TrimSpace(exe) == "" {
		return "clowder"
	}
	if real, err := procutil.EvalPath(exe); err == nil && real != "" {
		return real
	}
	return exe
}

func (m *Manager) notifyRouterChanged() {
	m.mu.RLock()
	cb := m.onRouterChange
	m.mu.RUnlock()
	if cb != nil {
		cb()
	}
}

// SetMCPRouter toggles the global MCP Router master switch and re-syncs all installed agents.
func (m *Manager) SetMCPRouter(enabled bool) (SyncResult, error) {
	res, err := m.mutateAndSync(syncMCPOnly, func(lib *Library) error {
		lib.MCPRouter = enabled
		return nil
	})
	if err == nil {
		m.notifyRouterChanged()
	}
	return res, err
}

// SetMCPRouterServerMode switches one library MCP server between "router" and "direct".
func (m *Manager) SetMCPRouterServerMode(name, mode string) (SyncResult, error) {
	norm, err := NormalizeRouteMode(mode)
	if err != nil {
		return SyncResult{}, err
	}
	if norm == "" {
		norm = RouteModeRouter
	}
	res, err := m.mutateAndSync(syncMCPOnly, func(lib *Library) error {
		for i := range lib.MCP {
			if lib.MCP[i].Name != name {
				continue
			}
			if norm == RouteModeRouter && IsRouterSelfServer(lib.MCP[i]) {
				return fmt.Errorf("MCP server %q cannot be routed into itself", name)
			}
			if norm == RouteModeRouter && lib.MCP[i].isContextBuiltin() {
				return fmt.Errorf("MCP server %q requires direct session context", name)
			}
			lib.MCP[i].RouteMode = norm
			return nil
		}
		return fmt.Errorf("MCP server %q not found", name)
	})
	if err == nil {
		m.notifyRouterChanged()
	}
	return res, err
}

// SetMCPRouterAgentMode sets a per-agent router policy ("ondemand", "passthrough", "direct", or "" for default).
// Twin targets sharing the same config file (e.g. agy & antigravity) are updated together.
func (m *Manager) SetMCPRouterAgentMode(agentID, mode string) (SyncResult, error) {
	agentID = strings.ToLower(strings.TrimSpace(agentID))
	if agentID == "" {
		return SyncResult{}, fmt.Errorf("agent id is required")
	}
	norm, err := NormalizeAgentRouterMode(mode)
	if err != nil {
		return SyncResult{}, err
	}
	res, err := m.mutateAndSync(syncMCPOnly, func(lib *Library) error {
		targets := m.targets()
		ids := []string{agentID}
		for _, t := range targets {
			if t.ID == agentID {
				ids = append(ids, t.SameAs...)
				break
			}
		}
		if lib.MCPRouterAgents == nil {
			lib.MCPRouterAgents = map[string]string{}
		}
		for _, id := range ids {
			if norm == "" {
				delete(lib.MCPRouterAgents, id)
			} else {
				lib.MCPRouterAgents[id] = norm
			}
		}
		return nil
	})
	if err == nil {
		m.notifyRouterChanged()
	}
	return res, err
}

// ResetMCPRouterAgentModes clears all per-agent overrides back to smart defaults.
func (m *Manager) ResetMCPRouterAgentModes() (SyncResult, error) {
	res, err := m.mutateAndSync(syncMCPOnly, func(lib *Library) error {
		lib.MCPRouterAgents = nil
		return nil
	})
	if err == nil {
		m.notifyRouterChanged()
	}
	return res, err
}

// RouterSnapshot holds a consistent read-only view of library MCP routing state for the router runtime.
type RouterSnapshot struct {
	Enabled    bool
	Servers    []MCPServer
	AgentModes map[string]string
	Twins      map[string][]string
}

// RouterSnapshot returns a consistent snapshot of MCP Router state for the runtime handler.
func (m *Manager) RouterSnapshot() (RouterSnapshot, error) {
	loc := m.resolvedLocale()
	m.mu.RLock()
	lib, _, err := m.loadReadOnlyLocked(loc)
	hostBin := m.hostPath()
	m.mu.RUnlock()
	if err != nil {
		return RouterSnapshot{}, err
	}
	targets := m.targets()
	twins := make(map[string][]string, len(targets))
	modes := make(map[string]string, len(targets))
	for _, t := range targets {
		if len(t.SameAs) > 0 {
			twins[t.ID] = slices.Clone(t.SameAs)
		}
		modes[t.ID] = EffectiveAgentRouterMode(lib, t.ID, t.SameAs...)
	}
	for id, mode := range lib.MCPRouterAgents {
		if _, ok := modes[id]; !ok && strings.TrimSpace(mode) != "" {
			modes[id] = mode
		}
	}
	srvs := make([]MCPServer, len(lib.MCP))
	for i, srv := range lib.MCP {
		srvs[i] = cloneMCPServer(srv)
		srvs[i].hostBin = hostBin
	}
	return RouterSnapshot{
		Enabled:    lib.MCPRouter,
		Servers:    srvs,
		AgentModes: modes,
		Twins:      twins,
	}, nil
}

// RoutedServersForAgent returns the enabled library MCP servers that should be served behind
// the router for agentID (empty agentID means all enabled routed servers).
func (s RouterSnapshot) RoutedServersForAgent(agentID string) []MCPServer {
	if !s.Enabled {
		return nil
	}
	agentID = strings.ToLower(strings.TrimSpace(agentID))
	if agentID != "" {
		mode := s.ModeForAgent(agentID)
		if mode == AgentRouterModeDirect {
			return nil
		}
	}
	matchIDs := []string{agentID}
	if agentID != "" {
		matchIDs = append(matchIDs, s.Twins[agentID]...)
	}
	var out []MCPServer
	for _, srv := range s.Servers {
		if srv.Disabled || srv.EffectiveRouteMode() != RouteModeRouter {
			continue
		}
		if agentID == "" || srv.AllAgents {
			out = append(out, srv)
			continue
		}
		for _, id := range matchIDs {
			if slices.Contains(srv.Agents, id) {
				out = append(out, srv)
				break
			}
		}
	}
	return out
}

// ModeForAgent returns the effective router mode for agentID.
func (s RouterSnapshot) ModeForAgent(agentID string) string {
	agentID = strings.ToLower(strings.TrimSpace(agentID))
	if agentID == "" {
		return AgentRouterModeOnDemand
	}
	if mode, ok := s.AgentModes[agentID]; ok && mode != "" {
		return mode
	}
	for _, tw := range s.Twins[agentID] {
		if mode, ok := s.AgentModes[tw]; ok && mode != "" {
			return mode
		}
	}
	return DefaultAgentRouterMode(agentID)
}

func buildRouterView(lib *Library, allTargets []*Target, statsFn func() map[string]MCPRouterServerInfo) MCPRouterView {
	agents := make(map[string]string, len(allTargets))
	nativeLazy := make(map[string]bool, len(allTargets))
	for _, t := range allTargets {
		if t.MCPPath == "" {
			continue
		}
		agents[t.ID] = EffectiveAgentRouterMode(lib, t.ID, t.SameAs...)
		if NativeLazyTarget(t.ID) {
			nativeLazy[t.ID] = true
		}
	}
	var stats map[string]MCPRouterServerInfo
	if statsFn != nil {
		stats = statsFn()
	}
	return MCPRouterView{
		Enabled:     lib.MCPRouter,
		EntryName:   RouterEntryName,
		Agents:      agents,
		NativeLazy:  nativeLazy,
		ServerTools: stats,
	}
}
