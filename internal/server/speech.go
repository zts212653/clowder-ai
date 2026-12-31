package server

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

var speechLoopbackClient = &http.Client{Transport: &http.Transport{Proxy: nil}}

type speechEndpoint struct {
	Port  int    `json:"port"`
	Token string `json:"token"`
	PID   int    `json:"pid"`
}

func readSpeechEndpoint(stateDir string) (speechEndpoint, error) {
	raw, err := os.ReadFile(filepath.Join(stateDir, "endpoint.json"))
	if err != nil {
		return speechEndpoint{}, err
	}
	var ep speechEndpoint
	if err := json.Unmarshal(raw, &ep); err != nil {
		return speechEndpoint{}, fmt.Errorf("parse endpoint.json: %w", err)
	}
	if ep.Port < 1 || ep.Port > 65535 || strings.TrimSpace(ep.Token) == "" {
		return speechEndpoint{}, errors.New("invalid speech endpoint")
	}
	return ep, nil
}

func writeSpeechFallback(w http.ResponseWriter, status int, fallbackOnMissing bool, state, pluginID, msg string) {
	if fallbackOnMissing {
		writeJSON(w, http.StatusOK, map[string]any{
			"state": state, "pluginId": pluginID, "message": msg,
			"maxAudioBytes": plugins.DefaultSpeechMaxAudioBytes, "maxDurationSeconds": plugins.DefaultSpeechMaxDurationSeconds,
		})
		return
	}
	writeErrWithFields(w, status, errors.New(msg), map[string]any{"code": "not_ready"})
}

func (s *Server) proxySpeech(w http.ResponseWriter, r *http.Request, method, targetPath string, body []byte, ct string, timeout time.Duration, fallback bool) {
	if s.plugins == nil {
		writeSpeechFallback(w, http.StatusServiceUnavailable, fallback, "plugin_missing", "", "插件管理器未初始化")
		return
	}
	active, miss := s.plugins.ActiveSpeechPlugin()
	if miss != "" {
		writeSpeechFallback(w, http.StatusServiceUnavailable, fallback, miss, "", "语音插件未启用")
		return
	}
	if !active.ServiceRunning {
		writeSpeechFallback(w, http.StatusServiceUnavailable, fallback, "error", active.PluginID, "语音插件服务未运行")
		return
	}
	ep, err := readSpeechEndpoint(active.StateDir)
	if err != nil {
		writeSpeechFallback(w, http.StatusServiceUnavailable, fallback, "error", active.PluginID, "语音插件服务尚未就绪")
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), timeout)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, method, fmt.Sprintf("http://127.0.0.1:%d%s", ep.Port, targetPath), bytes.NewReader(body))
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err)
		return
	}
	req.Header.Set("Authorization", "Bearer "+strings.TrimSpace(ep.Token))
	if ct != "" {
		req.Header.Set("Content-Type", ct)
	}
	resp, err := speechLoopbackClient.Do(req)
	if err != nil {
		if fallback {
			writeSpeechFallback(w, http.StatusBadGateway, true, "error", active.PluginID, err.Error())
			return
		}
		writeErrWithFields(w, http.StatusBadGateway, err, map[string]any{"code": "inference_failed"})
		return
	}
	defer resp.Body.Close()
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(resp.StatusCode)
	_, _ = io.Copy(w, io.LimitReader(resp.Body, 1<<20))
}

func (s *Server) handleSpeechStatus(w http.ResponseWriter, r *http.Request) {
	s.proxySpeech(w, r, http.MethodGet, "/status", nil, "", 10*time.Second, true)
}
func (s *Server) handleSpeechPrepare(w http.ResponseWriter, r *http.Request) {
	s.proxySpeech(w, r, r.Method, "/prepare", nil, "", 15*time.Second, false)
}
func (s *Server) handleSpeechTranscribe(w http.ResponseWriter, r *http.Request) {
	maxBytes := plugins.DefaultSpeechMaxAudioBytes
	if s.plugins != nil {
		if active, miss := s.plugins.ActiveSpeechPlugin(); miss == "" && active.MaxAudioBytes > 0 {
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
	s.proxySpeech(w, r, http.MethodPost, "/transcribe", audio, ct, 120*time.Second, false)
}
