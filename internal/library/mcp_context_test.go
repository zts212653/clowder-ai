package library

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestContextBuiltinCodexRoundTrip(t *testing.T) {
	t.Parallel()
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	for _, sub := range []string{"memory", "artifacts"} {
		s := MCPServer{Name: "alias", Transport: "stdio", Command: exe, Args: []string{"mcp", sub}, RouteMode: "router", Env: map[string]string{"KEEP": "yes"}}
		lines, err := renderTOMLMCPBlock(fmtCodex, s)
		if err != nil {
			t.Fatal(err)
		}
		raw := strings.Join(lines, "\n")
		if !strings.Contains(raw, `env_vars = ["CLOWDER_AGENT_ID", "CLOWDER_API_URL", "CLOWDER_DATA_PATH", "CLOWDER_TOPIC_ID"]`) || s.EffectiveRouteMode() != RouteModeDirect {
			t.Fatal(raw)
		}
		parsed := readTOMLMCPServersParsed(raw)
		if len(parsed) != 1 || parsed[0].ParseIncomplete || mcpConfigFingerprint(normalizeForCompare(parsed[0].Server), false) != mcpConfigFingerprint(normalizeForCompare(s), false) {
			t.Fatalf("roundtrip: %+v", parsed)
		}
		s.Name = "clowder-" + sub
		s.Local = true
		other := s
		other.Command = filepath.Join(t.TempDir(), filepath.Base(exe))
		extra := s
		extra.Args = []string{"mcp", sub, "extra"}
		for _, bad := range []MCPServer{other, extra} {
			if strings.Contains(strings.Join(renderTOMLStdioLines(fmtCodex, bad), "\n"), "CLOWDER_") || bad.EffectiveRouteMode() != RouteModeRouter {
				t.Fatal(bad)
			}
		}
	}
}

func TestContextBuiltinLegacySync(t *testing.T) {
	t.Parallel()
	home := t.TempDir()
	m := NewManager(filepath.Join(home, "library"), Options{HomeDir: home, DisablePATH: true})
	bin := filepath.Join(home, "bin", "clowder.exe")
	m.SetClowderBin(bin)
	s := MCPServer{Name: "clowder-memory", Command: bin, Transport: "stdio", Args: []string{"mcp", "memory"}, RouteMode: "router", Note: "keep", AllAgents: true}
	if err := m.saveLocked(&Library{MCPRouter: true, MCP: []MCPServer{s}}); err != nil {
		t.Fatal(err)
	}
	res, err := m.Sync()
	if err != nil {
		t.Fatal(err)
	}
	found := false
	for _, p := range res.Problems {
		if p.Kind == "mcp" && p.Item == s.Name && p.Code == ProblemCodeMCPDirectRequired {
			if !strings.Contains(p.Error, s.Name) || !strings.Contains(p.Error, "direct") {
				t.Fatalf("missing direct mode warning: %+v", p)
			}
			found = true
		}
	}
	lib, _, err := readLibraryFromDisk(m.metaPath(), m.resolvedLocale())
	if err != nil || !found || !lib.MCP[0].Local || lib.MCP[0].Note != "keep" {
		t.Fatalf("%v %+v %+v", err, res, lib)
	}
	snap, err := m.RouterSnapshot()
	if err != nil || len(snap.RoutedServersForAgent("codex")) != 0 {
		t.Fatal(err, snap)
	}
	if _, err = m.SetMCPRouterServerMode(s.Name, "router"); err == nil {
		t.Fatal("router accepted")
	}
	if _, err = m.UpsertMCP(s); err == nil {
		t.Fatal("router upsert accepted")
	}
	s.RouteMode = "direct"
	if _, err = m.UpsertBuiltinMCP(s); err != nil {
		t.Fatal(err)
	}
	lib, _, err = readLibraryFromDisk(m.metaPath(), m.resolvedLocale())
	if err != nil || !lib.MCP[0].Local {
		t.Fatal(err, lib)
	}
}
