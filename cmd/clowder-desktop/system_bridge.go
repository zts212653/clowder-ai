package main

import (
	"crypto/subtle"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"time"
)

type desktopSystemState struct {
	Mode                string   `json:"mode"` // "embedded" | "attached"
	BackendURL          string   `json:"backendUrl,omitempty"`
	DataDir             string   `json:"dataDir,omitempty"`
	LogPath             string   `json:"logPath,omitempty"`
	AutostartSupported  bool     `json:"autostartSupported"`
	AutostartEnabled    bool     `json:"autostartEnabled"`
	SupportsHotHandover bool     `json:"supportsHotHandover"`
	CanFactoryReset     bool     `json:"canFactoryReset"`
	ResetDisabledReason string   `json:"resetDisabledReason,omitempty"`
	CanRestart          bool     `json:"canRestart"`
	PendingIdleRestart  bool     `json:"pendingIdleRestart,omitempty"`
	WorkingTopics       []string `json:"workingTopics,omitempty"`
}

type desktopSystemRestartRequest struct {
	Mode   string `json:"mode,omitempty"` // "auto" | "now" | "when_idle"
	Reason string `json:"reason,omitempty"`
}

type desktopSystemRestartResult struct {
	Status        string   `json:"status"`             // "restarting" | "waiting_idle" | "confirm_required"
	Strategy      string   `json:"strategy,omitempty"` // "hot_handover" | "planned_restart" | "deferred_idle"
	WorkingTopics []string `json:"workingTopics,omitempty"`
}

type desktopSystemOpenResult struct {
	Opened   bool   `json:"opened"`
	Target   string `json:"target"`
	Path     string `json:"path"`
	Fallback bool   `json:"fallback,omitempty"`
}

type desktopSystemHandler interface {
	Reset(dataDir string) (int, any)
	State() desktopSystemState
	SetAutostart(enabled bool) (desktopSystemState, error)
	ReloadUI() error
	OpenPath(target string) (desktopSystemOpenResult, error)
	Restart(req desktopSystemRestartRequest) (desktopSystemRestartResult, error)
	BeginShellRefreshQuit() error
	QuitForRestart()
}

func (b *desktopBridge) SetSystemHandler(h desktopSystemHandler) {
	b.systemMu.Lock()
	b.systemCtrl = h
	b.systemMu.Unlock()
}

func (b *desktopBridge) getSystemHandler() desktopSystemHandler {
	b.systemMu.RLock()
	h := b.systemCtrl
	b.systemMu.RUnlock()
	return h
}

func (b *desktopBridge) EmitSystemState(st desktopSystemState) {
	b.emitSSE("system_state", st)
}

func (b *desktopBridge) registerSystemRoutes(mux *http.ServeMux) {
	mux.HandleFunc("/system/state", b.handleSystemState)
	mux.HandleFunc("/system/autostart", b.handleSystemAutostart)
	mux.HandleFunc("/system/reload-ui", b.handleSystemReloadUI)
	mux.HandleFunc("/system/restart", b.handleSystemRestart)
	mux.HandleFunc("/system/quit", b.handleSystemQuit)
	mux.HandleFunc("/system/fresh-reset", b.handleFreshReset)
	mux.HandleFunc("/system/reset", b.handleSystemReset)
	mux.HandleFunc("/system/open", b.handleSystemOpen)
}

func (b *desktopBridge) handleSystemState(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	if !b.authorized(r, false) {
		http.Error(w, "unauthorized", http.StatusUnauthorized)
		return
	}
	h := b.getSystemHandler()
	if h == nil {
		writeBridgeJSON(w, http.StatusServiceUnavailable, map[string]any{"error": "system controller unavailable"})
		return
	}
	writeBridgeJSON(w, http.StatusOK, h.State())
}

func (b *desktopBridge) handleSystemAutostart(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	if !b.authorized(r, false) {
		http.Error(w, "unauthorized", http.StatusUnauthorized)
		return
	}
	h := b.getSystemHandler()
	if h == nil {
		writeBridgeJSON(w, http.StatusServiceUnavailable, map[string]any{"error": "system controller unavailable"})
		return
	}
	var req struct {
		Enabled *bool `json:"enabled"`
	}
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 4<<10)).Decode(&req); err != nil || req.Enabled == nil {
		writeBridgeJSON(w, http.StatusBadRequest, map[string]any{"error": "enabled must be a boolean"})
		return
	}
	st, err := h.SetAutostart(*req.Enabled)
	if err != nil {
		writeBridgeJSON(w, http.StatusInternalServerError, map[string]any{"error": err.Error(), "state": st})
		return
	}
	writeBridgeJSON(w, http.StatusOK, st)
}

func (b *desktopBridge) handleSystemReloadUI(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	if !b.authorized(r, false) {
		http.Error(w, "unauthorized", http.StatusUnauthorized)
		return
	}
	h := b.getSystemHandler()
	if h == nil {
		writeBridgeJSON(w, http.StatusServiceUnavailable, map[string]any{"error": "system controller unavailable"})
		return
	}
	if err := h.ReloadUI(); err != nil {
		writeBridgeJSON(w, http.StatusInternalServerError, map[string]any{"error": err.Error()})
		return
	}
	writeBridgeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (b *desktopBridge) handleSystemRestart(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	if !b.authorized(r, false) {
		http.Error(w, "unauthorized", http.StatusUnauthorized)
		return
	}
	h := b.getSystemHandler()
	if h == nil {
		writeBridgeJSON(w, http.StatusServiceUnavailable, map[string]any{"error": "system controller unavailable"})
		return
	}
	var req desktopSystemRestartRequest
	if r.Body != nil {
		if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 8<<10)).Decode(&req); err != nil && !errors.Is(err, io.EOF) {
			writeBridgeJSON(w, http.StatusBadRequest, map[string]any{"error": "invalid restart payload"})
			return
		}
	}
	res, err := h.Restart(req)
	if err != nil {
		code := http.StatusInternalServerError
		if errors.Is(err, errInvalidSystemRequest) {
			code = http.StatusBadRequest
		}
		writeBridgeJSON(w, code, map[string]any{"error": err.Error()})
		return
	}
	statusCode := http.StatusOK
	if res.Status == "restarting" {
		statusCode = http.StatusAccepted
	}
	writeBridgeJSON(w, statusCode, res)
}

func (b *desktopBridge) handleSystemQuit(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	got := r.Header.Get(desktopBridgeTokenHdr)
	if len(got) == 0 || len(got) != len(b.quitToken) || subtle.ConstantTimeCompare([]byte(got), []byte(b.quitToken)) != 1 {
		http.Error(w, "unauthorized", http.StatusUnauthorized)
		return
	}
	h := b.getSystemHandler()
	if h == nil {
		writeBridgeJSON(w, http.StatusServiceUnavailable, map[string]any{"error": "system controller unavailable"})
		return
	}
	if err := h.BeginShellRefreshQuit(); err != nil {
		writeBridgeJSON(w, http.StatusConflict, map[string]any{"error": err.Error()})
		return
	}
	writeBridgeJSON(w, http.StatusAccepted, map[string]any{"ok": true})
	time.AfterFunc(20*time.Millisecond, h.QuitForRestart)
}

func (b *desktopBridge) handleSystemOpen(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	if !b.authorized(r, false) {
		http.Error(w, "unauthorized", http.StatusUnauthorized)
		return
	}
	h := b.getSystemHandler()
	if h == nil {
		writeBridgeJSON(w, http.StatusServiceUnavailable, map[string]any{"error": "system controller unavailable"})
		return
	}
	var req struct {
		Target string `json:"target"`
	}
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 4<<10)).Decode(&req); err != nil {
		writeBridgeJSON(w, http.StatusBadRequest, map[string]any{"error": "invalid open payload"})
		return
	}
	res, err := h.OpenPath(req.Target)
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

func (b *desktopBridge) handleSystemReset(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	if !b.authorized(r, false) {
		http.Error(w, "unauthorized", http.StatusUnauthorized)
		return
	}
	var req struct {
		ConfirmPhrase   string `json:"confirmPhrase"`
		ExpectedDataDir string `json:"expectedDataDir"`
	}
	dec := json.NewDecoder(http.MaxBytesReader(w, r.Body, 8<<10))
	dec.DisallowUnknownFields()
	if dec.Decode(&req) != nil || dec.Decode(new(any)) != io.EOF || req.ConfirmPhrase != "RESET" {
		writeBridgeJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid reset confirmation"})
		return
	}
	h := b.getSystemHandler()
	if h == nil {
		writeBridgeJSON(w, http.StatusServiceUnavailable, map[string]string{"error": "system controller unavailable"})
		return
	}
	code, result := h.Reset(req.ExpectedDataDir)
	writeBridgeJSON(w, code, result)
}
