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
	lib, _, err := m.loadReadOnly(loc)
	hostBin := m.hostPath()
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
