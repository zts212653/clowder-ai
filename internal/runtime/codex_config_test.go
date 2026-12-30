package runtime

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestExtractCodexConfigStringRefs(t *testing.T) {
	t.Parallel()
	tomlDoc := "\xef\xbb\xbf# top comment\r\n" +
		"model = \"gpt-5.4\" # inline comment\r\n" +
		"model_catalog_json = \"magpie-models.json\"\r\n" +
		"win_literal = 'catalogs\\magpie-models.json'\r\n" +
		"win_escaped = \"catalogs\\\\alt-models.json\"\r\n" +
		"hash_inside = \"configs/a#b.json\"\r\n" +
		"multi_basic = \"\"\"\nnotes/multi.md\"\"\"\r\n" +
		"multi_lit = '''\nnotes\\lit.md'''\r\n" +
		"\r\n" +
		"[profiles.magpie]\r\n" +
		"model_instructions_file = \"prompts/magpie.md\"\r\n" +
		"\r\n" +
		"[projects.\"/Users/alice/secret\"]\r\n" +
		"trust_level = \"trusted\"\r\n" +
		"\r\n" +
		"[mcp_servers.\"my.tool\"]\r\n" +
		"args = [\r\n" +
		"  \"--config\", # comment inside array\r\n" +
		"  \"mcp/tool.json\",\r\n" +
		"]\r\n" +
		"env = { SSL_CERT_FILE = 'certs\\root.pem', API_KEY = \"sk-secret\" }\r\n" +
		"\r\n" +
		"[[rules]]\r\n" +
		"path = \"rules/extra.toml\"\r\n"

	refs := ExtractCodexConfigStringRefs(tomlDoc)
	got := map[string]string{}
	for _, r := range refs {
		k := r.Key
		if r.Section != "" {
			k = r.Section + "." + r.Key
		}
		if r.Value == "/Users/alice/secret" || r.Value == "my.tool" {
			t.Fatalf("table header key leaked as value: %+v", r)
		}
		if prev, ok := got[k]; ok {
			got[k] = prev + "|" + r.Value
		} else {
			got[k] = r.Value
		}
	}

	want := map[string]string{
		"model":              "gpt-5.4",
		"model_catalog_json": "magpie-models.json",
		"win_literal":        `catalogs\magpie-models.json`,
		"win_escaped":        `catalogs\alt-models.json`,
		"hash_inside":        "configs/a#b.json",
		"multi_basic":        "notes/multi.md",
		"multi_lit":          `notes\lit.md`,
		"profiles.magpie.model_instructions_file": "prompts/magpie.md",
		"mcp_servers.my.tool.args":                "--config|mcp/tool.json",
		"mcp_servers.my.tool.env.SSL_CERT_FILE":   `certs\root.pem`,
		"rules.path":                              "rules/extra.toml",
	}
	for k, w := range want {
		if got[k] != w {
			t.Errorf("ref[%q] = %q, want %q", k, got[k], w)
		}
	}
}

func TestReadAndForceCodexCredStore(t *testing.T) {
	t.Parallel()
	// 1. UTF-8 BOM + CRLF + single-quoted value
	bomDoc := "\xef\xbb\xbfcli_auth_credentials_store = 'keyring' # keep\r\nmodel = \"gpt-5.4\"\r\n"
	if got := ReadCodexCredStoreMode(bomDoc); got != "keyring" {
		t.Fatalf("ReadCodexCredStoreMode(BOM) = %q, want keyring", got)
	}
	forced := ForceCodexFileCredStore(bomDoc)
	if strings.HasPrefix(forced, "\xef\xbb\xbf") {
		t.Fatalf("expected BOM stripped")
	}
	if forced != "cli_auth_credentials_store = \"file\" # keep\r\nmodel = \"gpt-5.4\"\r\n" {
		t.Fatalf("unexpected forced BOM doc: %q", forced)
	}

	// 2. Multiline string containing cli_auth_credentials_store must NOT be matched or rewritten
	multiDoc := "developer_instructions = \"\"\"\ncli_auth_credentials_store = 'keyring'\n\"\"\"\n"
	if got := ReadCodexCredStoreMode(multiDoc); got != "" {
		t.Fatalf("ReadCodexCredStoreMode(multiline) = %q, want empty", got)
	}
	forcedMulti := ForceCodexFileCredStore(multiDoc)
	wantMulti := "cli_auth_credentials_store = \"file\"\n" + multiDoc
	if forcedMulti != wantMulti {
		t.Fatalf("ForceCodexFileCredStore(multiline) = %q, want %q", forcedMulti, wantMulti)
	}

	// 3. Quoted root key must be replaced in place without creating a duplicate key
	quotedKeyDoc := "\"cli_auth_credentials_store\" = \"keyring\"\nmodel = \"gpt-5.4\"\n"
	if got := ReadCodexCredStoreMode(quotedKeyDoc); got != "keyring" {
		t.Fatalf("ReadCodexCredStoreMode(quoted key) = %q, want keyring", got)
	}
	forcedQuoted := ForceCodexFileCredStore(quotedKeyDoc)
	if strings.Count(forcedQuoted, "cli_auth_credentials_store") != 1 {
		t.Fatalf("expected single cli_auth_credentials_store key, got:\n%s", forcedQuoted)
	}
	if !strings.HasPrefix(forcedQuoted, `cli_auth_credentials_store = "file"`) {
		t.Fatalf("unexpected forced quoted key doc:\n%s", forcedQuoted)
	}

	// 4. Nested table key must not be mistaken for root cli_auth_credentials_store
	nestedDoc := "[profiles.work]\ncli_auth_credentials_store = \"keyring\"\n"
	if got := ReadCodexCredStoreMode(nestedDoc); got != "" {
		t.Fatalf("ReadCodexCredStoreMode(nested) = %q, want empty", got)
	}

	// 5. Multiline string + multiline array preceding real root key must rewrite ONLY the real root key
	complexDoc := strings.Join([]string{
		`developer_instructions = """`,
		`cli_auth_credentials_store = "fake-inside-multiline"`,
		`"""`,
		`features = [`,
		`  "cli_auth_credentials_store = 'fake-inside-array'",`,
		`]`,
		`'cli_auth_credentials_store' = "keyring" # keep me`,
		`[profiles.work]`,
		`cli_auth_credentials_store = "keyring"`,
		``,
	}, "\n")
	if got := ReadCodexCredStoreMode(complexDoc); got != "keyring" {
		t.Fatalf("ReadCodexCredStoreMode(complex) = %q, want keyring", got)
	}
	forcedComplex := ForceCodexFileCredStore(complexDoc)
	for _, want := range []string{
		`cli_auth_credentials_store = "fake-inside-multiline"`,
		`"cli_auth_credentials_store = 'fake-inside-array'"`,
		`cli_auth_credentials_store = "file" # keep me`,
		"[profiles.work]\ncli_auth_credentials_store = \"keyring\"",
	} {
		if !strings.Contains(forcedComplex, want) {
			t.Fatalf("ForceCodexFileCredStore(complex) missing %q:\n%s", want, forcedComplex)
		}
	}

	// 6. Invalid TOML degrades safely without panic
	bad := "model = \"unterminated\n"
	if refs := ExtractCodexConfigStringRefs(bad); len(refs) != 0 {
		t.Fatalf("expected empty refs for invalid TOML, got %+v", refs)
	}
	if got := ReadCodexCredStoreMode(bad); got != "" {
		t.Fatalf("expected empty cred store for invalid TOML, got %q", got)
	}
	if _, ok := ReadCodexActiveProvider(bad); ok {
		t.Fatalf("expected no active provider for invalid TOML")
	}
}

func TestNormalizeCodexRelativePath(t *testing.T) {
	t.Parallel()
	valid := map[string]string{
		"magpie-models.json":          "magpie-models.json",
		"./magpie-models.json":        "magpie-models.json",
		`.\magpie-models.json`:        "magpie-models.json",
		"catalogs/magpie-models.json": "catalogs/magpie-models.json",
		`catalogs\magpie-models.json`: "catalogs/magpie-models.json",
		"a/b/../c.json":               "a/c.json",
		"my catalogs/models.json":     "my catalogs/models.json",
	}
	for in, want := range valid {
		got, ok := NormalizeCodexRelativePath(in)
		if !ok || got != want {
			t.Errorf("NormalizeCodexRelativePath(%q) = (%q, %v), want (%q, true)", in, got, ok, want)
		}
	}

	rejected := []string{
		"",
		"   ",
		".",
		"..",
		"../secret.json",
		`..\secret.json`,
		"sub/../../secret.json",
		"/etc/codex/models.json",
		`C:\Users\alice\.codex\models.json`,
		"C:/Users/alice/.codex/models.json",
		"C:models.json",
		`\\server\share\models.json`,
		`\rooted\models.json`,
		"~/models.json",
		`~\models.json`,
		"https://example.com/models.json",
		"file:///tmp/models.json",
		"bad\x00.json",
		"bad\n.json",
		"stream.json:ads",
	}
	for _, in := range rejected {
		if got, ok := NormalizeCodexRelativePath(in); ok {
			t.Errorf("NormalizeCodexRelativePath(%q) unexpectedly accepted as %q", in, got)
		}
	}
}

func TestEnrichCodexConfigLoadError(t *testing.T) {
	t.Parallel()
	home := t.TempDir()
	cfg := strings.Join([]string{
		`model = "gpt-5.4"`,
		`model_catalog_json = "magpie-models.json"`,
		`api_key = "sk-do-not-leak-me"`,
		`[profiles.work]`,
		`model_instructions_file = "prompts/missing.md"`,
		`[mcp_servers.demo]`,
		`env = { OPENAI_API_KEY = "sk-also-secret", SERVICE_ACCOUNT_JSON = "{\"private_key\":\"FIXTURE_ONLY\"}", SSL_CERT_FILE = "certs/mcp-only.pem" }`,
	}, "\n") + "\n"
	if err := os.WriteFile(filepath.Join(home, "config.toml"), []byte(cfg), 0o600); err != nil {
		t.Fatal(err)
	}

	baseErr := errors.New("failed to load configuration: 系统找不到指定的文件。 (os error 2)")
	enriched := enrichCodexConfigLoadError(baseErr, RunRequest{
		Env: map[string]string{"CODEX_HOME": home},
	})
	if !errors.Is(enriched, baseErr) {
		t.Fatalf("expected enriched error to wrap baseErr")
	}
	msg := enriched.Error()
	if !strings.Contains(msg, home) {
		t.Errorf("expected CODEX_HOME %q in error, got: %s", home, msg)
	}
	if !strings.Contains(msg, `model_catalog_json="magpie-models.json"`) {
		t.Errorf("expected missing model_catalog_json in error, got: %s", msg)
	}
	if !strings.Contains(msg, `profiles.work.model_instructions_file="prompts/missing.md"`) {
		t.Errorf("expected missing profile model_instructions_file in error, got: %s", msg)
	}
	for _, forbidden := range []string{"sk-do-not-leak-me", "sk-also-secret", "FIXTURE_ONLY", "SERVICE_ACCOUNT_JSON", "mcp-only.pem", "gpt-5.4"} {
		if strings.Contains(msg, forbidden) {
			t.Errorf("unexpected secret/env/non-config value %q in diagnostic error: %s", forbidden, msg)
		}
	}

	// Unrelated errors must remain untouched.
	otherErr := errors.New("connection refused")
	if got := enrichCodexConfigLoadError(otherErr, RunRequest{Env: map[string]string{"CODEX_HOME": home}}); got != otherErr {
		t.Fatalf("expected unrelated error unchanged, got %v", got)
	}
}

func TestBuildCodexShellEnvConfig(t *testing.T) {
	t.Parallel()
	if got := buildCodexShellEnvConfig(RunRequest{Env: map[string]string{"PATH": "/usr/bin"}}); got != nil {
		t.Fatalf("expected nil config without CLOWDER_* env, got %+v", got)
	}
	home := t.TempDir()
	winData := `C:\Users\Alice & Bob\.clowder-l\clowder.db`
	req := RunRequest{Env: map[string]string{
		"CODEX_HOME":        home,
		"CLOWDER_AGENT_ID":  "codex",
		"CLOWDER_TOPIC_ID":  "topic-1",
		"CLOWDER_DATA_PATH": winData,
		"CLOWDER_EMPTY":     "",
		"OTHER_SECRET":      "keep-filtered",
	}}
	got := buildCodexShellEnvConfig(req)
	if len(got) != 3 || got["shell_environment_policy.set.CLOWDER_AGENT_ID"] != "codex" ||
		got["shell_environment_policy.set.CLOWDER_TOPIC_ID"] != "topic-1" ||
		got["shell_environment_policy.set.CLOWDER_DATA_PATH"] != winData {
		t.Fatalf("unexpected shell env overrides without include_only: %+v", got)
	}
	if err := os.WriteFile(filepath.Join(home, "config.toml"), []byte("[shell_environment_policy]\ninclude_only = [\"PATH\", \"SYSTEMROOT\"]\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	gotInc := buildCodexShellEnvConfig(req)
	inc, _ := gotInc["shell_environment_policy.include_only"].([]string)
	if strings.Join(inc, ",") != "PATH,SYSTEMROOT,CLOWDER_*" {
		t.Fatalf("expected CLOWDER_* appended to include_only, got %+v", gotInc["shell_environment_policy.include_only"])
	}
}
