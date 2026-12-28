package accounts

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
	clowderruntime "github.com/meow-club/clowder-ai-air/internal/runtime"
)

// Remove ambient credentials before the runner applies the member's explicit
// key. DSH also accepts per-provider environment references from its config.
func providerKeyStripEnv() []string {
	keys := append(clowderruntime.ProviderKeyEnvVars(),
		"ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_OAUTH_TOKEN", "GOOGLE_API_KEY", "KIMI_API_KEY", "MOONSHOT_API_KEY", "ZAI_API_KEY", "ZHIPU_API_KEY",
		"OPENCODE_API_KEY", "OPENCODE_GO_API_KEY", "OPENCODE_AUTH_CONTENT", "OPENCODE_CONFIG_CONTENT")
	for _, kv := range os.Environ() {
		k, _, _ := strings.Cut(kv, "=")
		upper := strings.ToUpper(k)
		if strings.HasPrefix(upper, "CLOWDER_PROV_") && strings.HasSuffix(upper, "_KEY") {
			keys = append(keys, k)
		}
	}
	return keys
}

func (m *Manager) lookupProviderKey(providerID, keyID string) (VaultFile, APIProvider, APIProviderKey, bool) {
	v := m.readProviders()
	for _, p := range v.Providers {
		if p.ID != providerID {
			continue
		}
		for _, k := range p.Keys {
			if k.ID == keyID {
				return v, p, k, true
			}
		}
	}
	return v, APIProvider{}, APIProviderKey{}, false
}

// prepareProviderKeyRuntime materializes an isolated runtime environment when a member
// is independently bound to a specific API provider key (`accountId = "provkey:<providerId>:<keyId>"`).
func (m *Manager) prepareProviderKeyRuntime(adapter, providerID, keyID string) (PreparedRuntime, error) {
	profileDir := m.accountProfileDir(adapter, "provkey-"+providerID+"-"+keyID)
	pmu := m.profileLock(profileDir)
	pmu.Lock()
	defer pmu.Unlock()
	_, prov, key, found := m.lookupProviderKey(providerID, keyID)

	if !found || strings.TrimSpace(key.APIKey) == "" {
		return PreparedRuntime{}, fmt.Errorf("成员绑定的 API 密钥 (%s) 不存在或已移除，请在「设置 → 猫猫」重新选择", providerBindingID(providerID, keyID))
	}

	alias := prov.Name
	if strings.TrimSpace(key.Alias) != "" && key.Alias != "默认 Key" {
		alias = prov.Name + " · " + key.Alias
	}
	bindingID := providerBindingID(providerID, keyID)

	switch adapter {
	case AdapterDeepSeek:
		return PreparedRuntime{
			AccountID:    bindingID,
			AccountAlias: alias,
			StripEnv:     providerKeyStripEnv(),
			ExtraEnv:     map[string]string{dshEnvKeyForProvider(prov): key.APIKey},
		}, nil
	case AdapterPi:
		return m.preparePiProviderKeyRuntime(prov, key, bindingID, alias, profileDir)
	case AdapterOpenCode:
		return m.prepareOpenCodeProviderKeyRuntime(prov, key, bindingID, alias, profileDir)
	case AdapterCodeArts:
		return m.prepareCodeArtsProviderKeyRuntime(prov, key, bindingID, alias, profileDir)
	default:
		if ps, ok := snapshotPluginProviderSyncers()[strings.ToLower(strings.TrimSpace(adapter))]; ok && ps.PrepareProviderKeyRuntime != nil {
			env, strip, err := ps.PrepareProviderKeyRuntime(prov, key, profileDir)
			if err != nil {
				return PreparedRuntime{}, err
			}
			return PreparedRuntime{
				AccountID:    bindingID,
				AccountAlias: alias,
				ProfileDir:   profileDir,
				ExtraEnv:     env,
				StripEnv:     strip,
			}, nil
		}
		return PreparedRuntime{}, fmt.Errorf("CLI %q 暂不支持绑定 API 服务商密钥", adapter)
	}
}

func (m *Manager) preparePiProviderKeyRuntime(prov APIProvider, key APIProviderKey, bindingID, alias, profileDir string) (PreparedRuntime, error) {
	if err := os.MkdirAll(profileDir, 0o700); err != nil {
		return PreparedRuntime{}, err
	}
	hostDir := m.piAgentDirFn()
	symlinkHostItems(hostDir, profileDir, "settings.json", "mcp.json", "extensions", "skills", "AGENTS.md", "AGENTS.override.md", "CLAUDE.md", "prompts")
	slug := prov.nativeSlug()
	authDoc := map[string]any{}
	if hostDir != "" {
		authDoc = readJSONObjectFile(filepath.Join(hostDir, "auth.json"))
	}
	authDoc[slug] = map[string]any{"type": "api_key", "key": key.APIKey}
	if err := writeJSONObjectFile(filepath.Join(profileDir, "auth.json"), authDoc); err != nil {
		return PreparedRuntime{}, err
	}
	// Materialize a dedicated models.json (instead of symlinking host models.json) when
	// the host file defines apiKey for this provider or when this provider needs a custom
	// models.json entry, so the bound key is never shadowed by the host active key.
	modelsDst := filepath.Join(profileDir, "models.json")
	if procutil.IsLink(modelsDst) {
		_ = procutil.Remove(modelsDst)
	}
	modelsDoc := map[string]any{}
	if hostDir != "" {
		modelsDoc = readJSONObjectFile(filepath.Join(hostDir, "models.json"))
	}
	provMap, _ := modelsDoc["providers"].(map[string]any)
	if prov.Preset == "opencode-go" && !needsPiModelsEntry(prov) {
		delete(provMap, slug)
		if len(provMap) == 0 {
			delete(modelsDoc, "providers")
		}
	} else if existing, ok := provMap[slug].(map[string]any); ok {
		existing["apiKey"] = key.APIKey
		provMap[slug] = existing
		modelsDoc["providers"] = provMap
	} else if needsPiModelsEntry(prov) {
		if provMap == nil {
			provMap = map[string]any{}
		}
		provMap[slug] = buildPiModelProviderEntry(prov, key.APIKey, nil)
		modelsDoc["providers"] = provMap
	}
	if len(modelsDoc) == 0 {
		if err := procutil.Remove(modelsDst); err != nil && !os.IsNotExist(err) {
			return PreparedRuntime{}, err
		}
	} else if err := writeJSONObjectFile(modelsDst, modelsDoc); err != nil {
		return PreparedRuntime{}, err
	}
	return PreparedRuntime{
		AccountID:    bindingID,
		AccountAlias: alias,
		ProfileDir:   profileDir,
		StripEnv:     providerKeyStripEnv(),
		ExtraEnv:     map[string]string{"PI_CODING_AGENT_DIR": profileDir},
	}, nil
}

func (m *Manager) prepareOpenCodeProviderKeyRuntime(prov APIProvider, key APIProviderKey, bindingID, alias, profileDir string) (PreparedRuntime, error) {
	if m.openCodeV2() {
		return PreparedRuntime{}, errors.New("OpenCode 2.x 暂不支持按成员独立 Key 隔离运行，请改用 Pi / DSH")
	}
	ocDir := filepath.Join(profileDir, "opencode")
	if err := os.MkdirAll(ocDir, 0o700); err != nil {
		return PreparedRuntime{}, err
	}
	authDoc := map[string]any{}
	if hostAuth := m.opencodeAuthPathFn(); hostAuth != "" {
		authDoc = readJSONObjectFile(hostAuth)
	}
	entry := map[string]any{"type": "api", "key": key.APIKey}
	if prov.BaseURL != "" && prov.Preset == "custom" {
		entry["baseURL"] = prov.BaseURL
	}
	authDoc[prov.nativeSlug()] = entry
	if err := writeJSONObjectFile(filepath.Join(ocDir, "auth.json"), authDoc); err != nil {
		return PreparedRuntime{}, err
	}
	return PreparedRuntime{
		AccountID:    bindingID,
		AccountAlias: alias,
		ProfileDir:   profileDir,
		StripEnv:     providerKeyStripEnv(),
		ExtraEnv:     map[string]string{"XDG_DATA_HOME": profileDir},
	}, nil
}

func (m *Manager) removeProviderKeyProfileDirs(providerID, keyID string) {
	if m == nil || m.vaultPath == "" || providerID == "" || keyID == "" {
		return
	}
	m.forgetProviderProbe(providerID, keyID)
	for adp := range allProviderTargetSyncers() {
		dir := m.accountProfileDir(adp, "provkey-"+providerID+"-"+keyID)
		pmu := m.profileLock(dir)
		pmu.Lock()
		// A preparation that started before the commit has now finished.
		// Never purge a binding recreated since that commit.
		if _, _, _, exists := m.lookupProviderKey(providerID, keyID); !exists {
			m.removeProfile(dir)
		}
		pmu.Unlock()
	}
}
