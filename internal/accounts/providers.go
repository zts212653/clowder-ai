package accounts

import (
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"unicode"

	"github.com/meow-club/clowder-ai-air/internal/store"
)

type providerTargetSyncer struct {
	configHint string
	sync       func(m *Manager, providers []APIProvider, prevOwned []string) (nextOwned []string, err error)
}

// BuiltinProviderPresets returns the standard upstream API provider presets for BYOK CLIs.
func BuiltinProviderPresets() []APIProviderPreset {
	return []APIProviderPreset{
		{
			ID:             "deepseek",
			Name:           "DeepSeek",
			Protocol:       ProviderProtocolOpenAI,
			DefaultBaseURL: "https://api.deepseek.com",
			KeyPlaceholder: "sk-...",
			DefaultModels:  []string{"deepseek-chat", "deepseek-reasoner"},
			SupportsQuota:  true,
		},
		{
			ID:             "opencode-go",
			Name:           "OpenCode Go",
			Protocol:       ProviderProtocolOpenAI,
			DefaultBaseURL: "https://opencode.ai/inference/go/openai/v1",
			KeyPlaceholder: "oc_sk_...",
			DefaultModels:  []string{"deepseek-v4.1-flash", "glm-5.4", "kimi-k3", "minimax-m4", "claude-haiku-5-5", "gpt-6-luna"},
			SupportsQuota:  true,
		},
		{
			ID:             "zai",
			Name:           "智谱 ZAI",
			Protocol:       ProviderProtocolOpenAI,
			DefaultBaseURL: "https://open.bigmodel.cn/api/coding/paas/v4",
			KeyPlaceholder: "智谱 API Key",
			DefaultModels:  []string{"glm-5", "glm-4.7"},
		},
		{
			ID:             "openrouter",
			Name:           "OpenRouter",
			Protocol:       ProviderProtocolOpenAI,
			DefaultBaseURL: "https://openrouter.ai/api/v1",
			KeyPlaceholder: "sk-or-...",
			SupportsQuota:  true,
		},
		{
			ID:             "anthropic",
			Name:           "Anthropic",
			Protocol:       ProviderProtocolAnthropic,
			DefaultBaseURL: "https://api.anthropic.com",
			KeyPlaceholder: "sk-ant-...",
			DefaultModels:  []string{"claude-sonnet-4-6", "claude-opus-4-6"},
		},
		{
			ID:             "openai",
			Name:           "OpenAI",
			Protocol:       ProviderProtocolOpenAI,
			DefaultBaseURL: "https://api.openai.com/v1",
			KeyPlaceholder: "sk-...",
			DefaultModels:  []string{"gpt-5.3-codex", "o3-pro"},
		},
		{
			ID:             "kimi",
			Name:           "Moonshot / Kimi",
			Protocol:       ProviderProtocolOpenAI,
			DefaultBaseURL: "https://api.moonshot.cn/v1",
			KeyPlaceholder: "sk-...",
			DefaultModels:  []string{"kimi-k2-thinking"},
		},
		{
			ID:             "gemini",
			Name:           "Google Gemini",
			Protocol:       ProviderProtocolOpenAI,
			DefaultBaseURL: "https://generativelanguage.googleapis.com/v1beta/openai",
			KeyPlaceholder: "AIza...",
			DefaultModels:  []string{"gemini-2.5-pro", "gemini-2.5-flash"},
		},
		{
			ID:             "custom",
			Name:           "自定义端点",
			Protocol:       ProviderProtocolOpenAI,
			DefaultBaseURL: "",
			KeyPlaceholder: "sk-...",
		},
	}
}

func findProviderPreset(id string) (APIProviderPreset, bool) {
	id = strings.ToLower(strings.TrimSpace(id))
	for _, p := range BuiltinProviderPresets() {
		if p.ID == id {
			return p, true
		}
	}
	return APIProviderPreset{}, false
}

// builtinProviderTargetSyncers maps every adapterID with AcceptsAPIProviders=true to its
// native config sync handler. Enforced exhaustively by TestAllBuiltinHarnessesAccountParity.
func builtinProviderTargetSyncers() map[string]providerTargetSyncer {
	return map[string]providerTargetSyncer{
		AdapterPi: {
			configHint: "~/.pi/agent/auth.json · models.json",
			sync:       syncPiProviders,
		},
		AdapterDeepSeek: {
			configHint: "~/.dsh/.env · cordis.patch.yml",
			sync:       syncDSHProviders,
		},
		AdapterOpenCode: {
			configHint: "~/.local/share/opencode/auth.json",
			sync:       syncOpenCodeProviders,
		},
		AdapterCodeArts: {
			configHint: "~/.codeartsdoer/codearts_cli.json（同步时自动注册白名单复活插件，重启不丢失）",
			sync:       syncCodeArtsProviders,
		},
	}
}

func allProviderTargetSyncers() map[string]providerTargetSyncer {
	syncers := builtinProviderTargetSyncers()
	for id, ps := range snapshotPluginProviderSyncers() {
		psCopy := ps
		syncers[id] = providerTargetSyncer{
			configHint: psCopy.ConfigHint,
			sync: func(_ *Manager, providers []APIProvider, prevOwned []string) ([]string, error) {
				return psCopy.Sync(providers, prevOwned)
			},
		}
	}
	return syncers
}

// ProviderTargets returns the ordered list of CLIs (built-in + plugin) capable of receiving synced API providers,
// derived directly from Manager.Capabilities() (which mirrors runtime.AllSpecs()).
func (m *Manager) ProviderTargets() []APIProviderTarget {
	return m.providerTargetsFromCaps(m.Capabilities())
}

func (m *Manager) providerTargetsFromCaps(caps []AdapterCapability) []APIProviderTarget {
	syncers := allProviderTargetSyncers()
	out := make([]APIProviderTarget, 0, len(syncers))
	for _, cap := range caps {
		if !cap.AcceptsAPIProviders {
			continue
		}
		hint := ""
		if s, ok := syncers[cap.ID]; ok {
			hint = s.configHint
		}
		target := APIProviderTarget{
			ID:         cap.ID,
			Label:      cap.Label,
			Installed:  cap.Installed,
			ConfigHint: hint,
		}
		if cap.ID == AdapterOpenCode && m.openCodeV2() {
			target.Unavailable = true
			target.UnavailableReason = "OpenCode 2.x 暂不支持自动同步或成员独立 Key，复制命令后在终端运行"
			target.UnavailableCommand = "opencode auth login opencode-go"
		}
		out = append(out, target)
	}
	return out
}

func maskAPIKey(key string) string {
	k := strings.TrimSpace(key)
	if len(k) <= 8 {
		if k == "" {
			return ""
		}
		return "••••"
	}
	prefix := ""
	switch {
	case strings.HasPrefix(k, "oc_sk_"), strings.HasPrefix(k, "oc_sk-"):
		prefix = k[:6]
	case strings.HasPrefix(k, "sk-ant-"):
		prefix = "sk-ant-"
	case strings.HasPrefix(k, "sk-or-"):
		prefix = "sk-or-"
	case strings.HasPrefix(k, "sk-"):
		prefix = "sk-"
	case strings.HasPrefix(k, "xai-"):
		prefix = "xai-"
	case strings.HasPrefix(k, "AIza"):
		prefix = "AIza"
	default:
		if len(k) >= 3 {
			prefix = k[:3]
		}
	}
	return prefix + "••••" + k[len(k)-4:]
}

func randomShortID(prefix string) string {
	var b [4]byte
	_, _ = rand.Read(b[:])
	return prefix + "-" + hex.EncodeToString(b[:])
}

func sanitizeProviderSlug(raw string) string {
	raw = strings.ToLower(strings.TrimSpace(raw))
	var b strings.Builder
	prevDash := false
	for _, r := range raw {
		if (r >= 'a' && r <= 'z') || (r >= '0' && r <= '9') {
			b.WriteRune(r)
			prevDash = false
		} else if !prevDash && b.Len() > 0 {
			b.WriteByte('-')
			prevDash = true
		}
	}
	out := strings.Trim(b.String(), "-")
	if out == "" {
		return "provider"
	}
	if len(out) > 32 {
		out = strings.Trim(out[:32], "-")
	}
	return out
}

func hasControlOrLineBreak(s string) bool {
	for _, r := range s {
		if r < 0x20 || r == 0x7f || r == '\u2028' || r == '\u2029' || unicode.IsControl(r) {
			return true
		}
	}
	return false
}

func validateAPIKey(raw string, minLen int) (string, error) {
	if strings.ContainsAny(raw, "\r\n\x00") || hasControlOrLineBreak(raw) {
		return "", errors.New("API Key 不能包含换行或控制字符")
	}
	key := strings.TrimSpace(raw)
	if len(key) < minLen {
		return "", errors.New("请填写有效的 API Key")
	}
	if len(key) > 4096 {
		return "", errors.New("API Key 长度超出限制")
	}
	for i := 0; i < len(key); i++ {
		if key[i] < 0x21 || key[i] > 0x7e {
			return "", errors.New("API Key 不能包含空白、换行或控制字符")
		}
	}
	return key, nil
}

func validateEnvKey(key string) error {
	if key == "" {
		return errors.New("环境变量名不能为空")
	}
	for i := 0; i < len(key); i++ {
		b := key[i]
		isLetter := (b >= 'A' && b <= 'Z') || (b >= 'a' && b <= 'z') || b == '_'
		isDigit := b >= '0' && b <= '9'
		if i == 0 && !isLetter {
			return errors.New("环境变量名格式无效")
		}
		if !isLetter && !isDigit {
			return errors.New("环境变量名格式无效")
		}
	}
	return nil
}

func validateEnvValue(val string) error {
	if val == "" {
		return errors.New("环境变量值不能为空")
	}
	for i := 0; i < len(val); i++ {
		if val[i] < 0x21 || val[i] > 0x7e {
			return errors.New("环境变量值包含非法换行、空白或控制字符")
		}
	}
	return nil
}

func validateSingleLineText(raw, fieldLabel string) (string, error) {
	if hasControlOrLineBreak(raw) {
		return "", fmt.Errorf("%s不能包含换行或控制字符", fieldLabel)
	}
	trimmed := strings.TrimSpace(raw)
	if err := store.CheckMaxRunes(fieldLabel, trimmed, store.MaxTitleRunes); err != nil {
		return "", err
	}
	return trimmed, nil
}

func validateProviderBaseURL(raw string) (string, error) {
	if hasControlOrLineBreak(raw) {
		return "", errors.New("Base URL 不能包含换行或控制字符")
	}
	u := strings.TrimRight(strings.TrimSpace(raw), "/")
	if u == "" {
		return "", nil
	}
	for _, r := range u {
		if unicode.IsSpace(r) || unicode.IsControl(r) {
			return "", errors.New("Base URL 不能包含空白或控制字符")
		}
	}
	parsed, err := url.Parse(u)
	if err != nil || (parsed.Scheme != "http" && parsed.Scheme != "https") || parsed.Host == "" {
		return "", errors.New("Base URL 格式无效，仅支持 http:// 或 https:// 地址")
	}
	return u, nil
}

func validateProviderModels(models []string) ([]string, error) {
	for _, raw := range models {
		if hasControlOrLineBreak(raw) {
			return nil, errors.New("模型名称不能包含换行或控制字符")
		}
	}
	out := normalizeModelsList(models)
	for _, mid := range out {
		for _, r := range mid {
			if unicode.IsSpace(r) || unicode.IsControl(r) {
				return nil, errors.New("模型名称不能包含空白、换行或控制字符")
			}
		}
	}
	return out, nil
}

func normalizeModelsList(models []string) []string {
	seen := map[string]bool{}
	out := make([]string, 0, len(models))
	for _, raw := range models {
		for _, part := range strings.Split(raw, ",") {
			m := strings.TrimSpace(part)
			if m == "" || seen[m] {
				continue
			}
			seen[m] = true
			out = append(out, m)
		}
	}
	return out
}

func normalizeProtocol(p string) string {
	switch strings.ToLower(strings.TrimSpace(p)) {
	case ProviderProtocolAnthropic, "anthropic":
		return ProviderProtocolAnthropic
	default:
		return ProviderProtocolOpenAI
	}
}

func normalizeTargetsMap(in map[string]bool) map[string]bool {
	syncers := allProviderTargetSyncers()
	out := make(map[string]bool, len(syncers))
	for id := range syncers {
		if in != nil && in[id] {
			out[id] = true
		}
	}
	return out
}

func providerBindingID(providerID, keyID string) string {
	return ProviderKeyBindingPrefix + providerID + ":" + keyID
}

func parseProviderBindingID(accountID string) (providerID, keyID string, ok bool) {
	if !strings.HasPrefix(accountID, ProviderKeyBindingPrefix) {
		return "", "", false
	}
	rest := strings.TrimPrefix(accountID, ProviderKeyBindingPrefix)
	pid, kid, has := strings.Cut(rest, ":")
	pid = strings.TrimSpace(pid)
	kid = strings.TrimSpace(kid)
	if !has || pid == "" || kid == "" {
		return "", "", false
	}
	return pid, kid, true
}

func providerKeyProbeCacheKey(providerID, keyID string) string {
	return providerID + ":" + keyID
}

func (p APIProvider) activeKey() (APIProviderKey, bool) {
	for _, k := range p.Keys {
		if k.Active && strings.TrimSpace(k.APIKey) != "" {
			return k, true
		}
	}
	for _, k := range p.Keys {
		if strings.TrimSpace(k.APIKey) != "" {
			return k, true
		}
	}
	return APIProviderKey{}, false
}

func (p APIProvider) nativeSlug() string {
	if s := strings.TrimSpace(p.NativeKey); s != "" {
		return s
	}
	return p.ID
}

func (m *Manager) toProviderView(p APIProvider, probes map[string]APIProviderKeyProbe) APIProviderView {
	keys := make([]APIProviderKeyView, 0, len(p.Keys))
	for _, k := range p.Keys {
		var prPtr *APIProviderKeyProbe
		if pr, ok := probes[providerKeyProbeCacheKey(p.ID, k.ID)]; ok && (pr.ReadAt != nil || pr.Status != "" || pr.Balance != "" || pr.Error != "") {
			cp := pr
			prPtr = &cp
		}
		alias := strings.TrimSpace(k.Alias)
		if alias == "" {
			alias = "默认 Key"
		}
		keys = append(keys, APIProviderKeyView{
			ID:        k.ID,
			BindingID: providerBindingID(p.ID, k.ID),
			Alias:     alias,
			MaskedKey: maskAPIKey(k.APIKey),
			Active:    k.Active,
			CreatedAt: k.CreatedAt,
			UpdatedAt: k.UpdatedAt,
			Probe:     prPtr,
		})
	}
	sort.SliceStable(keys, func(i, j int) bool {
		if keys[i].Active != keys[j].Active {
			return keys[i].Active
		}
		return false
	})
	targets := map[string]bool{}
	for k, v := range p.Targets {
		if v {
			targets[k] = true
		}
	}
	models := append([]string{}, p.Models...)
	return APIProviderView{
		ID:        p.ID,
		Preset:    p.Preset,
		Name:      p.Name,
		Protocol:  normalizeProtocol(p.Protocol),
		BaseURL:   p.BaseURL,
		Models:    models,
		Targets:   targets,
		Keys:      keys,
		CreatedAt: p.CreatedAt,
		UpdatedAt: p.UpdatedAt,
	}
}

func (m *Manager) openCodeV2() bool {
	var path string
	if m.opencodeDBPathFn != nil {
		path = m.opencodeDBPathFn()
	} else if auth := m.opencodeAuthPathFn(); auth != "" {
		path = filepath.Join(filepath.Dir(auth), "opencode.db")
	}
	_, err := os.Stat(path)
	return err == nil
}

func (m *Manager) providerTargets(in map[string]bool) map[string]bool {
	out := normalizeTargetsMap(in)
	if out[AdapterOpenCode] && m.openCodeV2() {
		delete(out, AdapterOpenCode)
	}
	return out
}

// ActiveAPIProviderKey is for in-process quota probes only. Never serialize its result.
func (m *Manager) ActiveAPIProviderKey(preset string) (key, baseURL string) {
	m.mu.Lock()
	defer m.mu.Unlock()
	for _, p := range m.readVaultLocked().Providers {
		if p.Preset == preset {
			if k, ok := p.activeKey(); ok {
				return k.APIKey, p.BaseURL
			}
		}
	}
	return "", ""
}

func (m *Manager) OnProviderChange(fn func(string)) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.onProviderChange = fn
}

func (m *Manager) notifyProviderChange(preset string) {
	m.mu.Lock()
	fn := m.onProviderChange
	m.mu.Unlock()
	if fn != nil {
		fn(preset)
	}
}
