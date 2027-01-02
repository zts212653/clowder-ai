package accounts

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"sync"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/usage"
)

// ErrProviderNotFound is returned when an API provider ID does not exist in the vault.
var ErrProviderNotFound = errors.New("API provider not found")

// providerManager serializes native configuration writes separately from
// probe snapshots. Only the final file replacement shares the account vault.
type providerManager struct {
	writeMu  sync.Mutex
	mu       sync.Mutex
	closed   bool
	probes   map[string]APIProviderKeyProbe
	onChange func(string)
	flights  map[string]*goKeyFlight
	observe  func(usage.QuotaCard)
}

func (pm *providerManager) close() {
	pm.mu.Lock()
	pm.closed = true
	pm.mu.Unlock()
}

func (m *Manager) OnProviderChange(fn func(string)) {
	m.providers.mu.Lock()
	m.providers.onChange = fn
	m.providers.mu.Unlock()
}

func (m *Manager) notifyProviderChange(preset string, targets map[string]bool) {
	m.providers.mu.Lock()
	fn := m.providers.onChange
	m.providers.mu.Unlock()
	if fn != nil {
		fn(preset)
	}
	for t, on := range targets {
		if on {
			m.notifySwitch(t, SwitchReasonProviderChange)
		}
	}
}

// Caller holds providers.writeMu. Host and plugin I/O may be slow. Merge only the
// provider fields into the latest vault, preserving concurrent account changes.
func (m *Manager) commitProviders(v VaultFile, syncHost bool) error {
	if syncHost {
		if err := m.syncAPIProvidersLocked(&v); err != nil {
			return err
		}
	}
	return m.replaceVaultProviders(v.Providers, v.ProvidersSeeded, v.ProviderApplied)
}

func (m *Manager) discoverProviders() {
	m.providers.writeMu.Lock()
	defer m.providers.writeMu.Unlock()
	v := m.readVault()
	if m.seedProvidersFromHost(&v) {
		_ = m.commitProviders(v, false)
	}
}

func findProviderIdx(providers []APIProvider, id string) int {
	for i := range providers {
		if providers[i].ID == id {
			return i
		}
	}
	return -1
}

func findProviderKeyIdx(keys []APIProviderKey, keyID string) int {
	for i := range keys {
		if keys[i].ID == keyID {
			return i
		}
	}
	return -1
}

func (m *Manager) CreateProvider(ctx context.Context, req CreateAPIProviderRequest) (APIProviderView, error) {
	apiKey, err := validateAPIKey(req.APIKey, 6)
	if err != nil {
		return APIProviderView{}, err
	}
	presetID := strings.ToLower(strings.TrimSpace(req.Preset))
	if presetID == "" {
		presetID = "custom"
	}
	preset, hasPreset := findProviderPreset(presetID)
	name, err := validateSingleLineText(req.Name, "服务商名称")
	if err != nil {
		return APIProviderView{}, err
	}
	if name == "" {
		if hasPreset && presetID != "custom" {
			name = preset.Name
		} else {
			return APIProviderView{}, errors.New("请填写服务商名称")
		}
	}
	baseURL, err := validateProviderBaseURL(req.BaseURL)
	if err != nil {
		return APIProviderView{}, err
	}
	if baseURL == "" && hasPreset {
		baseURL = preset.DefaultBaseURL
	}
	if presetID == "custom" && baseURL == "" {
		return APIProviderView{}, errors.New("自定义端点需要填写 Base URL")
	}
	proto := normalizeProtocol(req.Protocol)
	if strings.TrimSpace(req.Protocol) == "" && hasPreset && preset.Protocol != "" {
		proto = preset.Protocol
	}
	models, err := validateProviderModels(req.Models)
	if err != nil {
		return APIProviderView{}, err
	}
	if len(models) == 0 && hasPreset && len(preset.DefaultModels) > 0 {
		models = append([]string{}, preset.DefaultModels...)
	}
	targets := m.providerTargets(req.Targets)
	keyAlias, err := validateSingleLineText(req.KeyAlias, "Key 备注")
	if err != nil {
		return APIProviderView{}, err
	}
	if keyAlias == "" {
		keyAlias = "默认 Key"
	}

	m.providers.writeMu.Lock()
	v := m.readProviders()

	baseSlug := sanitizeProviderSlug(presetID)
	if presetID == "custom" {
		baseSlug = sanitizeProviderSlug(name)
	}
	id := baseSlug
	if findProviderIdx(v.Providers, id) >= 0 {
		id = baseSlug + "-" + shortHash([]byte(name + "|" + baseURL + "|" + time.Now().String()))[:4]
	}

	now := time.Now().UTC()
	prov := APIProvider{
		ID:       id,
		Preset:   presetID,
		Name:     name,
		Protocol: proto,
		BaseURL:  baseURL,
		Models:   models,
		Targets:  targets,
		Keys: []APIProviderKey{{
			ID:        randomShortID("key"),
			Alias:     keyAlias,
			APIKey:    apiKey,
			Active:    true,
			CreatedAt: now,
			UpdatedAt: now,
		}},
		CreatedAt: now,
		UpdatedAt: now,
	}
	v.Providers = append(v.Providers, prov)
	err = m.commitProviders(v, true)
	m.providers.writeMu.Unlock()
	if err != nil {
		return APIProviderView{}, err
	}
	probes := m.providers.snapshot()
	m.notifyProviderChange(prov.Preset, targets)
	return m.toProviderView(prov, probes), nil
}

func (m *Manager) UpdateProvider(ctx context.Context, id string, req UpdateAPIProviderRequest) (APIProviderView, error) {
	id = strings.TrimSpace(id)
	if id == "" {
		return APIProviderView{}, errors.New("provider id is required")
	}

	m.providers.writeMu.Lock()
	v := m.readProviders()
	idx := findProviderIdx(v.Providers, id)
	if idx < 0 {
		m.providers.writeMu.Unlock()
		return APIProviderView{}, fmt.Errorf("未找到 API 服务商 %q", id)
	}

	p := v.Providers[idx]
	affected := map[string]bool{}
	for t, on := range p.Targets {
		if on {
			affected[t] = true
		}
	}

	if req.Name != nil {
		n, err := validateSingleLineText(*req.Name, "服务商名称")
		if err != nil {
			m.providers.writeMu.Unlock()
			return APIProviderView{}, err
		}
		if n == "" {
			m.providers.writeMu.Unlock()
			return APIProviderView{}, errors.New("服务商名称不能为空")
		}
		p.Name = n
	}
	if req.Protocol != nil {
		p.Protocol = normalizeProtocol(*req.Protocol)
	}
	if req.BaseURL != nil {
		baseURL, err := validateProviderBaseURL(*req.BaseURL)
		if err != nil {
			m.providers.writeMu.Unlock()
			return APIProviderView{}, err
		}
		if p.Preset == "custom" && baseURL == "" {
			m.providers.writeMu.Unlock()
			return APIProviderView{}, errors.New("自定义端点需要填写 Base URL")
		}
		p.BaseURL = baseURL
	}
	if req.Models != nil {
		models, err := validateProviderModels(*req.Models)
		if err != nil {
			m.providers.writeMu.Unlock()
			return APIProviderView{}, err
		}
		p.Models = models
	}
	if req.Targets != nil {
		p.Targets = m.providerTargets(req.Targets)
		for t, on := range p.Targets {
			if on {
				affected[t] = true
			}
		}
	}
	p.UpdatedAt = time.Now().UTC()
	v.Providers[idx] = p
	err := m.commitProviders(v, true)
	m.providers.writeMu.Unlock()
	if err != nil {
		return APIProviderView{}, err
	}
	probes := m.providers.snapshot()
	m.notifyProviderChange(p.Preset, affected)
	return m.toProviderView(p, probes), nil
}

func (m *Manager) DeleteProvider(ctx context.Context, id string) ([]string, error) {
	id = strings.TrimSpace(id)
	if id == "" {
		return nil, errors.New("provider id is required")
	}

	m.providers.writeMu.Lock()
	v := m.readProviders()
	idx := findProviderIdx(v.Providers, id)
	if idx < 0 {
		m.providers.writeMu.Unlock()
		return nil, fmt.Errorf("未找到 API 服务商 %q", id)
	}
	removed := v.Providers[idx]
	v.Providers = append(v.Providers[:idx], v.Providers[idx+1:]...)
	err := m.commitProviders(v, true)
	m.providers.writeMu.Unlock()
	if err != nil {
		return nil, err
	}
	removedBindings := make([]string, 0, len(removed.Keys))
	for _, k := range removed.Keys {
		m.removeProviderKeyProfileDirs(removed.ID, k.ID)
		removedBindings = append(removedBindings, providerBindingID(removed.ID, k.ID))
	}
	m.notifyProviderChange(removed.Preset, removed.Targets)
	return removedBindings, nil
}

// editKey resolves a provider and optional existing key exactly once. Host
// sync and switch notifications are separate: even an inactive key can
// require a native config rewrite without changing the active account.
func (pm *providerManager) editKey(host *Manager, id string, keyID *string, edit func(*APIProvider, int) (syncHost, switched bool, err error)) (APIProvider, bool, error) {
	pm.writeMu.Lock()
	defer pm.writeMu.Unlock()
	v := host.readProviders()
	idx := findProviderIdx(v.Providers, id)
	if idx < 0 {
		return APIProvider{}, false, fmt.Errorf("未找到 API 服务商 %q", id)
	}
	p := &v.Providers[idx]
	k := -1
	if keyID != nil {
		k = findProviderKeyIdx(p.Keys, *keyID)
		if k < 0 {
			return APIProvider{}, false, fmt.Errorf("未找到 Key %q", *keyID)
		}
	}
	p.UpdatedAt = time.Now().UTC()
	syncHost, switched, err := edit(p, k)
	if err != nil {
		return APIProvider{}, false, err
	}
	return *p, switched, host.commitProviders(v, syncHost)
}

func (m *Manager) changedProviderView(p APIProvider, switched bool) APIProviderView {
	probes := m.providers.snapshot()
	var targets map[string]bool
	if switched {
		targets = p.Targets
	}
	m.notifyProviderChange(p.Preset, targets)
	return m.toProviderView(p, probes)
}

func (m *Manager) AddProviderKey(ctx context.Context, providerID string, req AddAPIProviderKeyRequest) (APIProviderView, error) {
	apiKey, err := validateAPIKey(req.APIKey, 6)
	if err != nil {
		return APIProviderView{}, err
	}
	alias, err := validateSingleLineText(req.Alias, "Key 备注")
	if err != nil {
		return APIProviderView{}, err
	}

	p, switched, err := m.providers.editKey(m, providerID, nil, func(p *APIProvider, _ int) (bool, bool, error) {
		now := p.UpdatedAt
		if alias == "" {
			alias = fmt.Sprintf("备用 Key %d", len(p.Keys)+1)
		}
		makeActive := req.Active || len(p.Keys) == 0
		if makeActive {
			for i := range p.Keys {
				p.Keys[i].Active = false
			}
		}
		p.Keys = append(p.Keys, APIProviderKey{
			ID: randomShortID("key"), Alias: alias, APIKey: apiKey,
			Active: makeActive, CreatedAt: now, UpdatedAt: now,
		})
		return true, makeActive, nil
	})
	if err != nil {
		return APIProviderView{}, err
	}
	return m.changedProviderView(p, switched), nil
}

func (m *Manager) UpdateProviderKey(ctx context.Context, providerID, keyID string, req UpdateAPIProviderKeyRequest) (APIProviderView, error) {
	p, switched, err := m.providers.editKey(m, providerID, &keyID, func(p *APIProvider, k int) (bool, bool, error) {
		key := &p.Keys[k]
		if req.Alias != nil {
			alias, err := validateSingleLineText(*req.Alias, "Key 备注")
			if err != nil {
				return false, false, err
			}
			key.Alias = alias
		}
		if req.APIKey != nil {
			nk, err := validateAPIKey(*req.APIKey, 6)
			if err != nil {
				return false, false, err
			}
			key.APIKey = nk
		}
		activate := req.Active != nil && *req.Active
		if activate {
			for i := range p.Keys {
				p.Keys[i].Active = i == k
			}
		}
		key.UpdatedAt = p.UpdatedAt
		syncHost := activate || req.APIKey != nil && key.Active
		return syncHost, syncHost, nil
	})
	if err != nil {
		return APIProviderView{}, err
	}
	if req.APIKey != nil {
		m.providers.forget(providerID, keyID)
	}
	return m.changedProviderView(p, switched), nil
}

func (m *Manager) DeleteProviderKey(ctx context.Context, providerID, keyID string) (APIProviderView, string, error) {
	p, switched, err := m.providers.editKey(m, providerID, &keyID, func(p *APIProvider, k int) (bool, bool, error) {
		wasActive := p.Keys[k].Active
		p.Keys = append(p.Keys[:k], p.Keys[k+1:]...)
		if wasActive && len(p.Keys) > 0 {
			p.Keys[0].Active = true
		}
		return true, wasActive, nil
	})
	if err != nil {
		return APIProviderView{}, "", err
	}
	m.removeProviderKeyProfileDirs(providerID, keyID)
	return m.changedProviderView(p, switched), providerBindingID(providerID, keyID), nil
}

// ReorderProviderKeys updates the persisted manual order for one provider's keys.
// If no key is explicitly marked Active, the current effective key from activeKey()
// is pinned Active first so reordering cannot silently change the synced credential.
func (m *Manager) ReorderProviderKeys(_ context.Context, providerID string, orderedIDs []string) (APIProviderView, error) {
	id := strings.TrimSpace(providerID)
	if id == "" {
		return APIProviderView{}, errors.New("provider id is required")
	}
	m.providers.writeMu.Lock()
	v := m.readProviders()
	pIdx := findProviderIdx(v.Providers, id)
	if pIdx < 0 {
		m.providers.writeMu.Unlock()
		return APIProviderView{}, fmt.Errorf("%w: %q", ErrProviderNotFound, id)
	}
	p := v.Providers[pIdx]
	normalizedActive := false
	hasActive := false
	for _, k := range p.Keys {
		if k.Active {
			hasActive = true
			break
		}
	}
	if !hasActive {
		if eff, ok := p.activeKey(); ok {
			if kIdx := findProviderKeyIdx(p.Keys, eff.ID); kIdx >= 0 {
				p.Keys[kIdx].Active = true
				normalizedActive = true
			}
		}
	}
	reordered, orderChanged := reorderByIDs(p.Keys, func(k APIProviderKey) string { return k.ID }, orderedIDs)
	var err error
	if orderChanged || normalizedActive {
		p.Keys = reordered
		p.UpdatedAt = time.Now().UTC()
		v.Providers[pIdx] = p
		err = m.commitProviders(v, false)
	}
	m.providers.writeMu.Unlock()
	if err != nil {
		return APIProviderView{}, err
	}
	probes := m.providers.snapshot()
	return m.toProviderView(p, probes), nil
}
