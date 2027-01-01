package library

import (
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"github.com/BurntSushi/toml"
)

func TestParseTOMLSectionsArrayTableBoundaries(t *testing.T) {
	t.Parallel()
	raw := "\xef\xbb\xbf" + `[mcp_servers.demo]
command = "npx"
args = ["-y", "demo"]

[[rules]] # trailing comment
name = "r1"

  [[rules]]
  name = "r2"

[[nested."quoted.part"]] # comment with ] inside
enabled = true
matrix = [
  ["a"],
  ["b"]
]

[ui]
theme = "quiet"
`
	lines := strings.Split(strings.TrimRight(raw, "\n"), "\n")
	sections := parseTOMLSections(lines)
	if len(sections) != 2 {
		t.Fatalf("expected 2 standard sections ([mcp_servers.demo] and [ui]), got %d: %+v", len(sections), sections)
	}
	if sections[0].key != "mcp_servers.demo" {
		t.Fatalf("section[0].key = %q, want mcp_servers.demo", sections[0].key)
	}
	if got := strings.TrimSpace(lines[sections[0].end]); !strings.HasPrefix(got, "[[rules]]") {
		t.Fatalf("section[0] must end at first [[rules]] line, got end=%d (%q)", sections[0].end, got)
	}
	if sections[1].key != "ui" || sections[1].end != len(lines) {
		t.Fatalf("unexpected section[1]: %+v", sections[1])
	}

	// Verify readTOMLMCPServersParsed does not swallow [[rules]] keys into demo or mark it incomplete.
	parsed := readTOMLMCPServersParsed(raw)
	if len(parsed) != 1 || parsed[0].Server.Name != "demo" || parsed[0].ParseIncomplete {
		t.Fatalf("expected clean parse of demo without ParseIncomplete, got %+v", parsed)
	}
}

func TestParseTOMLTableHeaderEdgeCases(t *testing.T) {
	t.Parallel()
	cases := []struct {
		line    string
		wantKey string
		wantArr bool
		wantOK  bool
	}{
		{line: "[mcp_servers.demo]", wantKey: "mcp_servers.demo", wantOK: true},
		{line: `  [mcp_servers."my.tool"] # note`, wantKey: `mcp_servers."my.tool"`, wantOK: true},
		{line: "[[rules]]", wantKey: "rules", wantArr: true, wantOK: true},
		{line: "  [[rules]]  # keep me", wantKey: "rules", wantArr: true, wantOK: true},
		{line: `[[a.b.'c.d']]`, wantKey: `a.b.'c.d'`, wantArr: true, wantOK: true},
		{line: `[mcp_servers."a\"#b"] # note`, wantKey: `mcp_servers."a\"#b"`, wantOK: true},
		{line: `[a.'x\'] # literal strings have no escapes`, wantKey: `a.'x\'`, wantOK: true},
		{line: "[]", wantOK: false},
		{line: "[[]]", wantOK: false},
		{line: `["a", "b"]`, wantOK: false},
		{line: "[[1, 2]]", wantOK: false},
		{line: "[unclosed", wantOK: false},
		{line: "[[unclosed]", wantOK: false},
		{line: "key = [1, 2]", wantOK: false},
	}
	for _, tc := range cases {
		key, isArr, ok := parseTOMLTableHeader(tc.line)
		if ok != tc.wantOK || isArr != tc.wantArr || key != tc.wantKey {
			t.Errorf("parseTOMLTableHeader(%q) = (%q, %v, %v), want (%q, %v, %v)",
				tc.line, key, isArr, ok, tc.wantKey, tc.wantArr, tc.wantOK)
		}
	}
}

func TestTOMLArrayTablesPreservedAcrossAddUpdateRemoveAndTakeover(t *testing.T) {
	t.Parallel()
	home := t.TempDir()
	libDir := filepath.Join(home, ".clowder-l", "library")
	codexDir := filepath.Join(home, ".codex")
	if err := os.MkdirAll(codexDir, 0o755); err != nil {
		t.Fatal(err)
	}
	codexPath := filepath.Join(codexDir, "config.toml")
	const prefix = `model = "gpt-5"
developer_instructions = """
Example:


` + "   " + `
[mcp_servers.demo]
[mcp_servers.extra]
\"\"\"
line cont \
quoted """"
literal_instructions = '''
[mcp_servers.demo]
C:\path\'''
literal_5q = '''
[mcp_servers.extra]
end'''''
inline_triple = """[mcp_servers.extra]""" # comment """
q1 = '"""'
q2 = "'''"
prompts = [
  """
[mcp_servers.demo]
""", """
[mcp_servers.extra]
"""
]

`
	orig := prefix + `[mcp_servers.demo]
command = "npx"
args = ["-y", """
[fake]
"""]

[[rules]] # inline comment
name = "r1"

  [[rules]]
  name = "r2"

[ui]
theme = "quiet"
`
	if err := os.WriteFile(codexPath, []byte(orig), 0o600); err != nil {
		t.Fatal(err)
	}

	mgr := NewManager(libDir, Options{HomeDir: home, DisablePATH: true})

	assertArrayTablesIntact := func(stage string, wantServers ...string) {
		t.Helper()
		b, err := os.ReadFile(codexPath)
		if err != nil {
			t.Fatalf("%s: read config.toml: %v", stage, err)
		}
		got := string(b)
		if _, err := toml.Decode(got, &struct{}{}); err != nil {
			t.Fatalf("%s: invalid TOML: %v\n%s", stage, err, got)
		}
		if !strings.HasPrefix(got, prefix) {
			t.Fatalf("%s: multiline prefix altered:\n%s", stage, got)
		}
		for _, want := range []string{
			"[[rules]] # inline comment",
			`name = "r1"`,
			"  [[rules]]",
			`  name = "r2"`,
			"[ui]",
			`theme = "quiet"`,
		} {
			if !strings.Contains(got, want) {
				t.Fatalf("%s: config.toml lost %q:\n%s", stage, want, got)
			}
		}
		parsed := readTOMLMCPServersParsed(got)
		gotNames := make([]string, len(parsed))
		for i, p := range parsed {
			gotNames[i] = p.Server.Name
		}
		if !slices.Equal(gotNames, wantServers) {
			t.Fatalf("%s: parsed MCP servers = %v, want %v\n%s", stage, gotNames, wantServers, got)
		}
	}

	// 1. Takeover existing demo (must preserve [[rules]] blocks immediately following it).
	if _, err := mgr.TakeoverDiscoveredMCP("demo", "codex", "", []string{"codex"}); err != nil {
		t.Fatalf("TakeoverDiscoveredMCP failed: %v", err)
	}
	assertArrayTablesIntact("after takeover", "demo")

	// 2. Update demo via UpsertMCP.
	if _, err := mgr.UpsertMCP(MCPServer{
		Name:      "demo",
		Transport: "stdio",
		Command:   "npx",
		Args:      []string{"-y", "demo2"},
		Agents:    []string{"codex"},
	}); err != nil {
		t.Fatalf("UpsertMCP update demo failed: %v", err)
	}
	assertArrayTablesIntact("after update", "demo")
	if b, _ := os.ReadFile(codexPath); !strings.Contains(string(b), `"demo2"`) {
		t.Fatalf("expected demo2 after update:\n%s", string(b))
	}

	// 3. Add another MCP server while [[rules]] sits between sections.
	if _, err := mgr.UpsertMCP(MCPServer{
		Name:      "extra",
		Transport: "stdio",
		Command:   "echo",
		Args:      []string{"hi"},
		Agents:    []string{"codex"},
	}); err != nil {
		t.Fatalf("UpsertMCP add extra failed: %v", err)
	}
	assertArrayTablesIntact("after add extra", "demo", "extra")

	// 4. Remove demo (must remove only [mcp_servers.demo], keeping [[rules]], [ui], and [mcp_servers.extra]).
	if _, err := mgr.DeleteMCP("demo"); err != nil {
		t.Fatalf("DeleteMCP(demo) failed: %v", err)
	}
	assertArrayTablesIntact("after delete demo", "extra")
}

func TestTOMLArrayTableAtEOFAndAfterSubtablePreserved(t *testing.T) {
	t.Parallel()
	home := t.TempDir()
	libDir := filepath.Join(home, ".clowder-l", "library")
	codexDir := filepath.Join(home, ".codex")
	if err := os.MkdirAll(codexDir, 0o755); err != nil {
		t.Fatal(err)
	}
	codexPath := filepath.Join(codexDir, "config.toml")
	orig := `[mcp_servers.demo]
command = "npx"
args = ["-y", "demo"]

[mcp_servers.demo.env]
FOO = "bar"

[[mcp_rules]]
action = "allow"
`
	if err := os.WriteFile(codexPath, []byte(orig), 0o600); err != nil {
		t.Fatal(err)
	}

	mgr := NewManager(libDir, Options{HomeDir: home, DisablePATH: true})
	if _, err := mgr.TakeoverDiscoveredMCP("demo", "codex", "", []string{"codex"}); err != nil {
		t.Fatalf("TakeoverDiscoveredMCP failed: %v", err)
	}
	if _, err := mgr.DeleteMCP("demo"); err != nil {
		t.Fatalf("DeleteMCP failed: %v", err)
	}
	b, err := os.ReadFile(codexPath)
	if err != nil {
		t.Fatal(err)
	}
	got := string(b)
	if !strings.Contains(got, "[[mcp_rules]]") || !strings.Contains(got, `action = "allow"`) {
		t.Fatalf("EOF array table after subtable was lost:\n%s", got)
	}
	if strings.Contains(got, "[mcp_servers.demo") {
		t.Fatalf("demo sections should have been removed:\n%s", got)
	}
}

func TestReadTOMLMCPServersEdgeCases(t *testing.T) {
	t.Parallel()
	t.Run("nested_subtables_multiline_arrays_escapes_and_order", func(t *testing.T) {
		raw := "\xef\xbb\xbf# top comment\r\n" +
			"model = \"gpt-5\"\r\n\r\n" +
			// Subtable declared before main table
			"[mcp_servers.sub_first.env]\r\n" +
			"EXPLICIT = \"from-subtable\"\r\n" +
			"WIN_PATH = 'C:\\Users\\dev\\tool.exe'\r\n\r\n" +
			"[mcp_servers.sub_first]\r\n" +
			"command = 'C:\\Program Files\\node\\npx.exe'\r\n" +
			"args = [\r\n" +
			"  \"-y\", # trailing comment\r\n" +
			"  \"pkg,with#special]chars\",\r\n" +
			"  \"escaped \\\"quote\\\" \\\\ \\n\\t\\u0041\",\r\n" +
			"]\r\n" +
			"env_vars = [\"EXPLICIT\", \"FROM_ENV_VARS\"]\r\n" +
			"startup_timeout_sec = 30\r\n" +
			"tool_timeout_sec = 90\r\n\r\n" +
			// Quoted dotted & single-quoted server names + dotted keys + multiline string
			"[mcp_servers.\"my.remote\"]\r\n" +
			"url = \"\"\"\r\n" +
			"https://api.example.com/mcp\"\"\"\r\n" +
			"http_headers = { \"X-Note\" = \"a, b # c\", X-Plain = \"ok\" }\r\n" +
			"bearer_token_env_var = \"API_TOKEN\"\r\n\r\n" +
			"[mcp_servers.\"my.remote\".env_http_headers]\r\n" +
			"X-Secret = \"SEC_VAR\"\r\n\r\n" +
			"[mcp_servers.'lit.tool']\r\n" +
			"command = '''/usr/local/bin/lit'''\r\n" +
			"args = []\r\n" +
			"env.DOTTED = \"yes\"\r\n"

		got := readTOMLMCPServersParsed(raw)
		if len(got) != 3 {
			t.Fatalf("expected 3 servers, got %d: %+v", len(got), got)
		}
		if got[0].Server.Name != "sub_first" || got[1].Server.Name != "my.remote" || got[2].Server.Name != "lit.tool" {
			t.Fatalf("document order not preserved: %q, %q, %q", got[0].Server.Name, got[1].Server.Name, got[2].Server.Name)
		}

		s0 := got[0]
		if s0.ParseIncomplete {
			t.Fatalf("sub_first should parse cleanly, got %+v", s0)
		}
		if s0.Server.Transport != "stdio" || s0.Server.Command != `C:\Program Files\node\npx.exe` {
			t.Fatalf("unexpected sub_first command/transport: %+v", s0.Server)
		}
		wantArgs := []string{"-y", "pkg,with#special]chars", "escaped \"quote\" \\ \n\tA"}
		if !slices.Equal(s0.Server.Args, wantArgs) {
			t.Fatalf("sub_first args = %#v, want %#v", s0.Server.Args, wantArgs)
		}
		if s0.Server.Env["EXPLICIT"] != "from-subtable" || s0.Server.Env["FROM_ENV_VARS"] != "${FROM_ENV_VARS}" || s0.Server.Env["WIN_PATH"] != `C:\Users\dev\tool.exe` {
			t.Fatalf("unexpected sub_first env: %#v", s0.Server.Env)
		}
		if s0.Server.StartupTimeout != 30 || s0.Server.CallTimeout != 90 {
			t.Fatalf("unexpected sub_first timeouts: startup=%d call=%d", s0.Server.StartupTimeout, s0.Server.CallTimeout)
		}

		s1 := got[1]
		if s1.ParseIncomplete || s1.Server.Transport != "http" || s1.Server.URL != "https://api.example.com/mcp" {
			t.Fatalf("unexpected my.remote: %+v", s1)
		}
		if s1.Server.Headers["X-Note"] != "a, b # c" || s1.Server.Headers["X-Plain"] != "ok" ||
			s1.Server.Headers["Authorization"] != "Bearer ${API_TOKEN}" || s1.Server.Headers["X-Secret"] != "${SEC_VAR}" {
			t.Fatalf("unexpected my.remote headers: %#v", s1.Server.Headers)
		}

		s2 := got[2]
		if s2.ParseIncomplete || s2.Server.Command != "/usr/local/bin/lit" || s2.Server.Env["DOTTED"] != "yes" {
			t.Fatalf("unexpected lit.tool: %+v", s2)
		}
	})

	t.Run("incomplete_fields_subtables_and_type_mismatches", func(t *testing.T) {
		raw := `
[mcp_servers.unknown_sub]
command = "npx"
[mcp_servers.unknown_sub.extra]
foo = "bar"

[mcp_servers.nested_env]
command = "npx"
[mcp_servers.nested_env.env.nested]
A = "1"

[mcp_servers.unknown_array_sub]
command = "npx"
[[mcp_servers.unknown_array_sub.hooks]]
event = "start"

[mcp_servers.bad_timeout_neg]
command = "npx"
startup_timeout_sec = -5

[mcp_servers.bad_timeout_float]
command = "npx"
tool_timeout_sec = 1.5

[mcp_servers.bad_bearer_empty]
url = "https://example.com"
bearer_token_env_var = ""

[mcp_servers.bad_env_type]
command = "npx"
env = { PORT = 8080, OK = "yes" }

[mcp_servers.bad_args_mixed]
command = "npx"
args = [123, "bad"]

[mcp_servers]
not_a_table = "ignored"
`
		got := readTOMLMCPServersParsed(raw)
		byName := map[string]parsedMCPServer{}
		for _, item := range got {
			byName[item.Server.Name] = item
		}
		if _, exists := byName["not_a_table"]; exists {
			t.Fatalf("non-table mcp_servers entry should be skipped")
		}
		for _, name := range []string{
			"unknown_sub", "nested_env", "unknown_array_sub",
			"bad_timeout_neg", "bad_timeout_float", "bad_bearer_empty",
			"bad_env_type", "bad_args_mixed",
		} {
			item, ok := byName[name]
			if !ok {
				t.Fatalf("expected server %q to be discovered", name)
			}
			if !item.ParseIncomplete {
				t.Fatalf("expected server %q to have ParseIncomplete=true, got %+v", name, item)
			}
		}
		if byName["bad_env_type"].Server.Env["OK"] != "yes" {
			t.Fatalf("valid env entries should still be preserved alongside ParseIncomplete: %+v", byName["bad_env_type"])
		}
	})

	t.Run("invalid_toml_returns_nil_without_panic", func(t *testing.T) {
		invalidDocs := []string{
			"[mcp_servers.broken]\ncommand = \"unterminated\n",
			"[mcp_servers.broken]\ncommand\n",
			"[mcp_servers.dup]\ncommand = \"a\"\n[mcp_servers.dup]\ncommand = \"b\"\n",
			"mcp_servers = \"not-a-table\"\n",
			"[[[invalid]]]\n",
		}
		for _, doc := range invalidDocs {
			if got := readTOMLMCPServersParsed(doc); len(got) != 0 {
				t.Fatalf("expected nil/empty for invalid TOML %q, got %+v", doc, got)
			}
		}
	})
}

func TestTOMLWriteBackPreservesCommentsUnrelatedSectionsAndCRLF(t *testing.T) {
	t.Parallel()
	home := t.TempDir()
	libDir := filepath.Join(home, ".clowder-l", "library")
	codexDir := filepath.Join(home, ".codex")
	if err := os.MkdirAll(codexDir, 0o755); err != nil {
		t.Fatal(err)
	}
	codexPath := filepath.Join(codexDir, "config.toml")
	orig := strings.Join([]string{
		"# Top-level user comment",
		`model = "gpt-5.4" # inline model comment`,
		"",
		"[profiles.work]",
		`approval_policy = "on-request"`,
		"",
		`[mcp_servers.'lit.tool']`,
		`command = "npx"`,
		`args = ["-y", "lit-v1"]`,
		"",
		`[mcp_servers.'lit.tool'.env]`,
		`KEEP = "v1"`,
		"",
		"[[rules]] # keep array table",
		`pattern = "git status"`,
		"",
		`[projects."/tmp/repo"]`,
		`trust_level = "trusted"`,
		"",
	}, "\r\n")
	if err := os.WriteFile(codexPath, []byte(orig), 0o600); err != nil {
		t.Fatal(err)
	}

	mgr := NewManager(libDir, Options{HomeDir: home, DisablePATH: true})

	assertPreserved := func(stage string) string {
		t.Helper()
		b, err := os.ReadFile(codexPath)
		if err != nil {
			t.Fatalf("%s: read config.toml: %v", stage, err)
		}
		got := string(b)
		if !strings.Contains(got, "\r\n") || strings.Contains(strings.ReplaceAll(got, "\r\n", ""), "\n") {
			t.Fatalf("%s: expected CRLF line endings preserved, got:\n%q", stage, got)
		}
		for _, want := range []string{
			"# Top-level user comment",
			`model = "gpt-5.4" # inline model comment`,
			"[profiles.work]",
			`approval_policy = "on-request"`,
			"[[rules]] # keep array table",
			`pattern = "git status"`,
			`[projects."/tmp/repo"]`,
			`trust_level = "trusted"`,
		} {
			if !strings.Contains(got, want) {
				t.Fatalf("%s: lost unrelated content %q:\n%s", stage, want, got)
			}
		}
		return got
	}

	// 1. Takeover single-quoted dotted server name (with subtable)
	if _, err := mgr.TakeoverDiscoveredMCP("lit.tool", "codex", "", []string{"codex"}); err != nil {
		t.Fatalf("TakeoverDiscoveredMCP(lit.tool) failed: %v", err)
	}
	got := assertPreserved("after takeover")
	if strings.Contains(got, `[mcp_servers.'lit.tool'.env]`) {
		t.Fatalf("old subtable should be consolidated into rewritten block:\n%s", got)
	}

	// 2. Update server and verify rewritten TOML parses cleanly back
	if _, err := mgr.UpsertMCP(MCPServer{
		Name:      "lit.tool",
		Transport: "stdio",
		Command:   "npx",
		Args:      []string{"-y", "lit-v2"},
		Env:       map[string]string{"KEEP": "v2"},
		Agents:    []string{"codex"},
	}); err != nil {
		t.Fatalf("UpsertMCP(lit.tool) failed: %v", err)
	}
	got = assertPreserved("after update")
	parsed := readTOMLMCPServersParsed(got)
	if len(parsed) != 1 || parsed[0].Server.Name != "lit.tool" || parsed[0].ParseIncomplete ||
		!slices.Equal(parsed[0].Server.Args, []string{"-y", "lit-v2"}) || parsed[0].Server.Env["KEEP"] != "v2" {
		t.Fatalf("round-trip parse mismatch after update: %+v\nraw:\n%s", parsed, got)
	}

	// 3. Delete server and verify all unrelated sections & comments survive intact
	if _, err := mgr.DeleteMCP("lit.tool"); err != nil {
		t.Fatalf("DeleteMCP(lit.tool) failed: %v", err)
	}
	got = assertPreserved("after delete")
	if strings.Contains(got, "lit.tool") {
		t.Fatalf("deleted server should be removed:\n%s", got)
	}
}

func TestSyncTOMLMCPFileRejectsMalformedTOML(t *testing.T) {
	t.Parallel()
	cases := []struct {
		name string
		body string
	}{
		{"unclosed_array", "[mcp_servers.demo]\ncommand = \"npx\"\nargs = [\"a\"\n\n[profiles.work]\nmodel = \"gpt-5\"\n"},
		{"unclosed_multiline", "[mcp_servers.demo]\ncommand = \"\"\"\nnpx\n\n[mcp_servers.personal]\ncommand = \"keep\"\n"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			mgr, home := setupTestEnv(t)
			p := filepath.Join(home, ".codex", "config.toml")
			if err := os.WriteFile(p, []byte(tc.body), 0o600); err != nil {
				t.Fatal(err)
			}
			if _, err := mgr.syncTOMLMCPFile(p, fmtCodex, nil, map[string]bool{"demo": true}, mcpSyncOpts{}); err == nil {
				t.Fatalf("expected parse error for malformed TOML")
			}
			if got, err := os.ReadFile(p); err != nil || string(got) != tc.body {
				t.Fatalf("malformed file must remain untouched, err=%v got:\n%s", err, got)
			}
		})
	}
}
