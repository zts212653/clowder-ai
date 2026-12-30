package runtime

import (
	"errors"
	"fmt"
	"maps"
	"os"
	"path"
	"path/filepath"
	"slices"
	"strconv"
	"strings"

	"github.com/BurntSushi/toml"
)

// CodexConfigStringRef represents a string value parsed from Codex config.toml
// together with its owning table section and dotted key path.
type CodexConfigStringRef struct {
	Section string
	Key     string
	Value   string
}

type codexKeySpan struct {
	start int
	end   int
}

// ExtractCodexConfigStringRefs parses a TOML document and returns every string value
// found in top-level assignments, tables, arrays of tables, inline tables, and arrays.
// Comments and table/key names are ignored.
func ExtractCodexConfigStringRefs(tomlText string) []CodexConfigStringRef {
	var root map[string]any
	if _, err := toml.Decode(normalizeTOMLInput(tomlText), &root); err != nil {
		return nil
	}
	var refs []CodexConfigStringRef
	collectTOMLStringRefs(root, nil, &refs)
	return refs
}

func collectTOMLStringRefs(val any, keyPath []string, refs *[]CodexConfigStringRef) {
	switch v := val.(type) {
	case map[string]any:
		for _, k := range slices.Sorted(maps.Keys(v)) {
			collectTOMLStringRefs(v[k], append(keyPath, k), refs)
		}
	case []map[string]any:
		for _, elem := range v {
			collectTOMLStringRefs(elem, keyPath, refs)
		}
	case []any:
		for _, elem := range v {
			collectTOMLStringRefs(elem, keyPath, refs)
		}
	case string:
		if len(keyPath) == 0 {
			return
		}
		sec := ""
		if len(keyPath) > 1 {
			sec = strings.Join(keyPath[:len(keyPath)-1], ".")
		}
		*refs = append(*refs, CodexConfigStringRef{
			Section: sec,
			Key:     keyPath[len(keyPath)-1],
			Value:   v,
		})
	}
}

// ReadCodexCredStoreMode returns the lowercased root-level `cli_auth_credentials_store`
// string value from a Codex config.toml document, ignoring comments, multiline string
// bodies, and nested tables. Supports UTF-8 BOM and quoted keys/values.
func ReadCodexCredStoreMode(tomlText string) string {
	var doc struct {
		CredStore string `toml:"cli_auth_credentials_store"`
	}
	if _, err := toml.Decode(normalizeTOMLInput(tomlText), &doc); err != nil {
		return ""
	}
	return strings.ToLower(strings.TrimSpace(doc.CredStore))
}

// ForceCodexFileCredStore rewrites root-level `cli_auth_credentials_store` to `"file"`
// (or prepends it at root when absent), stripping any leading UTF-8 BOM while preserving
// comments, CRLF line endings, multiline strings, and all other TOML content intact.
func ForceCodexFileCredStore(tomlText string) string {
	stripped := strings.TrimPrefix(tomlText, "\xef\xbb\xbf")
	useCRLF := strings.Contains(stripped, "\r\n")
	norm := strings.ReplaceAll(stripped, "\r\n", "\n")

	const keyName = "cli_auth_credentials_store"
	const fileLine = `cli_auth_credentials_store = "file"`

	var spans []codexKeySpan
	md, err := toml.Decode(norm, &struct{}{})
	if err != nil || md.IsDefined(keyName) {
		spans = findRootTOMLKeySpans(norm, keyName)
	}

	var out string
	if len(spans) > 0 {
		var b strings.Builder
		cursor := 0
		for _, sp := range spans {
			if sp.start < cursor || sp.end > len(norm) {
				continue
			}
			b.WriteString(norm[cursor:sp.start])
			b.WriteString(fileLine)
			cursor = sp.end
		}
		b.WriteString(norm[cursor:])
		out = b.String()
	} else if strings.TrimSpace(norm) == "" {
		out = fileLine + "\n"
	} else {
		out = fileLine + "\n" + norm
	}
	if useCRLF {
		out = strings.ReplaceAll(out, "\n", "\r\n")
	}
	return out
}

func normalizeTOMLInput(s string) string {
	s = strings.TrimPrefix(s, "\xef\xbb\xbf")
	return strings.ReplaceAll(s, "\r\n", "\n")
}

// NormalizeCodexRelativePath validates and normalizes a config.toml path string
// that is relative to CODEX_HOME. Absolute paths (Unix or Windows drive/UNC/rooted),
// tilde home paths, URLs, and parent-directory traversal paths are rejected.
func NormalizeCodexRelativePath(raw string) (string, bool) {
	if raw == "" || strings.TrimSpace(raw) == "" {
		return "", false
	}
	if strings.Contains(raw, "://") {
		return "", false
	}
	for i := 0; i < len(raw); i++ {
		if raw[i] < 0x20 || raw[i] == 0x7f {
			return "", false
		}
	}
	// Reject Unix absolute, Windows rooted/UNC, drive-letter, and home-tilde paths.
	if raw[0] == '/' || raw[0] == '\\' {
		return "", false
	}
	if len(raw) >= 2 && isASCIIAlpha(raw[0]) && raw[1] == ':' {
		return "", false
	}
	if raw == "~" || strings.HasPrefix(raw, "~/") || strings.HasPrefix(raw, `~\`) {
		return "", false
	}
	slashed := strings.ReplaceAll(raw, `\`, "/")
	cleaned := path.Clean(slashed)
	if cleaned == "" || cleaned == "." || cleaned == ".." ||
		strings.HasPrefix(cleaned, "../") || strings.HasPrefix(cleaned, "/") {
		return "", false
	}
	for _, seg := range strings.Split(cleaned, "/") {
		if seg == "" || seg == "." || seg == ".." || strings.ContainsRune(seg, ':') {
			return "", false
		}
	}
	return cleaned, true
}

// isCodexDiagnosticFileRef restricts error-message missing-file diagnostics to
// explicit Codex file-path settings (root, profiles.*, model_providers.*), never
// echoing MCP env vars, headers, inline JSON payloads, or secret-like keys.
func isCodexDiagnosticFileRef(ref CodexConfigStringRef) bool {
	sec := strings.ToLower(strings.TrimSpace(ref.Section))
	if sec != "" && (strings.Count(sec, ".") != 1 || (!strings.HasPrefix(sec, "profiles.") && !strings.HasPrefix(sec, "model_providers."))) {
		return false
	}
	if strings.Contains(ref.Key, ".") {
		return false
	}
	k := strings.ToLower(strings.TrimSpace(ref.Key))
	if k == "" {
		return false
	}
	for _, sensitive := range []string{"secret", "token", "password", "apikey", "api_key", "credential", "bearer", "private"} {
		if strings.Contains(k, sensitive) {
			return false
		}
	}
	valTrim := strings.TrimSpace(ref.Value)
	if valTrim == "" || strings.HasPrefix(valTrim, "{") || strings.HasPrefix(valTrim, "[") {
		return false
	}
	switch k {
	case "model_catalog_json", "ca_bundle", "hooks_file",
		"model_instructions_file", "experimental_instructions_file",
		"experimental_compact_prompt_file", "developer_instructions_file",
		"base_instructions_file", "instructions_file":
		return true
	}
	return strings.HasSuffix(k, "_file") || strings.HasSuffix(k, "_path")
}

// FindMissingCodexConfigFiles inspects config.toml text under codexHome and returns
// formatted diagnostics for explicit Codex file-path config entries whose target does not exist.
func FindMissingCodexConfigFiles(codexHome, tomlText string) []string {
	if strings.TrimSpace(codexHome) == "" || strings.TrimSpace(tomlText) == "" {
		return nil
	}
	refs := ExtractCodexConfigStringRefs(tomlText)
	seen := make(map[string]bool, len(refs))
	var missing []string
	for _, ref := range refs {
		if !isCodexDiagnosticFileRef(ref) {
			continue
		}
		candidate, ok := resolveCodexDiagnosticPath(codexHome, ref.Value)
		if !ok || seen[candidate] {
			continue
		}
		seen[candidate] = true
		if _, err := os.Stat(candidate); errors.Is(err, os.ErrNotExist) {
			displayKey := ref.Key
			if ref.Section != "" {
				displayKey = ref.Section + "." + ref.Key
			}
			missing = append(missing, fmt.Sprintf("%s=%q (%s)", displayKey, ref.Value, candidate))
			if len(missing) >= 5 {
				break
			}
		}
	}
	return missing
}

func resolveCodexDiagnosticPath(codexHome, raw string) (string, bool) {
	if raw == "" || strings.TrimSpace(raw) == "" || strings.Contains(raw, "://") {
		return "", false
	}
	for i := 0; i < len(raw); i++ {
		if raw[i] < 0x20 || raw[i] == 0x7f {
			return "", false
		}
	}
	if raw == "~" || strings.HasPrefix(raw, "~/") || strings.HasPrefix(raw, `~\`) {
		return "", false
	}
	if filepath.IsAbs(raw) {
		return filepath.Clean(raw), true
	}
	// On Unix, ignore Windows-only absolute paths (e.g. C:\...) during local os.Stat diagnostics.
	if raw[0] == '/' || raw[0] == '\\' || (len(raw) >= 2 && isASCIIAlpha(raw[0]) && raw[1] == ':') {
		return "", false
	}
	slashed := strings.ReplaceAll(raw, `\`, "/")
	return filepath.Clean(filepath.Join(codexHome, filepath.FromSlash(slashed))), true
}

func codexHomeForRequest(req RunRequest) string {
	if req.Env != nil {
		if home := strings.TrimSpace(req.Env["CODEX_HOME"]); home != "" {
			return home
		}
	}
	return CodexHomeDir()
}

func enrichCodexConfigLoadError(err error, req RunRequest) error {
	if err == nil || !strings.Contains(strings.ToLower(err.Error()), "failed to load configuration") {
		return err
	}
	codexHome := codexHomeForRequest(req)
	if codexHome == "" {
		return err
	}
	var missing []string
	if raw, rerr := os.ReadFile(filepath.Join(codexHome, "config.toml")); rerr == nil {
		missing = FindMissingCodexConfigFiles(codexHome, string(raw))
	}
	if len(missing) > 0 {
		return fmt.Errorf("%w (CODEX_HOME=%s; missing config file: %s)", err, codexHome, strings.Join(missing, ", "))
	}
	return fmt.Errorf("%w (CODEX_HOME=%s)", err, codexHome)
}

func isASCIIAlpha(b byte) bool {
	return (b >= 'a' && b <= 'z') || (b >= 'A' && b <= 'Z')
}

// findRootTOMLKeySpans locates root-level `targetKey = <value>` byte spans before the
// first table header so ForceCodexFileCredStore can rewrite in place without losing
// comments, formatting, or multiline strings.
func findRootTOMLKeySpans(src, targetKey string) []codexKeySpan {
	var spans []codexKeySpan
	pos := 0
	for pos < len(src) {
		pos = skipTOMLSpaceAndComments(src, pos, true)
		if pos >= len(src) || src[pos] == '[' {
			break
		}
		stmtStart := pos
		key, nextPos, ok := scanTOMLSingleKey(src, pos)
		if !ok {
			pos = skipTOMLToNextLine(src, pos)
			continue
		}
		pos = skipTOMLSpaceAndComments(src, nextPos, false)
		isDotted := false
		for pos < len(src) && src[pos] == '.' {
			isDotted = true
			pos = skipTOMLSpaceAndComments(src, pos+1, false)
			if _, np, ok := scanTOMLSingleKey(src, pos); ok {
				pos = skipTOMLSpaceAndComments(src, np, false)
			} else {
				break
			}
		}
		if pos >= len(src) || src[pos] != '=' {
			pos = skipTOMLToNextLine(src, pos)
			continue
		}
		valEnd := skipTOMLValue(src, pos+1)
		if !isDotted && key == targetKey && valEnd > stmtStart {
			spans = append(spans, codexKeySpan{start: stmtStart, end: valEnd})
		}
		pos = skipTOMLToNextLine(src, valEnd)
	}
	return spans
}

func scanTOMLSingleKey(src string, pos int) (string, int, bool) {
	if pos >= len(src) {
		return "", pos, false
	}
	switch src[pos] {
	case '"':
		end := skipTOMLString(src, pos)
		if end <= pos+1 {
			return "", pos, false
		}
		uq, err := strconv.Unquote(src[pos:end])
		if err != nil {
			return "", pos, false
		}
		return uq, end, true
	case '\'':
		end := skipTOMLString(src, pos)
		if end <= pos+1 || src[end-1] != '\'' {
			return "", pos, false
		}
		return src[pos+1 : end-1], end, true
	default:
		start := pos
		for pos < len(src) && (isASCIIAlpha(src[pos]) || (src[pos] >= '0' && src[pos] <= '9') || src[pos] == '_' || src[pos] == '-') {
			pos++
		}
		if pos == start {
			return "", pos, false
		}
		return src[start:pos], pos, true
	}
}

func skipTOMLValue(src string, pos int) int {
	for pos < len(src) && (src[pos] == ' ' || src[pos] == '\t') {
		pos++
	}
	if pos >= len(src) {
		return pos
	}
	switch src[pos] {
	case '"', '\'':
		return skipTOMLString(src, pos)
	case '[', '{':
		depth := 0
		for pos < len(src) {
			switch src[pos] {
			case '"', '\'':
				pos = skipTOMLString(src, pos)
			case '#':
				pos = skipTOMLToNextLine(src, pos)
			case '[', '{':
				depth++
				pos++
			case ']', '}':
				depth--
				pos++
				if depth <= 0 {
					return pos
				}
			default:
				pos++
			}
		}
		return pos
	default:
		start := pos
		for pos < len(src) && src[pos] != '#' && src[pos] != '\n' {
			pos++
		}
		for pos > start && (src[pos-1] == ' ' || src[pos-1] == '\t') {
			pos--
		}
		return pos
	}
}

func skipTOMLString(src string, pos int) int {
	quote := src[pos]
	delim := string(quote)
	if strings.HasPrefix(src[pos:], delim+delim+delim) {
		pos += 3
		for pos < len(src) {
			if quote == '"' && src[pos] == '\\' {
				pos += 2
				continue
			}
			if strings.HasPrefix(src[pos:], delim+delim+delim) {
				pos += 3
				for extra := 0; extra < 2 && pos < len(src) && src[pos] == quote; extra++ {
					pos++
				}
				return pos
			}
			pos++
		}
		return len(src)
	}
	pos++
	for pos < len(src) && src[pos] != '\n' {
		if quote == '"' && src[pos] == '\\' {
			pos += 2
			continue
		}
		if src[pos] == quote {
			return pos + 1
		}
		pos++
	}
	return pos
}

func skipTOMLSpaceAndComments(src string, pos int, allowNewlines bool) int {
	for pos < len(src) {
		c := src[pos]
		if c == ' ' || c == '\t' || (allowNewlines && c == '\n') {
			pos++
			continue
		}
		if c == '#' {
			for pos < len(src) && src[pos] != '\n' {
				pos++
			}
			continue
		}
		break
	}
	return pos
}

func skipTOMLToNextLine(src string, pos int) int {
	for pos < len(src) && src[pos] != '\n' {
		pos++
	}
	if pos < len(src) && src[pos] == '\n' {
		pos++
	}
	return pos
}

type CodexActiveProvider struct {
	DisplayName, EnvKey string
}

func ReadCodexActiveProvider(tomlText string) (CodexActiveProvider, bool) {
	var doc struct {
		ModelProvider  string `toml:"model_provider"`
		ModelProviders map[string]struct {
			Name               string `toml:"name"`
			EnvKey             string `toml:"env_key"`
			RequiresOpenAIAuth bool   `toml:"requires_openai_auth"`
		} `toml:"model_providers"`
	}
	if _, err := toml.Decode(normalizeTOMLInput(tomlText), &doc); err != nil {
		return CodexActiveProvider{}, false
	}
	id := strings.TrimSpace(doc.ModelProvider)
	switch id {
	case "", "openai":
		return CodexActiveProvider{}, false
	case "ollama", "lmstudio":
		return CodexActiveProvider{DisplayName: id}, true
	}
	spec, defined := doc.ModelProviders[id]
	if !defined || spec.RequiresOpenAIAuth {
		return CodexActiveProvider{}, false
	}
	name := strings.TrimSpace(spec.Name)
	if name == "" {
		name = id
	}
	return CodexActiveProvider{DisplayName: name, EnvKey: strings.TrimSpace(spec.EnvKey)}, true
}

func CodexProviderAt(home string) (CodexActiveProvider, bool) {
	if home == "" {
		return CodexActiveProvider{}, false
	}
	raw, err := os.ReadFile(filepath.Join(home, "config.toml"))
	if err != nil {
		return CodexActiveProvider{}, false
	}
	return ReadCodexActiveProvider(string(raw))
}

// DotEnvValue returns only the selected provider's fallback, never the entire file.
func (p CodexActiveProvider) DotEnvValue(home string) string {
	if p.EnvKey == "" || strings.TrimSpace(os.Getenv(p.EnvKey)) != "" {
		return ""
	}
	raw, err := os.ReadFile(filepath.Join(home, ".env"))
	if err != nil {
		return ""
	}
	var result string
	for _, line := range strings.Split(string(raw), "\n") {
		k, v, ok := strings.Cut(strings.TrimSpace(line), "=")
		if !ok || strings.TrimSpace(strings.TrimPrefix(k, "export ")) != p.EnvKey {
			continue
		}
		v = strings.TrimSpace(v)
		if len(v) > 0 && (v[0] == '"' || v[0] == '\'') {
			value, _, closed := strings.Cut(v[1:], v[:1])
			if closed {
				result = value
			}
			continue
		}
		value, _, _ := strings.Cut(v, " #")
		result = strings.TrimSpace(value)
	}
	return result
}

func readCodexShellEnvIncludeOnly(codexHome string) []string {
	if strings.TrimSpace(codexHome) == "" {
		return nil
	}
	raw, err := os.ReadFile(filepath.Join(codexHome, "config.toml"))
	if err != nil {
		return nil
	}
	var doc struct {
		Policy struct {
			IncludeOnly []string `toml:"include_only"`
		} `toml:"shell_environment_policy"`
	}
	if _, err := toml.Decode(normalizeTOMLInput(string(raw)), &doc); err != nil || len(doc.Policy.IncludeOnly) == 0 {
		return nil
	}
	return doc.Policy.IncludeOnly
}

// buildCodexShellEnvConfig pins Clowder-injected CLOWDER_* context variables inside
// Codex's shell_environment_policy without relaxing user filters for unrelated host env.
func buildCodexShellEnvConfig(req RunRequest) map[string]any {
	cfg := map[string]any{}
	for k, v := range req.Env {
		if strings.HasPrefix(strings.ToUpper(k), "CLOWDER_") && v != "" {
			cfg["shell_environment_policy.set."+k] = v
		}
	}
	if len(cfg) == 0 {
		return nil
	}
	if inc := readCodexShellEnvIncludeOnly(codexHomeForRequest(req)); len(inc) > 0 {
		if !slices.ContainsFunc(inc, func(s string) bool { return strings.EqualFold(strings.TrimSpace(s), "CLOWDER_*") }) {
			inc = append(slices.Clone(inc), "CLOWDER_*")
		}
		cfg["shell_environment_policy.include_only"] = inc
	}
	return cfg
}
