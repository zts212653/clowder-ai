package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"sync"

	"github.com/meow-club/clowder-ai-air/internal/plugins"
)

type desktopPluginAuthResult struct {
	OK         bool   `json:"ok"`
	Cancelled  bool   `json:"cancelled,omitempty"`
	CapturedAt string `json:"capturedAt,omitempty"`
}

type desktopPluginAuthHandler interface {
	CapturePluginSourceAuth(ctx context.Context, pluginID, sourceID string) (desktopPluginAuthResult, error)
	CaptureFeedbackAuth(ctx context.Context, pluginID string) (desktopPluginAuthResult, error)
}

type desktopPluginAuthController struct {
	dataPath          string
	captureMu         sync.Mutex
	resolveSourceFn   func(pluginID, sourceID string) (plugins.ActivePluginSource, bool)
	captureAuthFn     func(ctx context.Context, src plugins.ActivePluginSource) (*plugins.AppUpdateAuthSession, error)
	resolveFeedbackFn func(pluginID string) (plugins.ActiveFeedbackProvider, bool)
	captureFeedbackFn func(ctx context.Context, prov plugins.ActiveFeedbackProvider) (*plugins.AppUpdateAuthSession, error)
}

func newDesktopPluginAuthController(dataPath string) *desktopPluginAuthController {
	return &desktopPluginAuthController{dataPath: strings.TrimSpace(dataPath)}
}

func (c *desktopPluginAuthController) CapturePluginSourceAuth(
	ctx context.Context,
	pluginID, sourceID string,
) (desktopPluginAuthResult, error) {
	pid := strings.ToLower(strings.TrimSpace(pluginID))
	sid := strings.ToLower(strings.TrimSpace(sourceID))
	if sid == "" {
		return desktopPluginAuthResult{}, fmt.Errorf("%w: missing sourceId", errInvalidSystemRequest)
	}
	resolve := c.resolveSourceFn
	var (
		src plugins.ActivePluginSource
		ok  bool
	)
	if resolve != nil {
		src, ok = resolve(pid, sid)
	} else {
		src, ok = plugins.LoadActivePluginSource(c.dataPath, pid, sid)
	}
	if !ok {
		return desktopPluginAuthResult{}, fmt.Errorf("%w: 未找到已启用的插件源 %q", errInvalidSystemRequest, sid)
	}
	if src.Spec.Auth == nil {
		return desktopPluginAuthResult{}, fmt.Errorf("%w: 插件源 %q 未配置浏览器登录方式", errInvalidSystemRequest, src.Spec.Name)
	}

	c.captureMu.Lock()
	defer c.captureMu.Unlock()

	captureFn := c.captureAuthFn
	if captureFn == nil {
		captureFn = capturePluginSourceAuth
	}
	sess, err := captureFn(ctx, src)
	if err != nil {
		if errors.Is(err, errAuthBrowserCancelled) {
			return desktopPluginAuthResult{OK: false, Cancelled: true}, nil
		}
		return desktopPluginAuthResult{}, err
	}
	if err := src.SaveAuthSession(sess); err != nil {
		return desktopPluginAuthResult{}, fmt.Errorf("保存登录凭据失败: %w", err)
	}
	return desktopPluginAuthResult{
		OK:         true,
		CapturedAt: sess.CapturedAt,
	}, nil
}

func (c *desktopPluginAuthController) CaptureFeedbackAuth(
	ctx context.Context,
	pluginID string,
) (desktopPluginAuthResult, error) {
	pid := strings.ToLower(strings.TrimSpace(pluginID))
	var (
		prov plugins.ActiveFeedbackProvider
		ok   bool
	)
	if c.resolveFeedbackFn != nil {
		prov, ok = c.resolveFeedbackFn(pid)
	} else {
		prov, ok = plugins.LoadActiveFeedbackProvider(c.dataPath, pid)
	}
	if !ok {
		return desktopPluginAuthResult{}, fmt.Errorf("%w: 未找到已启用的反馈通道插件", errInvalidSystemRequest)
	}
	if !prov.HasBrowserAuth() {
		return desktopPluginAuthResult{}, fmt.Errorf("%w: 反馈通道 %q 未配置浏览器登录方式", errInvalidSystemRequest, prov.Spec.Provider)
	}

	c.captureMu.Lock()
	defer c.captureMu.Unlock()

	captureFn := c.captureFeedbackFn
	if captureFn == nil {
		captureFn = captureFeedbackAuth
	}
	sess, err := captureFn(ctx, prov)
	if err != nil {
		if errors.Is(err, errAuthBrowserCancelled) {
			return desktopPluginAuthResult{OK: false, Cancelled: true}, nil
		}
		return desktopPluginAuthResult{}, err
	}
	if err := prov.SaveAuthSession(sess); err != nil {
		return desktopPluginAuthResult{}, fmt.Errorf("保存登录凭据失败: %w", err)
	}
	return desktopPluginAuthResult{
		OK:         true,
		CapturedAt: sess.CapturedAt,
	}, nil
}

func (b *desktopBridge) SetPluginAuthHandler(h desktopPluginAuthHandler) {
	b.pluginAuthMu.Lock()
	b.pluginAuthCtrl = h
	b.pluginAuthMu.Unlock()
}

func (b *desktopBridge) getPluginAuthHandler() desktopPluginAuthHandler {
	b.pluginAuthMu.RLock()
	h := b.pluginAuthCtrl
	b.pluginAuthMu.RUnlock()
	return h
}

func (b *desktopBridge) registerPluginAuthRoutes(mux *http.ServeMux) {
	mux.HandleFunc("/plugin-auth/capture", b.handlePluginAuthCapture)
}

func (b *desktopBridge) handlePluginAuthCapture(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	if !b.authorized(r, false) {
		http.Error(w, "unauthorized", http.StatusUnauthorized)
		return
	}
	h := b.getPluginAuthHandler()
	if h == nil {
		writeBridgeJSON(w, http.StatusServiceUnavailable, map[string]any{"error": "plugin auth controller unavailable"})
		return
	}
	var req struct {
		Kind     string `json:"kind"`
		PluginID string `json:"pluginId"`
		SourceID string `json:"sourceId"`
	}
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 4<<10)).Decode(&req); err != nil {
		writeBridgeJSON(w, http.StatusBadRequest, map[string]any{"error": "invalid plugin auth payload"})
		return
	}
	var (
		res desktopPluginAuthResult
		err error
	)
	switch strings.ToLower(strings.TrimSpace(req.Kind)) {
	case "feedback":
		res, err = h.CaptureFeedbackAuth(r.Context(), req.PluginID)
	case "", "plugin_source":
		res, err = h.CapturePluginSourceAuth(r.Context(), req.PluginID, req.SourceID)
	default:
		writeBridgeJSON(w, http.StatusBadRequest, map[string]any{"error": "unsupported plugin auth kind"})
		return
	}
	if err != nil {
		code := http.StatusInternalServerError
		if errors.Is(err, errInvalidSystemRequest) {
			code = http.StatusBadRequest
		}
		writeBridgeJSON(w, code, map[string]any{"error": err.Error()})
		return
	}
	writeBridgeJSON(w, http.StatusOK, res)
}
