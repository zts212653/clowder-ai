package library

import (
	"crypto/sha256"
	"encoding/hex"
	"slices"
	"sort"
	"strings"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
)

type mcpEvidence struct {
	MCPObservation
	expected, matched, different, active bool
	sources                              map[string]*MCPObservationSource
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

func dedupeConfigPaths(paths []string) []string {
	var out []string
	seen := make(map[string]bool, len(paths))
	for _, p := range paths {
		if strings.TrimSpace(p) == "" {
			continue
		}
		key := procutil.PathKey(p)
		if seen[key] {
			continue
		}
		seen[key] = true
		out = append(out, p)
	}
	return out
}

func computeMCPSourceFingerprint(name string, paths []string, entriesByPath map[string][]parsedMCPServer, bind func(MCPServer) MCPServer) (fp string, present bool, incomplete bool) {
	ordered := dedupeConfigPaths(paths)
	lines := make([]string, 0, len(ordered))
	for _, p := range ordered {
		var hashes []string
		for _, item := range entriesByPath[procutil.PathKey(p)] {
			if item.Server.Name != name {
				continue
			}
			present = true
			if item.ParseIncomplete {
				incomplete = true
			}
			srv := item.Server
			if bind != nil {
				srv = bind(srv)
			}
			hashes = append(hashes, mcpConfigFingerprint(normalizeForCompare(srv), item.ParseIncomplete))
		}
		sort.Strings(hashes)
		val := "-"
		if len(hashes) > 0 {
			val = strings.Join(hashes, ",")
		}
		lines = append(lines, procutil.PathKey(p)+"\x00"+val)
	}
	sum := sha256.Sum256([]byte("v1\n" + strings.Join(lines, "\n")))
	return "s_" + hex.EncodeToString(sum[:8]), present, incomplete
}

func (obs mcpObservations) record(s MCPServer, incomplete bool, ids []string, path string, routed bool, primaryID string, allPaths []string) (*mcpEvidence, bool) {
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
	diff := o.InLibrary && (incomplete || o.LibraryHash != mcpConfigFingerprint(normalizeForCompare(s), false))
	o.matched = o.matched || !diff
	o.different = o.different || diff
	if primaryID != "" {
		if o.sources == nil {
			o.sources = make(map[string]*MCPObservationSource)
		}
		src := o.sources[primaryID]
		if src == nil {
			src = &MCPObservationSource{
				AgentID:     primaryID,
				ConfigPaths: dedupeConfigPaths(allPaths),
			}
			o.sources[primaryID] = src
		}
		for _, id := range ids {
			if !slices.Contains(src.Agents, id) {
				src.Agents = append(src.Agents, id)
			}
		}
		src.ParseIncomplete = src.ParseIncomplete || incomplete
		src.Different = src.Different || diff
	}
	return o, diff
}

func (obs mcpObservations) setSourceFingerprint(name, primaryID, fp string) {
	if o := obs[name]; o != nil && o.sources != nil {
		if src := o.sources[primaryID]; src != nil {
			src.Fingerprint = fp
		}
	}
}

func buildMCPObservations(obs mcpObservations) []MCPObservation {
	out := make([]MCPObservation, 0, len(obs))
	for _, e := range obs {
		o := e.MCPObservation
		o.Builtin = isBuiltinMCPName(o.Name)
		add := func(ok bool, state string) {
			if ok {
				o.States = append(o.States, state)
			}
		}
		add(o.InLibrary, "in_library")
		add(o.Disabled, "library_disabled")
		add(len(o.Agents) > 0, "external_present")
		add(e.active, "external_still_enabled")
		add(e.different, "external_differs_from_library")
		add(o.ParseIncomplete, "external_unverified")
		add(e.expected && !e.matched, "library_enabled_but_absent")
		add(o.InLibrary && len(o.Agents) == 0, "only_library")
		sort.Strings(o.Agents)
		if len(e.sources) > 0 {
			o.Sources = make([]MCPObservationSource, 0, len(e.sources))
			for _, src := range e.sources {
				cp := *src
				cp.Agents = slices.Clone(src.Agents)
				sort.Strings(cp.Agents)
				cp.ConfigPaths = slices.Clone(src.ConfigPaths)
				o.Sources = append(o.Sources, cp)
			}
			sort.Slice(o.Sources, func(i, j int) bool { return o.Sources[i].AgentID < o.Sources[j].AgentID })
		}
		out = append(out, o)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Name < out[j].Name })
	return out
}
