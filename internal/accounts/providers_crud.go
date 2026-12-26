package accounts

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"time"
)

// ErrProviderNotFound is returned when an API provider ID does not exist in the vault.
var ErrProviderNotFound = errors.New("API provider not found")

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

	m.mu.Lock()
	v := m.readVaultLocked()
	m.seedProvidersFromHostLocked(&v)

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

	if err := m.syncAPIProvidersLocked(&v); err != nil {
		m.mu.Unlock()
		return APIProviderView{}, err
	}
	if err := m.writeVaultLocked(v); err != nil {
		m.mu.Unlock()
		return APIProviderView{}, err
	}
	probes := m.copyProviderProbesLocked()
	m.mu.Unlock()
	m.notifyProviderChange(prov.Preset)

	for targetID, on := range targets {
		if on {
			m.notifySwitch(targetID, SwitchReasonProviderChange)
		}
	}
	return m.toProviderView(prov, probes), nil
}

func (m *Manager) UpdateProvider(ctx context.Context, id string, req UpdateAPIProviderRequest) (APIProviderView, error) {
	id = strings.TrimSpace(id)
	if id == "" {
		return APIProviderView{}, errors.New("provider id is required")
	}

	m.mu.Lock()
	v := m.readVaultLocked()
	m.seedProvidersFromHostLocked(&v)
	idx := findProviderIdx(v.Providers, id)
	if idx < 0 {
		m.mu.Unlock()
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
			m.mu.Unlock()
			return APIProviderView{}, err
		}
		if n == "" {
			m.mu.Unlock()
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
			m.mu.Unlock()
			return APIProviderView{}, err
		}
		if p.Preset == "custom" && baseURL == "" {
			m.mu.Unlock()
			return APIProviderView{}, errors.New("自定义端点需要填写 Base URL")
		}
		p.BaseURL = baseURL
	}
	if req.Models != nil {
		models, err := validateProviderModels(*req.Models)
		if err != nil {
			m.mu.Unlock()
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

	if err := m.syncAPIProvidersLocked(&v); err != nil {
		m.mu.Unlock()
		return APIProviderView{}, err
	}
	if err := m.writeVaultLocked(v); err != nil {
		m.mu.Unlock()
		return APIProviderView{}, err
	}
	probes := m.copyProviderProbesLocked()
	m.mu.Unlock()
	m.notifyProviderChange(p.Preset)

	for t := range affected {
		m.notifySwitch(t, SwitchReasonProviderChange)
	}
	return m.toProviderView(p, probes), nil
}

func (m *Manager) DeleteProvider(ctx context.Context, id string) ([]string, error) {
	id = strings.TrimSpace(id)
	if id == "" {
		return nil, errors.New("provider id is required")
	}

	m.mu.Lock()
	v := m.readVaultLocked()
	m.seedProvidersFromHostLocked(&v)
	idx := findProviderIdx(v.Providers, id)
	if idx < 0 {
		m.mu.Unlock()
		return nil, fmt.Errorf("未找到 API 服务商 %q", id)
	}
	removed := v.Providers[idx]
	v.Providers = append(v.Providers[:idx], v.Providers[idx+1:]...)

	removedBindings := make([]string, 0, len(removed.Keys))
	for _, k := range removed.Keys {
		delete(m.providerProbes, providerKeyProbeCacheKey(removed.ID, k.ID))
		m.removeProviderKeyProfileDirs(removed.ID, k.ID)
		removedBindings = append(removedBindings, providerBindingID(removed.ID, k.ID))
	}

	if err := m.syncAPIProvidersLocked(&v); err != nil {
		m.mu.Unlock()
		return nil, err
	}
	if err := m.writeVaultLocked(v); err != nil {
		m.mu.Unlock()
		return nil, err
	}
	m.mu.Unlock()
	m.notifyProviderChange(removed.Preset)

	for t, on := range removed.Targets {
		if on {
			m.notifySwitch(t, SwitchReasonProviderChange)
		}
	}
	return removedBindings, nil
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

	m.mu.Lock()
	v := m.readVaultLocked()
	m.seedProvidersFromHostLocked(&v)
	idx := findProviderIdx(v.Providers, providerID)
	if idx < 0 {
		m.mu.Unlock()
		return APIProviderView{}, fmt.Errorf("未找到 API 服务商 %q", providerID)
	}

	p := v.Providers[idx]
	now := time.Now().UTC()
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
		ID:        randomShortID("key"),
		Alias:     alias,
		APIKey:    apiKey,
		Active:    makeActive,
		CreatedAt: now,
		UpdatedAt: now,
	})
	p.UpdatedAt = now
	v.Providers[idx] = p

	if err := m.syncAPIProvidersLocked(&v); err != nil {
		m.mu.Unlock()
		return APIProviderView{}, err
	}
	if err := m.writeVaultLocked(v); err != nil {
		m.mu.Unlock()
		return APIProviderView{}, err
	}
	probes := m.copyProviderProbesLocked()
	m.mu.Unlock()
	m.notifyProviderChange(p.Preset)

	if makeActive {
		for t, on := range p.Targets {
			if on {
				m.notifySwitch(t, SwitchReasonProviderChange)
			}
		}
	}
	return m.toProviderView(p, probes), nil
}

func (m *Manager) UpdateProviderKey(ctx context.Context, providerID, keyID string, req UpdateAPIProviderKeyRequest) (APIProviderView, error) {
	m.mu.Lock()
	v := m.readVaultLocked()
	m.seedProvidersFromHostLocked(&v)
	pIdx := findProviderIdx(v.Providers, providerID)
	if pIdx < 0 {
		m.mu.Unlock()
		return APIProviderView{}, fmt.Errorf("未找到 API 服务商 %q", providerID)
	}
	p := v.Providers[pIdx]
	kIdx := findProviderKeyIdx(p.Keys, keyID)
	if kIdx < 0 {
		m.mu.Unlock()
		return APIProviderView{}, fmt.Errorf("未找到 Key %q", keyID)
	}

	now := time.Now().UTC()
	needSync := false
	if req.Alias != nil {
		alias, err := validateSingleLineText(*req.Alias, "Key 备注")
		if err != nil {
			m.mu.Unlock()
			return APIProviderView{}, err
		}
		p.Keys[kIdx].Alias = alias
	}
	if req.APIKey != nil {
		nk, err := validateAPIKey(*req.APIKey, 6)
		if err != nil {
			m.mu.Unlock()
			return APIProviderView{}, err
		}
		p.Keys[kIdx].APIKey = nk
		delete(m.providerProbes, providerKeyProbeCacheKey(providerID, keyID))
		if p.Keys[kIdx].Active {
			needSync = true
		}
	}
	if req.Active != nil && *req.Active {
		for i := range p.Keys {
			p.Keys[i].Active = i == kIdx
		}
		needSync = true
	}
	p.Keys[kIdx].UpdatedAt = now
	p.UpdatedAt = now
	v.Providers[pIdx] = p

	if needSync {
		if err := m.syncAPIProvidersLocked(&v); err != nil {
			m.mu.Unlock()
			return APIProviderView{}, err
		}
	}
	if err := m.writeVaultLocked(v); err != nil {
		m.mu.Unlock()
		return APIProviderView{}, err
	}
	probes := m.copyProviderProbesLocked()
	m.mu.Unlock()
	m.notifyProviderChange(p.Preset)

	if needSync {
		for t, on := range p.Targets {
			if on {
				m.notifySwitch(t, SwitchReasonProviderChange)
			}
		}
	}
	return m.toProviderView(p, probes), nil
}

func (m *Manager) DeleteProviderKey(ctx context.Context, providerID, keyID string) (APIProviderView, string, error) {
	m.mu.Lock()
	v := m.readVaultLocked()
	m.seedProvidersFromHostLocked(&v)
	pIdx := findProviderIdx(v.Providers, providerID)
	if pIdx < 0 {
		m.mu.Unlock()
		return APIProviderView{}, "", fmt.Errorf("未找到 API 服务商 %q", providerID)
	}
	p := v.Providers[pIdx]
	kIdx := findProviderKeyIdx(p.Keys, keyID)
	if kIdx < 0 {
		m.mu.Unlock()
		return APIProviderView{}, "", fmt.Errorf("未找到 Key %q", keyID)
	}

	wasActive := p.Keys[kIdx].Active
	p.Keys = append(p.Keys[:kIdx], p.Keys[kIdx+1:]...)
	delete(m.providerProbes, providerKeyProbeCacheKey(providerID, keyID))
	m.removeProviderKeyProfileDirs(providerID, keyID)
	if wasActive && len(p.Keys) > 0 {
		p.Keys[0].Active = true
	}
	p.UpdatedAt = time.Now().UTC()
	v.Providers[pIdx] = p

	if err := m.syncAPIProvidersLocked(&v); err != nil {
		m.mu.Unlock()
		return APIProviderView{}, "", err
	}
	if err := m.writeVaultLocked(v); err != nil {
		m.mu.Unlock()
		return APIProviderView{}, "", err
	}
	probes := m.copyProviderProbesLocked()
	m.mu.Unlock()
	m.notifyProviderChange(p.Preset)

	if wasActive {
		for t, on := range p.Targets {
			if on {
				m.notifySwitch(t, SwitchReasonProviderChange)
			}
		}
	}
	return m.toProviderView(p, probes), providerBindingID(providerID, keyID), nil
}

// ReorderProviderKeys updates the persisted manual order for one provider's keys.
// If no key is explicitly marked Active, the current effective key from activeKey()
// is pinned Active first so reordering cannot silently change the synced credential.
func (m *Manager) ReorderProviderKeys(_ context.Context, providerID string, orderedIDs []string) (APIProviderView, error) {
	id := strings.TrimSpace(providerID)
	if id == "" {
		return APIProviderView{}, errors.New("provider id is required")
	}
	m.mu.Lock()
	v := m.readVaultLocked()
	m.seedProvidersFromHostLocked(&v)
	pIdx := findProviderIdx(v.Providers, id)
	if pIdx < 0 {
		m.mu.Unlock()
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
	if orderChanged || normalizedActive {
		p.Keys = reordered
		p.UpdatedAt = time.Now().UTC()
		v.Providers[pIdx] = p
		if err := m.writeVaultLocked(v); err != nil {
			m.mu.Unlock()
			return APIProviderView{}, err
		}
	}
	probes := m.copyProviderProbesLocked()
	m.mu.Unlock()
	return m.toProviderView(p, probes), nil
}
