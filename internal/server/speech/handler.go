package speech

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/plugins"
)

var loopbackClient = &http.Client{Transport: &http.Transport{Proxy: nil}}

// Handler serves local speech plugin status, model preparation, and audio transcription.
type Handler struct {
	plugins func() *plugins.Manager
}

// NewHandler creates a speech HTTP handler backed by the given plugins manager getter.
func NewHandler(pluginsFn func() *plugins.Manager) *Handler {
	return &Handler{plugins: pluginsFn}
}

type endpoint struct {
	Port  int    `json:"port"`
	Token string `json:"token"`
	PID   int    `json:"pid"`
}

func readEndpoint(stateDir string) (endpoint, error) {
	raw, err := os.ReadFile(filepath.Join(stateDir, "endpoint.json"))
	if err != nil {
		return endpoint{}, err
	}
	var ep endpoint
	if err := json.Unmarshal(raw, &ep); err != nil {
		return endpoint{}, fmt.Errorf("parse endpoint.json: %w", err)
	}
	if ep.Port < 1 || ep.Port > 65535 || strings.TrimSpace(ep.Token) == "" {
		return endpoint{}, errors.New("invalid speech endpoint")
	}
	return ep, nil
}

func writeJSON(w http.ResponseWriter, status int, payload any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(payload)
}

func writeFallback(w http.ResponseWriter, status int, fallbackOnMissing bool, state, pluginID, msg string) {
	if fallbackOnMissing {
		writeJSON(w, http.StatusOK, map[string]any{
			"state": state, "pluginId": pluginID, "message": msg,
			"maxAudioBytes": plugins.DefaultSpeechMaxAudioBytes, "maxDurationSeconds": plugins.DefaultSpeechMaxDurationSeconds,
		})
		return
	}
	writeJSON(w, status, map[string]any{"error": msg, "code": "not_ready"})
}

func (h *Handler) pluginsMgr() *plugins.Manager {
	if h == nil || h.plugins == nil {
		return nil
	}
	return h.plugins()
}

func (h *Handler) proxy(w http.ResponseWriter, r *http.Request, method, targetPath string, body []byte, ct string, timeout time.Duration, fallback bool) {
	pm := h.pluginsMgr()
	if pm == nil {
		writeFallback(w, http.StatusServiceUnavailable, fallback, "plugin_missing", "", "插件管理器未初始化")
		return
	}
	active, miss := pm.ActiveSpeechPlugin()
	if miss != "" {
		writeFallback(w, http.StatusServiceUnavailable, fallback, miss, "", "语音插件未启用")
		return
	}
	if !active.ServiceRunning {
		writeFallback(w, http.StatusServiceUnavailable, fallback, "error", active.PluginID, "语音插件服务未运行")
		return
	}
	ep, err := readEndpoint(active.StateDir)
	if err != nil {
		writeFallback(w, http.StatusServiceUnavailable, fallback, "error", active.PluginID, "语音插件服务尚未就绪")
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), timeout)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, method, fmt.Sprintf("http://127.0.0.1:%d%s", ep.Port, targetPath), bytes.NewReader(body))
	if err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]string{"error": err.Error()})
		return
	}
	req.Header.Set("Authorization", "Bearer "+strings.TrimSpace(ep.Token))
	if ct != "" {
		req.Header.Set("Content-Type", ct)
	}
	resp, err := loopbackClient.Do(req)
	if err != nil {
		if fallback {
			writeFallback(w, http.StatusBadGateway, true, "error", active.PluginID, err.Error())
			return
		}
		writeJSON(w, http.StatusBadGateway, map[string]any{"error": err.Error(), "code": "inference_failed"})
		return
	}
	defer resp.Body.Close()
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(resp.StatusCode)
	_, _ = io.Copy(w, io.LimitReader(resp.Body, 1<<20))
}

func (h *Handler) HandleStatus(w http.ResponseWriter, r *http.Request) {
	h.proxy(w, r, http.MethodGet, "/status", nil, "", 10*time.Second, true)
}

func (h *Handler) HandlePrepare(w http.ResponseWriter, r *http.Request) {
	h.proxy(w, r, r.Method, "/prepare", nil, "", 15*time.Second, false)
}

func (h *Handler) HandleTranscribe(w http.ResponseWriter, r *http.Request) {
	maxBytes := plugins.DefaultSpeechMaxAudioBytes
	if pm := h.pluginsMgr(); pm != nil {
		if active, miss := pm.ActiveSpeechPlugin(); miss == "" && active.MaxAudioBytes > 0 {
			maxBytes = active.MaxAudioBytes
		}
	}
	audio, err := io.ReadAll(io.LimitReader(r.Body, maxBytes+1))
	if err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": err.Error(), "code": "invalid_wav"})
		return
	}
	if int64(len(audio)) > maxBytes {
		writeJSON(w, http.StatusRequestEntityTooLarge, map[string]any{"error": "录音文件超过大小限制", "code": "audio_too_large"})
		return
	}
	if len(audio) == 0 {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "录音内容为空", "code": "invalid_wav"})
		return
	}
	ct := strings.TrimSpace(r.Header.Get("Content-Type"))
	if ct == "" {
		ct = "audio/wav"
	}
	h.proxy(w, r, http.MethodPost, "/transcribe", audio, ct, 120*time.Second, false)
}
