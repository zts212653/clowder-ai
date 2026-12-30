package plugins

import (
	"context"
	"encoding/json"
	"fmt"
	"log"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
)

const (
	settingsActionConfigure = "configure"
	settingsActionTest      = "test"
	lifecycleActionEnable   = "enable"
	lifecycleActionDisable  = "disable"

	settingsDirName = ".settings"
)

var validSettingKeyRe = regexp.MustCompile(`^[A-Za-z][A-Za-z0-9_.-]{0,63}$`)

// SettingOptionSpec defines a selectable choice for a "select" plugin setting field.
type SettingOptionSpec struct {
	Value string `json:"value"`
	Label string `json:"label,omitempty"`
}

// SettingFieldSpec declaratively describes a single user-configurable plugin field in clowder-plugin.json.
// Supported types: text, secret, boolean, select, agent, list.
type SettingFieldSpec struct {
	Key         string              `json:"key"`
	Label       string              `json:"label"`
	Type        string              `json:"type"` // "text" | "secret" | "boolean" | "select" | "agent" | "list"
	Required    bool                `json:"required,omitempty"`
	Description string              `json:"description,omitempty"`
	Placeholder string              `json:"placeholder,omitempty"`
	Default     any                 `json:"default,omitempty"`
	Options     []SettingOptionSpec `json:"options,omitempty"`
	Monospace   bool                `json:"monospace,omitempty"`
	ItemLabel   string              `json:"itemLabel,omitempty"`
	ItemFields  []SettingFieldSpec  `json:"itemFields,omitempty"`
}

// SettingsSnapshot is the public, secret-redacted configuration view returned to the UI/CLI.
type SettingsSnapshot struct {
	PluginID   string             `json:"pluginId"`
	Fields     []SettingFieldSpec `json:"fields"`
	Values     map[string]any     `json:"values"`
	Secrets    map[string]string  `json:"secrets,omitempty"`
	Missing    []string           `json:"missing,omitempty"`
	Configured bool               `json:"configured"`
	CanTest    bool               `json:"canTest"`
	UpdatedAt  string             `json:"updatedAt,omitempty"`
}

// SaveSettingsRequest updates a plugin's stored settings.
// Empty/omitted secret fields preserve existing stored values unless listed in ClearSecrets.
type SaveSettingsRequest struct {
	Values       map[string]any `json:"values"`
	ClearSecrets []string       `json:"clearSecrets,omitempty"`
}

// SettingsTestResult is returned by a plugin's optional `test` hook.
type SettingsTestResult struct {
	OK        bool   `json:"ok"`
	Message   string `json:"message,omitempty"`
	LatencyMs int64  `json:"latencyMs"`
}

type storedSettingsFile struct {
	Version   int            `json:"version"`
	UpdatedAt string         `json:"updatedAt,omitempty"`
	Values    map[string]any `json:"values"`
}

func validateSettingSpecs(pluginID string, raw []SettingFieldSpec) ([]SettingFieldSpec, error) {
	return validateSettingSpecsNested(pluginID, raw, true)
}

func validateSettingSpecsNested(pluginID string, raw []SettingFieldSpec, allowList bool) ([]SettingFieldSpec, error) {
	if len(raw) == 0 {
		return nil, nil
	}
	seen := map[string]bool{}
	out := make([]SettingFieldSpec, 0, len(raw))
	for i, item := range raw {
		norm, err := normalizeSettingSpec(pluginID, i, item, allowList)
		if err != nil {
			return nil, err
		}
		if seen[norm.Key] {
			return nil, fmt.Errorf("插件 %q 声明了重复的配置项 %q", pluginID, norm.Key)
		}
		seen[norm.Key] = true
		out = append(out, norm)
	}
	return out, nil
}

func normalizeSettingSpec(pluginID string, idx int, item SettingFieldSpec, allowList bool) (SettingFieldSpec, error) {
	key := strings.TrimSpace(item.Key)
	if !validSettingKeyRe.MatchString(key) || key == settingListIDKey {
		return SettingFieldSpec{}, fmt.Errorf("插件 %q 的 settings[%d].key %q 无效", pluginID, idx, item.Key)
	}
	label := strings.TrimSpace(item.Label)
	if label == "" {
		return SettingFieldSpec{}, fmt.Errorf("插件 %q 的配置项 %q 缺少 label", pluginID, key)
	}
	typ := strings.ToLower(strings.TrimSpace(item.Type))
	switch typ {
	case "text", "secret", "boolean", "select", "agent":
	case "list":
		if !allowList {
			return SettingFieldSpec{}, fmt.Errorf("插件 %q 的列表子配置项 %q 不支持嵌套 list", pluginID, key)
		}
	default:
		return SettingFieldSpec{}, fmt.Errorf("插件 %q 的配置项 %q 使用了不支持的 type %q", pluginID, key, item.Type)
	}
	norm := SettingFieldSpec{
		Key:         key,
		Label:       label,
		Type:        typ,
		Required:    item.Required,
		Description: strings.TrimSpace(item.Description),
		Placeholder: strings.TrimSpace(item.Placeholder),
		Monospace:   item.Monospace,
		ItemLabel:   strings.TrimSpace(item.ItemLabel),
	}
	switch typ {
	case "secret":
		if item.Default != nil {
			return SettingFieldSpec{}, fmt.Errorf("插件 %q 的密钥配置项 %q 不允许在清单中写死 default", pluginID, key)
		}
	case "boolean":
		if item.Default != nil {
			b, ok := item.Default.(bool)
			if !ok {
				return SettingFieldSpec{}, fmt.Errorf("插件 %q 的布尔配置项 %q 的 default 必须为布尔值", pluginID, key)
			}
			norm.Default = b
		}
	case "text", "agent":
		if item.Default != nil {
			s, ok := item.Default.(string)
			if !ok {
				return SettingFieldSpec{}, fmt.Errorf("插件 %q 的配置项 %q 的 default 必须为字符串", pluginID, key)
			}
			norm.Default = s
		}
	case "select":
		opts, validSet, err := validateSettingOptions(pluginID, key, item.Options)
		if err != nil {
			return SettingFieldSpec{}, err
		}
		norm.Options = opts
		if item.Default != nil {
			s, ok := item.Default.(string)
			if !ok || !validSet[s] {
				return SettingFieldSpec{}, fmt.Errorf("插件 %q 的下拉配置项 %q 的 default 不在 options 范围内", pluginID, key)
			}
			norm.Default = s
		}
	case "list":
		if item.Default != nil {
			return SettingFieldSpec{}, fmt.Errorf("插件 %q 的列表配置项 %q 不支持声明 default", pluginID, key)
		}
		if len(item.ItemFields) == 0 {
			return SettingFieldSpec{}, fmt.Errorf("插件 %q 的列表配置项 %q 缺少 itemFields", pluginID, key)
		}
		if len(item.ItemFields) > maxSettingItemFields {
			return SettingFieldSpec{}, fmt.Errorf("插件 %q 的列表配置项 %q 子字段数超过上限 %d", pluginID, key, maxSettingItemFields)
		}
		sub, err := validateSettingSpecsNested(pluginID, item.ItemFields, false)
		if err != nil {
			return SettingFieldSpec{}, err
		}
		norm.ItemFields = sub
	}
	return norm, nil
}

func validateSettingOptions(pluginID, key string, raw []SettingOptionSpec) ([]SettingOptionSpec, map[string]bool, error) {
	if len(raw) == 0 {
		return nil, nil, fmt.Errorf("插件 %q 的下拉配置项 %q 缺少 options", pluginID, key)
	}
	seen := map[string]bool{}
	out := make([]SettingOptionSpec, 0, len(raw))
	for _, opt := range raw {
		val := strings.TrimSpace(opt.Value)
		if val == "" {
			return nil, nil, fmt.Errorf("插件 %q 的下拉配置项 %q 包含空 option value", pluginID, key)
		}
		if seen[val] {
			return nil, nil, fmt.Errorf("插件 %q 的下拉配置项 %q 包含重复 option %q", pluginID, key, val)
		}
		seen[val] = true
		lbl := strings.TrimSpace(opt.Label)
		if lbl == "" {
			lbl = val
		}
		out = append(out, SettingOptionSpec{Value: val, Label: lbl})
	}
	return out, seen, nil
}

func hasSettingsOrToggleHook(h *HookSpec) bool {
	if h == nil {
		return false
	}
	return h.SupportsAction(settingsActionConfigure) ||
		h.SupportsAction(settingsActionTest) ||
		h.SupportsAction(lifecycleActionEnable) ||
		h.SupportsAction(lifecycleActionDisable)
}

func settingsCapabilities(mf Manifest) []string {
	var caps []string
	if len(mf.Settings) > 0 {
		caps = append(caps, "参数配置")
	}
	if mf.Hook.SupportsAction(settingsActionTest) {
		caps = append(caps, "连接检测")
	}
	return caps
}

func (m *Manager) settingsFilePath(id string) string {
	return filepath.Join(m.dir, settingsDirName, id+".json")
}

func readStoredSettingsFromDir(pluginsDir, id string) storedSettingsFile {
	out := storedSettingsFile{Version: 1, Values: map[string]any{}}
	if strings.TrimSpace(pluginsDir) == "" {
		return out
	}
	raw, err := os.ReadFile(filepath.Join(pluginsDir, settingsDirName, id+".json"))
	if err != nil {
		return out
	}
	if json.Unmarshal(raw, &out) != nil || out.Values == nil {
		return storedSettingsFile{Version: 1, Values: map[string]any{}}
	}
	if out.Version == 0 {
		out.Version = 1
	}
	return out
}

func (m *Manager) readStoredSettings(id string) storedSettingsFile {
	return readStoredSettingsFromDir(m.dir, id)
}

func (m *Manager) writeStoredSettings(id string, values map[string]any) (string, error) {
	dir := filepath.Join(m.dir, settingsDirName)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return "", err
	}
	now := time.Now().UTC().Format(time.RFC3339)
	doc := storedSettingsFile{
		Version:   1,
		UpdatedAt: now,
		Values:    values,
	}
	raw, err := json.MarshalIndent(doc, "", "  ")
	if err != nil {
		return "", err
	}
	raw = append(raw, '\n')
	if err := procutil.WriteFileAtomic(m.settingsFilePath(id), raw, 0o600); err != nil {
		return "", err
	}
	return now, nil
}

func maskSecretValue(val string) string {
	val = strings.TrimSpace(val)
	if val == "" {
		return ""
	}
	runes := []rune(val)
	if len(runes) <= 4 {
		return "••••"
	}
	return "••••" + string(runes[len(runes)-4:])
}

func effectiveSettingsValues(fields []SettingFieldSpec, stored map[string]any) map[string]any {
	out := make(map[string]any, len(fields))
	for _, f := range fields {
		v, ok := stored[f.Key]
		switch f.Type {
		case "boolean":
			if b, isBool := v.(bool); ok && isBool {
				out[f.Key] = b
			} else if def, isBool := f.Default.(bool); isBool {
				out[f.Key] = def
			} else {
				out[f.Key] = false
			}
		case "select":
			s, _ := v.(string)
			if s == "" {
				if def, isStr := f.Default.(string); isStr {
					s = def
				} else if len(f.Options) > 0 {
					s = f.Options[0].Value
				}
			}
			out[f.Key] = s
		case "secret":
			s, _ := v.(string)
			out[f.Key] = s
		case "list":
			out[f.Key] = effectiveSettingList(f, v)
		default: // text, agent
			s, _ := v.(string)
			if !ok {
				if def, isStr := f.Default.(string); isStr {
					s = def
				}
			}
			out[f.Key] = s
		}
	}
	return out
}

func missingRequiredSettingKeys(fields []SettingFieldSpec, effective map[string]any) []string {
	var missing []string
	for _, f := range fields {
		if f.Type == "list" {
			items := coerceSettingListMaps(effective[f.Key])
			if f.Required && len(items) == 0 {
				missing = append(missing, f.Key)
				continue
			}
			for i, row := range items {
				for _, sub := range f.ItemFields {
					if !sub.Required || sub.Type == "boolean" {
						continue
					}
					s, _ := row[sub.Key].(string)
					if strings.TrimSpace(s) == "" {
						missing = append(missing, fmt.Sprintf("%s.%d.%s", f.Key, i, sub.Key))
					}
				}
			}
			continue
		}
		if !f.Required || f.Type == "boolean" {
			continue
		}
		s, _ := effective[f.Key].(string)
		if strings.TrimSpace(s) == "" {
			missing = append(missing, f.Key)
		}
	}
	return missing
}

func buildSettingsSnapshot(id string, mf Manifest, stored storedSettingsFile) SettingsSnapshot {
	eff := effectiveSettingsValues(mf.Settings, stored.Values)
	missing := missingRequiredSettingKeys(mf.Settings, eff)
	pubVals := make(map[string]any, len(mf.Settings))
	secrets := map[string]string{}
	for _, f := range mf.Settings {
		switch f.Type {
		case "secret":
			pubVals[f.Key] = ""
			if s, _ := eff[f.Key].(string); strings.TrimSpace(s) != "" {
				secrets[f.Key] = maskSecretValue(s)
			}
		case "list":
			pubVals[f.Key] = snapshotSettingList(f, eff[f.Key], secrets)
		default:
			pubVals[f.Key] = eff[f.Key]
		}
	}
	if len(secrets) == 0 {
		secrets = nil
	}
	return SettingsSnapshot{
		PluginID:   id,
		Fields:     append([]SettingFieldSpec(nil), mf.Settings...),
		Values:     pubVals,
		Secrets:    secrets,
		Missing:    missing,
		Configured: len(missing) == 0,
		CanTest:    mf.Hook.SupportsAction(settingsActionTest),
		UpdatedAt:  stored.UpdatedAt,
	}
}

func mergeSettingsDraft(fields []SettingFieldSpec, existing map[string]any, req SaveSettingsRequest) (map[string]any, error) {
	clearSet := map[string]bool{}
	for _, k := range req.ClearSecrets {
		clearSet[strings.TrimSpace(k)] = true
	}
	return mergeSettingFieldsMap(fields, existing, req.Values, clearSet, "")
}

func mergeSettingFieldsMap(
	fields []SettingFieldSpec,
	existing map[string]any,
	incoming map[string]any,
	clearSet map[string]bool,
	secretPrefix string,
) (map[string]any, error) {
	merged := effectiveSettingsValues(fields, existing)
	for _, f := range fields {
		raw, provided := incoming[f.Key]
		secretKey := f.Key
		if secretPrefix != "" {
			secretKey = secretPrefix + "." + f.Key
		}
		switch f.Type {
		case "boolean":
			if !provided {
				continue
			}
			b, ok := raw.(bool)
			if !ok {
				return nil, fmt.Errorf("配置项「%s」必须为布尔值", f.Label)
			}
			merged[f.Key] = b
		case "secret":
			if clearSet[secretKey] {
				merged[f.Key] = ""
				continue
			}
			if !provided || raw == nil {
				continue
			}
			s, ok := raw.(string)
			if !ok {
				return nil, fmt.Errorf("配置项「%s」必须为字符串", f.Label)
			}
			if strings.TrimSpace(s) != "" {
				merged[f.Key] = strings.TrimSpace(s)
			}
		case "select":
			if !provided {
				continue
			}
			s, ok := raw.(string)
			if !ok {
				return nil, fmt.Errorf("配置项「%s」必须为字符串", f.Label)
			}
			s = strings.TrimSpace(s)
			if !settingOptionAllowed(f.Options, s) {
				return nil, fmt.Errorf("配置项「%s」的值 %q 不在允许选项中", f.Label, s)
			}
			merged[f.Key] = s
		case "list":
			if !provided {
				continue
			}
			nextList, err := mergeSettingList(f, merged[f.Key], raw, clearSet)
			if err != nil {
				return nil, err
			}
			merged[f.Key] = nextList
		default: // text, agent
			if !provided {
				continue
			}
			if raw == nil {
				merged[f.Key] = ""
				continue
			}
			s, ok := raw.(string)
			if !ok {
				return nil, fmt.Errorf("配置项「%s」必须为字符串", f.Label)
			}
			merged[f.Key] = strings.TrimSpace(s)
		}
	}
	return merged, nil
}

func settingOptionAllowed(opts []SettingOptionSpec, val string) bool {
	for _, o := range opts {
		if o.Value == val {
			return true
		}
	}
	return false
}

func (m *Manager) lookupHealthyPlugin(id string) (*loadedPlugin, error) {
	id = strings.ToLower(strings.TrimSpace(id))
	if !validPluginIDRe.MatchString(id) {
		return nil, fmt.Errorf("无效的插件 id %q", id)
	}
	m.mu.RLock()
	lp, ok := m.loaded[id]
	m.mu.RUnlock()
	if !ok || lp == nil {
		return nil, fmt.Errorf("未找到插件 %q", id)
	}
	if lp.Err != "" {
		return nil, fmt.Errorf("插件 %q 当前存在加载异常: %s", id, lp.Err)
	}
	return lp, nil
}

// GetSettings returns the redacted configuration snapshot for an installed plugin.
func (m *Manager) GetSettings(id string) (SettingsSnapshot, error) {
	lp, err := m.lookupHealthyPlugin(id)
	if err != nil {
		return SettingsSnapshot{}, err
	}
	stored := m.readStoredSettings(lp.ID)
	return buildSettingsSnapshot(lp.ID, lp.Manifest, stored), nil
}

// SaveSettings validates and merges settings, runs the optional `configure` hook,
// persists values to a 0600 file under `<pluginsDir>/settings/<id>.json`, and reloads.
func (m *Manager) SaveSettings(ctx context.Context, id string, req SaveSettingsRequest) (SettingsSnapshot, PluginInfo, error) {
	lp, err := m.lookupHealthyPlugin(id)
	if err != nil {
		return SettingsSnapshot{}, PluginInfo{}, err
	}
	if len(lp.Manifest.Settings) == 0 {
		return SettingsSnapshot{}, PluginInfo{}, fmt.Errorf("插件 %q 未声明配置项", lp.ID)
	}

	m.opMu.Lock()
	defer m.opMu.Unlock()

	existing := m.readStoredSettings(lp.ID)
	merged, err := mergeSettingsDraft(lp.Manifest.Settings, existing.Values, req)
	if err != nil {
		return SettingsSnapshot{}, PluginInfo{}, err
	}
	if missing := missingRequiredSettingKeys(lp.Manifest.Settings, merged); len(missing) > 0 {
		return SettingsSnapshot{}, PluginInfo{}, fmt.Errorf("请先填写必填项: %s", strings.Join(missingLabels(lp.Manifest.Settings, missing), "、"))
	}

	if lp.Manifest.Hook.SupportsAction(settingsActionConfigure) {
		if err := m.invokeLifecycleHook(ctx, lp.Dir, lp.ID, lp.Manifest.Hook, settingsActionConfigure, map[string]any{
			"version":  lp.Manifest.Version,
			"enabled":  lp.Enabled,
			"settings": merged,
		}, ""); err != nil {
			return SettingsSnapshot{}, PluginInfo{}, fmt.Errorf("应用配置失败: %w", err)
		}
	}

	updatedAt, err := m.writeStoredSettings(lp.ID, merged)
	if err != nil {
		return SettingsSnapshot{}, PluginInfo{}, err
	}

	m.Reload()
	snap := buildSettingsSnapshot(lp.ID, lp.Manifest, storedSettingsFile{
		Version:   1,
		UpdatedAt: updatedAt,
		Values:    merged,
	})
	for _, info := range m.List() {
		if info.ID == lp.ID {
			return snap, info, nil
		}
	}
	return snap, lp.toInfoWithSettings(storedSettingsFile{Version: 1, UpdatedAt: updatedAt, Values: merged}), nil
}

// TestSettings runs the plugin's optional `test` hook against draft + stored settings without writing disk.
func (m *Manager) TestSettings(ctx context.Context, id string, req SaveSettingsRequest) (SettingsTestResult, error) {
	lp, err := m.lookupHealthyPlugin(id)
	if err != nil {
		return SettingsTestResult{}, err
	}
	if !lp.Manifest.Hook.SupportsAction(settingsActionTest) {
		return SettingsTestResult{}, fmt.Errorf("插件 %q 未提供测试连接能力", lp.ID)
	}
	existing := m.readStoredSettings(lp.ID)
	merged, err := mergeSettingsDraft(lp.Manifest.Settings, existing.Values, req)
	if err != nil {
		return SettingsTestResult{}, err
	}
	if missing := missingRequiredSettingKeys(lp.Manifest.Settings, merged); len(missing) > 0 {
		return SettingsTestResult{}, fmt.Errorf("请先填写必填项后再测试连接: %s", strings.Join(missingLabels(lp.Manifest.Settings, missing), "、"))
	}

	if ctx == nil {
		ctx = context.Background()
	}
	start := time.Now()
	raw, err := invokeHook(ctx, lp.Dir, lp.ID, lp.Manifest.Hook, HookRequest{
		Action: settingsActionTest,
		Payload: map[string]any{
			"version":  lp.Manifest.Version,
			"enabled":  lp.Enabled,
			"settings": merged,
		},
		host: m.hostEnv(),
	})
	elapsed := time.Since(start).Milliseconds()
	if err != nil {
		return SettingsTestResult{
			OK:        false,
			Message:   err.Error(),
			LatencyMs: elapsed,
		}, nil
	}
	res := SettingsTestResult{OK: true, LatencyMs: elapsed}
	if len(raw) > 0 {
		var parsed struct {
			OK      *bool  `json:"ok"`
			Message string `json:"message"`
		}
		if json.Unmarshal(raw, &parsed) == nil {
			if parsed.OK != nil {
				res.OK = *parsed.OK
			}
			res.Message = strings.TrimSpace(parsed.Message)
		}
	}
	if res.Message == "" && res.OK {
		res.Message = "连接正常"
	}
	return res, nil
}

func missingLabels(fields []SettingFieldSpec, missingKeys []string) []string {
	byKey := make(map[string]SettingFieldSpec, len(fields))
	for _, f := range fields {
		byKey[f.Key] = f
	}
	out := make([]string, 0, len(missingKeys))
	for _, k := range missingKeys {
		if f, ok := byKey[k]; ok {
			out = append(out, f.Label)
			continue
		}
		if parts := strings.SplitN(k, ".", 3); len(parts) == 3 {
			if f, ok := byKey[parts[0]]; ok && f.Type == "list" {
				idx, _ := strconv.Atoi(parts[1])
				itemName := f.ItemLabel
				if itemName == "" {
					itemName = f.Label
				}
				subLabel := parts[2]
				for _, sub := range f.ItemFields {
					if sub.Key == parts[2] {
						subLabel = sub.Label
						break
					}
				}
				out = append(out, fmt.Sprintf("%s #%d 的 %s", itemName, idx+1, subLabel))
				continue
			}
		}
		out = append(out, k)
	}
	return out
}

func (m *Manager) settingsPayloadForHook(id string, fields []SettingFieldSpec) map[string]any {
	if len(fields) == 0 {
		return nil
	}
	stored := m.readStoredSettings(id)
	return effectiveSettingsValues(fields, stored.Values)
}

func (m *Manager) invokeToggleHook(ctx context.Context, lp *loadedPlugin, enabled bool) error {
	if lp == nil || lp.Err != "" || lp.Manifest.Hook == nil {
		return nil
	}
	action := lifecycleActionDisable
	if enabled {
		action = lifecycleActionEnable
	}
	if !lp.Manifest.Hook.SupportsAction(action) {
		return nil
	}
	payload := map[string]any{
		"version": lp.Manifest.Version,
		"enabled": enabled,
	}
	if s := m.settingsPayloadForHook(lp.ID, lp.Manifest.Settings); s != nil {
		payload["settings"] = s
	}
	if err := m.invokeLifecycleHook(ctx, lp.Dir, lp.ID, lp.Manifest.Hook, action, payload, ""); err != nil {
		if !enabled {
			log.Printf("warn: plugin %q disable hook failed (continuing disable): %v", lp.ID, err)
			return nil
		}
		return fmt.Errorf("启用插件 %q 失败: %w", lp.ID, err)
	}
	return nil
}
