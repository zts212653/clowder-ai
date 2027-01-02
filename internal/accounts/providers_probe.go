package accounts

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"maps"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/usage"
)

type goKeyFlight struct {
	done  chan struct{}
	probe APIProviderKeyProbe
}

// ProbeProviderKey tests connectivity and fetches real-time balance (when supported, e.g. DeepSeek / OpenRouter).
func (m *Manager) ProbeProviderKey(ctx context.Context, providerID, keyID string) (APIProviderView, error) {
	return m.probeProviderKey(ctx, providerID, keyID, false)
}

func (m *Manager) probeProviderKey(ctx context.Context, providerID, keyID string, reuse bool) (APIProviderView, error) {
	v, prov, key, found := m.lookupProviderKey(providerID, keyID)
	if !found {
		return APIProviderView{}, fmt.Errorf("未找到服务商或 Key (%s/%s)", providerID, keyID)
	}

	var probe APIProviderKeyProbe
	var matched Account
	if prov.Preset == "deepseek" && isOfficialDeepSeekURL(prov.BaseURL) {
		for _, a := range v.Accounts {
			var auth dshStoredAuth
			if a.Adapter == AdapterDeepSeek && json.Unmarshal(a.Auth, &auth) == nil && auth.APIKey == key.APIKey && auth.APIKey != "" {
				matched = a
				break
			}
		}
	}
	boundGo := prov.Preset == "opencode-go" && usage.IsOpenCodeGoURL(prov.BaseURL)
	if matched.ID != "" {
		start := time.Now()
		var view AccountView
		if reuse {
			// ProbeAll already completed the account batch. Reuse even a failed
			// result with an old ReadAt instead of probing the same key twice.
			view = toAccountView(matched, false, m.quotaFor(matched.ID))
		} else {
			var err error
			view, err = m.ProbeQuota(ctx, matched.ID)
			if err != nil {
				return APIProviderView{}, err
			}
		}
		if q := view.Quota; q != nil {
			probe = APIProviderKeyProbe{ReadAt: q.ReadAt, Balance: q.Balance, Error: q.Error, Invalid: view.Lapsed != "", LatencyMs: time.Since(start).Milliseconds()}
			if q.Error == "" {
				probe.Status = fmt.Sprintf("连通 · %dms", probe.LatencyMs)
			}
		}
	} else if boundGo {
		var err error
		probe, err = m.probeGoKey(ctx, prov, key, true)
		if err != nil {
			return APIProviderView{}, err
		}
	} else {
		probe = m.probeProviderKeyHTTP(ctx, prov, key.APIKey)
	}

	v = m.readVault()
	var probes map[string]APIProviderKeyProbe
	var latest APIProvider
	m.withStateLock(func() {
		if !boundGo {
			m.providerProbes[providerKeyProbeCacheKey(providerID, keyID)] = probe
		}
		probes = maps.Clone(m.providerProbes)
		for _, p := range v.Providers {
			if p.ID == providerID {
				latest = p
				break
			}
		}
	})

	return m.toProviderView(latest, probes), nil
}

func (m *Manager) probeGoKey(ctx context.Context, p APIProvider, k APIProviderKey, fromSettings bool) (APIProviderKeyProbe, error) {
	if err := ctx.Err(); err != nil {
		return APIProviderKeyProbe{}, err
	}
	cacheKey := providerKeyProbeCacheKey(p.ID, k.ID)
	var f *goKeyFlight
	var closed bool
	m.withStateLock(func() {
		if m.isClosedLocked() {
			closed = true
			return
		}
		f = m.goKeyFlights[cacheKey]
		if f == nil {
			if m.goKeyFlights == nil {
				m.goKeyFlights = make(map[string]*goKeyFlight)
			}
			f = &goKeyFlight{done: make(chan struct{})}
			m.goKeyFlights[cacheKey] = f
			m.bgWG.Add(1)
			go func() {
				defer m.bgWG.Done()
				probe := m.probeProviderKeyHTTP(m.backgroundCtx(), p, k.APIKey)
				var notify func(usage.QuotaCard)
				var isClose bool
				m.withStateLock(func() {
					// Both entry points publish this same result. A failed attempt has no new reading.
					if prev := m.providerProbes[cacheKey]; probe.Error != "" && len(prev.Windows) > 0 {
						probe.Windows = prev.Windows
						probe.ReadAt = prev.ReadAt
					}
					f.probe = probe
					isClose = m.isClosedLocked()
					if !isClose {
						m.providerProbes[cacheKey] = probe
					}
					notify = m.directQuotaObserver
					delete(m.goKeyFlights, cacheKey)
				})
				if fromSettings && notify != nil && !isClose && m.backgroundCtx().Err() == nil {
					if active, base := m.ActiveAPIProviderKey(p.Preset); active == k.APIKey && usage.IsOpenCodeGoURL(base) {
						notify(goKeyCard(probe))
					}
				}
				close(f.done)
			}()
		}
	})
	if closed {
		return APIProviderKeyProbe{}, context.Canceled
	}
	select {
	case <-ctx.Done():
		return APIProviderKeyProbe{}, ctx.Err()
	case <-f.done:
		return f.probe, nil
	}
}

func goKeyCard(probe APIProviderKeyProbe) usage.QuotaCard {
	card := usage.QuotaCard{Provider: "opencode-go", Name: "OpenCode Go", ReadAt: probe.ReadAt, Error: probe.Error}
	for _, w := range probe.Windows {
		card.Windows = append(card.Windows, usage.QuotaWindow{Name: w.Name, UsedPercent: w.UsedPercent, SpanSeconds: w.SpanSeconds, ResetsAt: w.ResetsAt})
	}
	return card
}

// ProbeBoundOpenCodeGo leaves host-only credentials to the usage service.
func (m *Manager) ProbeBoundOpenCodeGo(ctx context.Context) (usage.QuotaCard, bool) {
	providers := m.readVault().Providers
	for _, p := range providers {
		if p.Preset != "opencode-go" {
			continue
		}
		k, ok := p.activeKey()
		if !ok {
			continue
		}
		if !usage.IsOpenCodeGoURL(p.BaseURL) {
			return usage.QuotaCard{}, true
		}
		probe, err := m.probeGoKey(ctx, p, k, false)
		if err != nil {
			return usage.QuotaCard{}, true
		}
		return goKeyCard(probe), true
	}
	return usage.QuotaCard{}, false
}

func isOfficialDeepSeekURL(baseURL string) bool {
	u := strings.ToLower(strings.TrimRight(strings.TrimSpace(baseURL), "/"))
	return u == "" || u == "https://api.deepseek.com" || u == "https://api.deepseek.com/v1"
}

func (m *Manager) probeProviderKeyHTTP(ctx context.Context, prov APIProvider, apiKey string) APIProviderKeyProbe {
	now := time.Now().UTC()
	start := time.Now()
	reqCtx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()

	base := strings.TrimRight(strings.TrimSpace(prov.BaseURL), "/")

	if prov.Preset == "opencode-go" && usage.IsOpenCodeGoURL(base) {
		return m.probeOpenCodeGoKeyHTTP(reqCtx, base, apiKey, start, now)
	}
	if prov.Preset == "deepseek" && isOfficialDeepSeekURL(base) {
		return m.probeDeepSeekBalanceHTTP(reqCtx, apiKey, start, now)
	}
	if prov.Preset == "openrouter" && (base == "" || strings.Contains(strings.ToLower(base), "openrouter.ai")) {
		if res, handled := m.probeOpenRouterCreditsHTTP(reqCtx, base, apiKey, start, now); handled {
			return res
		}
	}
	return m.probeGenericModelsHTTP(reqCtx, prov, base, apiKey, start, now)
}

func (m *Manager) probeOpenCodeGoKeyHTTP(reqCtx context.Context, base, apiKey string, start, now time.Time) APIProviderKeyProbe {
	card, err := usage.ProbeOpenCodeGoUsage(reqCtx, m.getHTTPClient(), base, apiKey, now)
	result := APIProviderKeyProbe{ReadAt: &now, LatencyMs: time.Since(start).Milliseconds()}
	if err != nil {
		result.Invalid = errors.Is(err, usage.ErrGoInvalidKey)
		result.Error = usage.OpenCodeGoErrorMessage(err)
		return result
	}
	result.Status = fmt.Sprintf("连通 · %dms", result.LatencyMs)
	for _, w := range card.Windows {
		result.Windows = append(result.Windows, QuotaWindow{Name: w.Name, UsedPercent: w.UsedPercent, SpanSeconds: w.SpanSeconds, ResetsAt: w.ResetsAt})
	}
	return result
}

func (m *Manager) probeDeepSeekBalanceHTTP(reqCtx context.Context, apiKey string, start, now time.Time) APIProviderKeyProbe {
	dsBase := strings.TrimRight(m.deepseekBaseURL, "/")
	if dsBase == "" {
		dsBase = "https://api.deepseek.com"
	}
	req, err := http.NewRequestWithContext(reqCtx, http.MethodGet, dsBase+"/user/balance", nil)
	if err != nil {
		return APIProviderKeyProbe{Error: err.Error(), ReadAt: &now}
	}
	req.Header.Set("Authorization", "Bearer "+apiKey)
	req.Header.Set("Accept", "application/json")
	resp, err := m.getHTTPClient().Do(req)
	lat := time.Since(start).Milliseconds()
	if err != nil {
		return APIProviderKeyProbe{Error: fmt.Sprintf("连接失败: %v", err), LatencyMs: lat, ReadAt: &now}
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(io.LimitReader(resp.Body, 128<<10))
	if resp.StatusCode == http.StatusUnauthorized || resp.StatusCode == http.StatusForbidden {
		return APIProviderKeyProbe{Error: "API Key 无效或已失效", Invalid: true, LatencyMs: lat, ReadAt: &now}
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return APIProviderKeyProbe{Error: fmt.Sprintf("上游返回 HTTP %d", resp.StatusCode), LatencyMs: lat, ReadAt: &now}
	}
	var r struct {
		BalanceInfos []struct {
			Currency     string `json:"currency"`
			TotalBalance string `json:"total_balance"`
		} `json:"balance_infos"`
	}
	if json.Unmarshal(body, &r) == nil && len(r.BalanceInfos) > 0 {
		for _, info := range r.BalanceInfos {
			if tot, err := strconv.ParseFloat(strings.TrimSpace(info.TotalBalance), 64); err == nil {
				sym := "¥"
				if strings.EqualFold(info.Currency, "USD") {
					sym = "$"
				}
				disp := fmt.Sprintf("%s%.2f", sym, tot)
				return APIProviderKeyProbe{Balance: disp, Status: fmt.Sprintf("连通 · %dms", lat), LatencyMs: lat, ReadAt: &now}
			}
		}
	}
	return APIProviderKeyProbe{Status: fmt.Sprintf("连通 · %dms", lat), LatencyMs: lat, ReadAt: &now}
}

func (m *Manager) probeOpenRouterCreditsHTTP(reqCtx context.Context, base, apiKey string, start, now time.Time) (APIProviderKeyProbe, bool) {
	orBase := base
	if orBase == "" {
		orBase = "https://openrouter.ai/api/v1"
	}
	req, err := http.NewRequestWithContext(reqCtx, http.MethodGet, orBase+"/credits", nil)
	if err != nil {
		return APIProviderKeyProbe{Error: err.Error(), ReadAt: &now}, true
	}
	req.Header.Set("Authorization", "Bearer "+apiKey)
	req.Header.Set("Accept", "application/json")
	resp, err := m.getHTTPClient().Do(req)
	lat := time.Since(start).Milliseconds()
	if err != nil {
		return APIProviderKeyProbe{Error: fmt.Sprintf("连接失败: %v", err), LatencyMs: lat, ReadAt: &now}, true
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(io.LimitReader(resp.Body, 128<<10))
	if resp.StatusCode == http.StatusUnauthorized || resp.StatusCode == http.StatusForbidden {
		return APIProviderKeyProbe{Error: "OpenRouter Key 无效", Invalid: true, LatencyMs: lat, ReadAt: &now}, true
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return APIProviderKeyProbe{}, false
	}
	var r struct {
		Data struct {
			TotalCredits float64 `json:"total_credits"`
			TotalUsage   float64 `json:"total_usage"`
		} `json:"data"`
	}
	if json.Unmarshal(body, &r) == nil {
		rem := r.Data.TotalCredits - r.Data.TotalUsage
		if rem < 0 {
			rem = 0
		}
		return APIProviderKeyProbe{
			Balance:   fmt.Sprintf("$%.2f", rem),
			Status:    fmt.Sprintf("连通 · %dms", lat),
			LatencyMs: lat,
			ReadAt:    &now,
		}, true
	}
	return APIProviderKeyProbe{Status: fmt.Sprintf("连通 · %dms", lat), LatencyMs: lat, ReadAt: &now}, true
}

func (m *Manager) probeGenericModelsHTTP(reqCtx context.Context, prov APIProvider, base, apiKey string, start, now time.Time) APIProviderKeyProbe {
	if base == "" {
		return APIProviderKeyProbe{Status: "已保存（未配置 Base URL）", ReadAt: &now}
	}
	endpoint := base + "/models"
	if prov.Protocol == ProviderProtocolAnthropic && !strings.HasSuffix(base, "/v1") {
		endpoint = base + "/v1/models"
	}
	req, err := http.NewRequestWithContext(reqCtx, http.MethodGet, endpoint, nil)
	if err != nil {
		return APIProviderKeyProbe{Error: err.Error(), ReadAt: &now}
	}
	if prov.Protocol == ProviderProtocolAnthropic {
		req.Header.Set("x-api-key", apiKey)
		req.Header.Set("anthropic-version", "2023-06-01")
	} else {
		req.Header.Set("Authorization", "Bearer "+apiKey)
	}
	req.Header.Set("Accept", "application/json")
	resp, err := m.getHTTPClient().Do(req)
	lat := time.Since(start).Milliseconds()
	if err != nil {
		return APIProviderKeyProbe{Error: fmt.Sprintf("连接失败: %v", err), LatencyMs: lat, ReadAt: &now}
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(io.LimitReader(resp.Body, 256<<10))
	if resp.StatusCode == http.StatusUnauthorized || resp.StatusCode == http.StatusForbidden {
		return APIProviderKeyProbe{Error: "API Key 无效或无权限", Invalid: true, LatencyMs: lat, ReadAt: &now}
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return APIProviderKeyProbe{Error: fmt.Sprintf("探测返回 HTTP %d", resp.StatusCode), LatencyMs: lat, ReadAt: &now}
	}
	var modelsResp struct {
		Data []any `json:"data"`
	}
	if json.Unmarshal(body, &modelsResp) == nil && len(modelsResp.Data) > 0 {
		return APIProviderKeyProbe{
			Status:    fmt.Sprintf("连通 · %dms · %d 个模型", lat, len(modelsResp.Data)),
			LatencyMs: lat,
			ReadAt:    &now,
		}
	}
	return APIProviderKeyProbe{Status: fmt.Sprintf("连通 · %dms", lat), LatencyMs: lat, ReadAt: &now}
}

func (m *Manager) forgetProviderProbe(providerID, keyID string) {
	m.withStateLock(func() { delete(m.providerProbes, providerKeyProbeCacheKey(providerID, keyID)) })
}

func (m *Manager) cloneProviderProbesLocked() map[string]APIProviderKeyProbe {
	return maps.Clone(m.providerProbes)
}

func (m *Manager) providerProbesSnapshot() map[string]APIProviderKeyProbe {
	var out map[string]APIProviderKeyProbe
	m.withStateLock(func() { out = m.cloneProviderProbesLocked() })
	return out
}
