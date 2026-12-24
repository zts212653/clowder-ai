package accounts

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"unicode"

	"gopkg.in/yaml.v3"
)

const (
	dshYAMLBeginMarker = "    # clowder:begin api-providers"
	dshYAMLEndMarker   = "    # clowder:end api-providers"
)

// =========================================================================
// Safe Incremental Sync into BYOK CLI Native Config Files
// =========================================================================

func (m *Manager) syncAPIProvidersLocked(v *VaultFile) error {
	if v.ProviderApplied == nil {
		v.ProviderApplied = map[string][]string{}
	}
	syncers := allProviderTargetSyncers()
	ids := make([]string, 0, len(syncers))
	for id := range syncers {
		ids = append(ids, id)
	}
	sort.Strings(ids)

	for _, targetID := range ids {
		s := syncers[targetID]
		nextOwned, err := s.sync(m, v.Providers, v.ProviderApplied[targetID])
		if err != nil {
			return fmt.Errorf("同步到 %s 失败: %w", targetID, err)
		}
		if len(nextOwned) == 0 {
			delete(v.ProviderApplied, targetID)
		} else {
			v.ProviderApplied[targetID] = nextOwned
		}
	}
	return nil
}

func readJSONObjectFile(path string) map[string]any {
	raw, err := os.ReadFile(path)
	if err != nil || len(bytes.TrimSpace(raw)) == 0 {
		return map[string]any{}
	}
	var doc map[string]any
	if json.Unmarshal(raw, &doc) != nil || doc == nil {
		return map[string]any{}
	}
	return doc
}

func writeJSONObjectFile(path string, doc map[string]any) error {
	out, err := json.MarshalIndent(doc, "", "  ")
	if err != nil {
		return err
	}
	return writeFileAtomic(path, append(out, '\n'), 0o600)
}

func needsPiModelsEntry(p APIProvider) bool {
	if p.BaseURL == "" {
		return false
	}
	if p.Preset == "custom" {
		return true
	}
	pre, ok := findProviderPreset(p.Preset)
	if !ok {
		return true
	}
	if !strings.EqualFold(strings.TrimRight(p.BaseURL, "/"), strings.TrimRight(pre.DefaultBaseURL, "/")) {
		return true
	}
	return len(p.Models) > 0 && p.Preset != "anthropic" && p.Preset != "openai" && p.Preset != "opencode-go"
}

func buildPiModelProviderEntry(p APIProvider, apiKey string) map[string]any {
	modelObjs := make([]map[string]any, 0, len(p.Models))
	for _, mid := range p.Models {
		modelObjs = append(modelObjs, map[string]any{"id": mid, "name": mid})
	}
	entry := map[string]any{
		"baseUrl": p.BaseURL,
		"apiKey":  apiKey,
		"api":     normalizeProtocol(p.Protocol),
	}
	if len(modelObjs) > 0 {
		entry["models"] = modelObjs
	}
	return entry
}

// syncPiProviders incrementally updates ~/.pi/agent/auth.json and ~/.pi/agent/models.json
// without disturbing non-owned entries (such as openai-codex OAuth or magpie gateway).
func syncPiProviders(m *Manager, providers []APIProvider, prevOwned []string) ([]string, error) {
	dir := m.piAgentDirFn()
	if dir == "" {
		return prevOwned, nil
	}
	desired := map[string]APIProvider{}
	var desiredKeys []string
	for _, p := range providers {
		if !p.Targets[AdapterPi] {
			continue
		}
		if _, ok := p.activeKey(); !ok {
			continue
		}
		slug := p.nativeSlug()
		desired[slug] = p
		desiredKeys = append(desiredKeys, slug)
	}
	sort.Strings(desiredKeys)

	// Nothing synced previously and nothing desired now -> don't touch host files at all.
	if len(desiredKeys) == 0 && len(prevOwned) == 0 {
		return nil, nil
	}

	authPath := filepath.Join(dir, "auth.json")
	authDoc := readJSONObjectFile(authPath)
	for _, token := range prevOwned {
		old := strings.TrimPrefix(token, "auth:")
		if _, keep := desired[old]; !keep {
			delete(authDoc, old)
		}
	}
	for _, slug := range desiredKeys {
		k, _ := desired[slug].activeKey()
		authDoc[slug] = map[string]any{"type": "api_key", "key": k.APIKey}
	}
	if err := writeJSONObjectFile(authPath, authDoc); err != nil {
		return prevOwned, err
	}

	if err := syncPiModelsJSON(filepath.Join(dir, "models.json"), desired, desiredKeys, prevOwned); err != nil {
		return prevOwned, err
	}

	// Auth-only sync does not grant ownership of a user-written models.json entry.
	for i, slug := range desiredKeys {
		if p := desired[slug]; p.Preset == "opencode-go" && !needsPiModelsEntry(p) {
			desiredKeys[i] = "auth:" + slug
		}
	}
	return desiredKeys, nil
}

func syncPiModelsJSON(modelsPath string, desired map[string]APIProvider, desiredKeys, prevOwned []string) error {
	modelsDoc := readJSONObjectFile(modelsPath)
	provMap, _ := modelsDoc["providers"].(map[string]any)
	modelsChanged := false
	for _, old := range prevOwned {
		if strings.HasPrefix(old, "auth:") {
			continue
		}
		if p, keep := desired[old]; !keep || !needsPiModelsEntry(p) {
			if provMap != nil {
				if _, exists := provMap[old]; exists {
					delete(provMap, old)
					modelsChanged = true
				}
			}
		}
	}
	for _, slug := range desiredKeys {
		p := desired[slug]
		if !needsPiModelsEntry(p) {
			continue
		}
		if provMap == nil {
			provMap = map[string]any{}
		}
		k, _ := p.activeKey()
		provMap[slug] = buildPiModelProviderEntry(p, k.APIKey)
		modelsChanged = true
	}
	if !modelsChanged {
		return nil
	}
	modelsDoc["providers"] = provMap
	return writeJSONObjectFile(modelsPath, modelsDoc)
}

func dshEnvKeyForProvider(p APIProvider) string {
	if p.Preset == "deepseek" && isOfficialDeepSeekURL(p.BaseURL) {
		return "DEEPSEEK_API_KEY"
	}
	slug := strings.ToUpper(strings.ReplaceAll(sanitizeProviderSlug(p.ID), "-", "_"))
	return "CLOWDER_PROV_" + slug + "_KEY"
}

// syncDSHProviders updates ~/.dsh/.env and surgical marker blocks in ~/.dsh/settings.yaml
// while preserving unrelated env vars and existing providers (such as magpie).
func syncDSHProviders(m *Manager, providers []APIProvider, prevOwned []string) ([]string, error) {
	dir := m.dshHomeFn()
	if dir == "" {
		return prevOwned, nil
	}
	desiredEnv := map[string]string{}
	desiredYAML := map[string]APIProvider{}
	var ownedTokens []string

	for _, p := range providers {
		if !p.Targets[AdapterDeepSeek] {
			continue
		}
		k, ok := p.activeKey()
		if !ok {
			continue
		}
		envKey := dshEnvKeyForProvider(p)
		desiredEnv[envKey] = k.APIKey
		ownedTokens = append(ownedTokens, "env:"+envKey)
		if !(p.Preset == "deepseek" && isOfficialDeepSeekURL(p.BaseURL)) && p.BaseURL != "" {
			slug := sanitizeProviderSlug(p.ID)
			desiredYAML[slug] = p
			ownedTokens = append(ownedTokens, "yaml:"+slug)
		}
	}
	sort.Strings(ownedTokens)

	if len(ownedTokens) == 0 && len(prevOwned) == 0 {
		return nil, nil
	}

	prevEnvKeys := map[string]bool{}
	prevYAMLSlugs := map[string]bool{}
	for _, tok := range prevOwned {
		if strings.HasPrefix(tok, "env:") {
			prevEnvKeys[strings.TrimPrefix(tok, "env:")] = true
		} else if strings.HasPrefix(tok, "yaml:") {
			prevYAMLSlugs[strings.TrimPrefix(tok, "yaml:")] = true
		}
	}

	if err := syncDSHEnvFile(filepath.Join(dir, ".env"), desiredEnv, prevEnvKeys); err != nil {
		return prevOwned, err
	}
	if len(desiredYAML) > 0 || len(prevYAMLSlugs) > 0 {
		patch := filepath.Join(dir, "cordis.patch.yml")
		_, pe := os.Stat(patch)
		_, de := os.Stat(filepath.Join(dir, "profiles"))
		var err error
		_, legacy := os.Stat(filepath.Join(dir, "settings.yaml"))
		if pe == nil || de == nil || os.IsNotExist(legacy) {
			err = patchDSHCordis(patch, desiredYAML)
		} else {
			err = patchDSHSettingsYAML(filepath.Join(dir, "settings.yaml"), desiredYAML)
		}
		if err != nil {
			return prevOwned, err
		}
	}
	return ownedTokens, nil
}

func syncDSHEnvFile(envPath string, desiredEnv map[string]string, prevEnvKeys map[string]bool) error {
	desiredKeys := make([]string, 0, len(desiredEnv))
	for k, v := range desiredEnv {
		if err := validateEnvKey(k); err != nil {
			return err
		}
		if err := validateEnvValue(v); err != nil {
			return err
		}
		desiredKeys = append(desiredKeys, k)
	}
	sort.Strings(desiredKeys)

	var envLines []string
	writtenEnv := map[string]bool{}
	if raw, err := os.ReadFile(envPath); err == nil {
		for _, rawLine := range strings.Split(strings.TrimRight(string(raw), "\n"), "\n") {
			ln := strings.TrimRight(rawLine, "\r")
			k, _, ok := strings.Cut(strings.TrimSpace(ln), "=")
			keyName := strings.TrimSpace(k)
			if ok && keyName != "" {
				if newVal, want := desiredEnv[keyName]; want {
					if !writtenEnv[keyName] {
						envLines = append(envLines, keyName+"="+newVal)
						writtenEnv[keyName] = true
					}
					continue
				}
				if prevEnvKeys[keyName] {
					continue
				}
			}
			if ln != "" {
				envLines = append(envLines, ln)
			}
		}
	}
	for _, k := range desiredKeys {
		if !writtenEnv[k] {
			envLines = append(envLines, k+"="+desiredEnv[k])
		}
	}
	if len(envLines) == 0 && len(prevEnvKeys) == 0 {
		return nil
	}
	content := ""
	if len(envLines) > 0 {
		content = strings.Join(envLines, "\n") + "\n"
	}
	return writeFileAtomic(envPath, []byte(content), 0o600)
}

func marshalYAMLInlineString(s string) (string, error) {
	if hasControlOrLineBreak(s) {
		return "", errors.New("配置项包含非法换行或控制字符")
	}
	b, err := json.Marshal(s)
	if err != nil {
		return "", err
	}
	return string(b), nil
}

func validateDSHProviderYAMLFields(slug string, p APIProvider) (envKey string, err error) {
	if slug == "" || sanitizeProviderSlug(slug) != slug {
		return "", errors.New("服务商标识格式无效")
	}
	envKey = dshEnvKeyForProvider(p)
	if err := validateEnvKey(envKey); err != nil {
		return "", err
	}
	if hasControlOrLineBreak(p.Name) {
		return "", errors.New("服务商名称不能包含换行或控制字符")
	}
	if hasControlOrLineBreak(p.BaseURL) {
		return "", errors.New("Base URL 不能包含换行或控制字符")
	}
	for _, r := range p.BaseURL {
		if unicode.IsSpace(r) || unicode.IsControl(r) {
			return "", errors.New("Base URL 不能包含空白或控制字符")
		}
	}
	for _, mid := range p.Models {
		if hasControlOrLineBreak(mid) {
			return "", errors.New("模型名称不能包含换行或控制字符")
		}
		for _, r := range mid {
			if unicode.IsSpace(r) || unicode.IsControl(r) {
				return "", errors.New("模型名称不能包含空白、换行或控制字符")
			}
		}
	}
	return envKey, nil
}

func renderDSHProvidersYAMLBlock(desired map[string]APIProvider) (string, error) {
	if len(desired) == 0 {
		return "", nil
	}
	slugs := make([]string, 0, len(desired))
	for s := range desired {
		slugs = append(slugs, s)
	}
	sort.Strings(slugs)

	var b strings.Builder
	b.WriteString(dshYAMLBeginMarker + "\n")
	for _, slug := range slugs {
		p := desired[slug]
		envKey, err := validateDSHProviderYAMLFields(slug, p)
		if err != nil {
			return "", err
		}
		displayNameYAML, err := marshalYAMLInlineString(p.Name)
		if err != nil {
			return "", err
		}
		baseURLYAML, err := marshalYAMLInlineString(p.BaseURL)
		if err != nil {
			return "", err
		}
		b.WriteString(fmt.Sprintf("    clowder-%s:\n", slug))
		b.WriteString(fmt.Sprintf("      displayName: %s\n", displayNameYAML))
		b.WriteString(fmt.Sprintf("      apiKeyEnv: %s\n", envKey))
		b.WriteString(fmt.Sprintf("      api: %s\n", normalizeProtocol(p.Protocol)))
		b.WriteString(fmt.Sprintf("      baseURL: %s\n", baseURLYAML))
		if len(p.Models) > 0 {
			b.WriteString("      models:\n")
			for _, mid := range p.Models {
				modelYAML, err := marshalYAMLInlineString(mid)
				if err != nil {
					return "", err
				}
				b.WriteString(fmt.Sprintf("        - id: %s\n", modelYAML))
				b.WriteString(fmt.Sprintf("          name: %s\n", modelYAML))
			}
		}
	}
	b.WriteString(dshYAMLEndMarker + "\n")
	block := b.String()

	var check struct {
		Providers map[string]any `yaml:"providers"`
	}
	if err := yaml.Unmarshal([]byte("providers:\n"+block), &check); err != nil || len(check.Providers) != len(desired) {
		return "", errors.New("生成 DSH 供应商 YAML 配置失败")
	}
	return block, nil
}

func patchDSHCordis(path string, desired map[string]APIProvider) error {
	raw, err := os.ReadFile(path)
	if err != nil && !os.IsNotExist(err) {
		return err
	}
	clean, err := stripMarkerBlock(string(raw), dshYAMLBeginMarker, dshYAMLEndMarker)
	if err != nil {
		return err
	}
	var doc yaml.Node
	if err = yaml.Unmarshal([]byte(clean), &doc); err != nil {
		return err
	}
	count := 0
	if len(doc.Content) > 0 {
		seq := doc.Content[0]
		if seq.Kind != yaml.SequenceNode {
			return fmt.Errorf("expected Cordis patch array")
		}
		count = len(seq.Content)
		if seq.Style&yaml.FlowStyle != 0 && len(desired) > 0 {
			if count == 0 {
				clean = strings.Join([]string{seq.HeadComment, seq.LineComment, seq.FootComment}, "\n")
			} else {
				seq.Style &^= yaml.FlowStyle
				out, err := yaml.Marshal(seq)
				if err != nil {
					return err
				}
				clean = string(out)
			}
		}
	}
	if len(desired) == 0 {
		if clean == string(raw) {
			return nil
		}
		if len(doc.Content) == 0 {
			clean = strings.TrimRight(clean, "\r\n") + "\n[]\n"
		}
		return writeFileAtomic(path, []byte(clean), 0600)
	}
	var keys []string
	for k := range desired {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	var rows []any
	for _, k := range keys {
		p := desired[k]
		envKey, err := validateDSHProviderYAMLFields(k, p)
		if err != nil {
			return err
		}
		var models []map[string]string
		for _, id := range p.Models {
			models = append(models, map[string]string{"id": id, "name": id})
		}
		cfg := map[string]any{"provider": "clowder-" + k, "displayName": p.Name, "apiKeyEnv": envKey, "api": normalizeProtocol(p.Protocol), "baseURL": p.BaseURL}
		if len(models) > 0 {
			cfg["models"] = models
		}
		rows = append(rows, map[string]any{"id": "llm-pi-ai-clowder-" + k, "name": "@deepseek-ai/dsh-llm-pi-ai/provider", "config": cfg})
	}
	data, err := json.Marshal(rows)
	if err != nil {
		return err
	}
	text := strings.TrimRight(clean, "\r\n") + "\n" + strings.TrimSpace(dshYAMLBeginMarker) + "\n- insert: " + string(data) + "\n" + strings.TrimSpace(dshYAMLEndMarker) + "\n"
	var check yaml.Node
	if err := yaml.Unmarshal([]byte(text), &check); err != nil {
		return err
	}
	if len(check.Content) != 1 || check.Content[0].Kind != yaml.SequenceNode || len(check.Content[0].Content) != count+1 {
		return fmt.Errorf("invalid merged Cordis patch")
	}
	return writeFileAtomic(path, []byte(text), 0600)
}
func patchDSHSettingsYAML(path string, desired map[string]APIProvider) error {
	rawBytes, _ := os.ReadFile(path)
	raw := string(rawBytes)
	block, err := renderDSHProvidersYAMLBlock(desired)
	if err != nil {
		return err
	}

	// Strip any existing clowder marker block first.
	cleaned, err := stripMarkerBlock(raw, dshYAMLBeginMarker, dshYAMLEndMarker)
	if err != nil {
		return err
	}
	if block == "" {
		if cleaned == raw {
			return nil
		}
		return writeFileAtomic(path, []byte(cleaned), 0o600)
	}

	// If `llm-pi-ai:` and `  providers:` already exist, insert right after `  providers:\n`.
	lines := strings.Split(cleaned, "\n")
	inLLM := false
	insertIdx := -1
	for i, ln := range lines {
		trimmed := strings.TrimSpace(ln)
		if !strings.HasPrefix(ln, " ") && !strings.HasPrefix(ln, "\t") && trimmed != "" && !strings.HasPrefix(trimmed, "#") {
			inLLM = strings.HasPrefix(trimmed, "llm-pi-ai:")
		}
		if inLLM && strings.HasPrefix(ln, "  providers:") {
			insertIdx = i + 1
			break
		}
	}

	var out string
	if insertIdx >= 0 {
		before := strings.Join(lines[:insertIdx], "\n")
		after := strings.Join(lines[insertIdx:], "\n")
		out = before + "\n" + block + after
	} else {
		base := strings.TrimRight(cleaned, "\n")
		if base != "" {
			base += "\n\n"
		}
		out = base + "llm-pi-ai:\n  providers:\n" + block
	}
	if !strings.HasSuffix(out, "\n") {
		out += "\n"
	}
	return writeFileAtomic(path, []byte(out), 0o600)
}

func stripMarkerBlock(text, beginMarker, endMarker string) (string, error) {
	lines := strings.Split(text, "\n")
	out := make([]string, 0, len(lines))
	skip := false
	for _, ln := range lines {
		if strings.TrimSpace(ln) == strings.TrimSpace(beginMarker) {
			if skip {
				return "", fmt.Errorf("duplicate provider block start")
			}
			skip = true
			continue
		}
		if skip {
			if strings.TrimSpace(ln) == strings.TrimSpace(endMarker) {
				skip = false
			}
			continue
		}
		if strings.TrimSpace(ln) == strings.TrimSpace(endMarker) {
			return "", fmt.Errorf("unexpected provider block end")
		}
		out = append(out, ln)
	}
	if skip {
		return "", fmt.Errorf("unterminated provider block")
	}
	return strings.Join(out, "\n"), nil
}

// syncOpenCodeProviders incrementally updates ~/.local/share/opencode/auth.json
// without disturbing non-owned entries.
func syncOpenCodeProviders(m *Manager, providers []APIProvider, prevOwned []string) ([]string, error) {
	if m.openCodeV2() {
		return nil, nil
	}
	p := m.opencodeAuthPathFn()
	if p == "" {
		return prevOwned, nil
	}
	desired := map[string]APIProvider{}
	var desiredKeys []string
	for _, prov := range providers {
		if !prov.Targets[AdapterOpenCode] {
			continue
		}
		if _, ok := prov.activeKey(); !ok {
			continue
		}
		slug := prov.nativeSlug()
		desired[slug] = prov
		desiredKeys = append(desiredKeys, slug)
	}
	sort.Strings(desiredKeys)

	if len(desiredKeys) == 0 && len(prevOwned) == 0 {
		return nil, nil
	}

	doc := readJSONObjectFile(p)
	for _, old := range prevOwned {
		if _, keep := desired[old]; !keep {
			delete(doc, old)
		}
	}
	for _, slug := range desiredKeys {
		prov := desired[slug]
		k, _ := prov.activeKey()
		entry := map[string]any{"type": "api", "key": k.APIKey}
		if prov.BaseURL != "" && prov.Preset == "custom" {
			entry["baseURL"] = prov.BaseURL
		}
		doc[slug] = entry
	}
	if err := writeJSONObjectFile(p, doc); err != nil {
		return prevOwned, err
	}
	return desiredKeys, nil
}
