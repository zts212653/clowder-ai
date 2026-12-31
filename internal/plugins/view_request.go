package plugins

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"time"
)

const (
	viewRequestAction = "view_request"
	// MaxViewRequestBytes bounds one request body sent by a plugin page.
	MaxViewRequestBytes   = 64 << 10
	maxViewResponseBytes  = 1 << 20
	maxViewRequestTimeout = 60 * time.Second
	maxViewRequests       = 4
)

// ErrViewRequestBusy means the plugin already has maxViewRequests hooks running for its page.
var ErrViewRequestBusy = errors.New("插件正在处理其他请求，请稍后再试")

func viewRequestTimeout(spec *HookSpec) time.Duration {
	if spec.TimeoutSeconds <= 0 {
		return defaultHookTimeout
	}
	return min(time.Duration(spec.TimeoutSeconds)*time.Second, maxViewRequestTimeout)
}

// ViewRequest runs a plugin's own hook for its sandboxed page. Pages render third-party text,
// so they only supply payload.data. The action is fixed and must be declared in the manifest.
func (m *Manager) ViewRequest(ctx context.Context, id string, data json.RawMessage) (json.RawMessage, error) {
	lp, err := m.lookupHealthyPlugin(id)
	if err != nil {
		return nil, err
	}
	if !lp.Enabled || lp.Superseded {
		return nil, fmt.Errorf("插件 %q 未启用", lp.ID)
	}
	spec := lp.Manifest.Hook
	if !spec.SupportsAction(viewRequestAction) {
		return nil, fmt.Errorf("插件 %q 未声明 %s", lp.ID, viewRequestAction)
	}
	if !m.beginViewRequest(lp.ID) {
		return nil, ErrViewRequestBusy
	}
	defer m.endViewRequest(lp.ID)
	return invokeStreamingHook(ctx, viewRequestTimeout(spec), lp.Dir, lp.ID, spec, HookRequest{
		Action: viewRequestAction,
		Payload: map[string]any{
			"version":  lp.Manifest.Version,
			"settings": m.settingsPayloadForHook(lp.ID, lp.Manifest.Settings),
			"data":     data,
		},
		host:      m.hostEnv(),
		maxOutput: maxViewResponseBytes,
	}, nil)
}

func (m *Manager) beginViewRequest(id string) bool {
	m.viewMu.Lock()
	defer m.viewMu.Unlock()
	if m.viewRequests[id] >= maxViewRequests {
		return false
	}
	if m.viewRequests == nil {
		m.viewRequests = map[string]int{}
	}
	m.viewRequests[id]++
	return true
}

func (m *Manager) endViewRequest(id string) {
	m.viewMu.Lock()
	defer m.viewMu.Unlock()
	if m.viewRequests[id]--; m.viewRequests[id] <= 0 {
		delete(m.viewRequests, id)
	}
}
