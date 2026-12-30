package library

import (
	"slices"
	"sort"
)

type mcpEvidence struct {
	MCPObservation
	expected, matched, different, active, unmanaged bool
}
type mcpObservations map[string]*mcpEvidence

func newMCPObservations(servers map[string]MCPServer) mcpObservations {
	obs := make(mcpObservations, len(servers))
	for name, s := range servers {
		obs[name] = &mcpEvidence{MCPObservation: MCPObservation{Name: name, InLibrary: true, Disabled: s.Disabled, Local: s.Local, LibraryHash: mcpConfigFingerprint(normalizeForCompare(s), false)}}
	}
	return obs
}

// Routed servers need no separate entry in that client's configuration.
func (obs mcpObservations) expectDirect(ids []string, routed bool, servers map[string]MCPServer) {
	for name, s := range servers {
		if s.Disabled || obs[name].expected || (routed && s.EffectiveRouteMode() == RouteModeRouter) {
			continue
		}
		for _, id := range ids {
			if s.AllAgents || slices.Contains(s.Agents, id) {
				obs[name].expected = true
				break
			}
		}
	}
}

func (obs mcpObservations) record(item parsedMCPServer, ids []string, path string, routed, managed bool) (*mcpEvidence, bool) {
	s, incomplete := item.Server, item.ParseIncomplete
	o := obs[s.Name]
	if o == nil {
		o = &mcpEvidence{MCPObservation: MCPObservation{Name: s.Name}}
		obs[s.Name] = o
	}
	if o.ConfigPath == "" {
		o.ConfigPath = path
	}
	for _, id := range ids {
		if !slices.Contains(o.Agents, id) {
			o.Agents = append(o.Agents, id)
		}
	}
	o.ParseIncomplete = o.ParseIncomplete || incomplete
	o.active = o.active || (!incomplete && (!o.InLibrary || o.Disabled || !routed))
	o.unmanaged = o.unmanaged || !managed
	diff := o.InLibrary && (incomplete || o.LibraryHash != mcpConfigFingerprint(normalizeForCompare(s), false))
	o.matched = o.matched || !diff
	o.different = o.different || diff
	return o, diff
}

func buildMCPObservations(obs mcpObservations) []MCPObservation {
	out := make([]MCPObservation, 0, len(obs))
	for _, e := range obs {
		o := e.MCPObservation
		add := func(ok bool, state string) {
			if ok {
				o.States = append(o.States, state)
			}
		}
		add(o.InLibrary, "in_library")
		add(o.Disabled, "library_disabled")
		add(len(o.Agents) > 0, "external_present")
		add(e.unmanaged, "external_unmanaged")
		add(e.active, "external_still_enabled")
		add(e.different, "external_differs_from_library")
		add(o.ParseIncomplete, "external_unverified")
		add(e.expected && !e.matched, "library_enabled_but_absent")
		add(o.InLibrary && len(o.Agents) == 0, "only_library")
		sort.Strings(o.Agents)
		out = append(out, o)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Name < out[j].Name })
	return out
}
