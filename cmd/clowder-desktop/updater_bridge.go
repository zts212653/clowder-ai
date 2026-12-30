package main

import (
	"net/http"

	"github.com/meow-club/clowder-ai-air/internal/updater"
)

// desktopUpdateHandler exposes desktop auto-update operations over desktopBridge.
type desktopUpdateHandler interface {
	Status() updater.UpdateStatus
	CheckSync(interactive bool) updater.UpdateStatus
	CheckAuto() updater.UpdateStatus
	Apply() (updater.UpdateStatus, error)
	Restart() (updater.UpdateStatus, error)
	OpenReleasePage() error
}

func (b *desktopBridge) SetUpdateHandler(h desktopUpdateHandler) {
	b.cbMu.Lock()
	b.updater = h
	b.cbMu.Unlock()
}

func (b *desktopBridge) getUpdateHandler() desktopUpdateHandler {
	b.cbMu.RLock()
	h := b.updater
	b.cbMu.RUnlock()
	return h
}

func (b *desktopBridge) EmitUpdateStatus(st updater.UpdateStatus) {
	b.emitSSE("update_state", st)
}

func (b *desktopBridge) EmitUpdateProgress(ev updater.UpdateProgressEvent) {
	b.emitSSE("update_progress", ev)
}

func (b *desktopBridge) EmitOpenUpdateModal() {
	b.emitSSE("open_update_modal", map[string]any{"open": true})
}

func (b *desktopBridge) registerUpdateRoutes(mux *http.ServeMux) {
	b.handleRoute(mux, http.MethodGet, "/update/status", b.handleUpdateStatus)
	b.handleRoute(mux, http.MethodPost, "/update/check", b.handleUpdateCheck)
	b.handleRoute(mux, http.MethodPost, "/update/apply", func(w http.ResponseWriter, _ *http.Request) {
		b.handleUpdateAction(w, desktopUpdateHandler.Apply)
	})
	b.handleRoute(mux, http.MethodPost, "/update/restart", func(w http.ResponseWriter, _ *http.Request) {
		b.handleUpdateAction(w, desktopUpdateHandler.Restart)
	})
	b.handleRoute(mux, http.MethodPost, "/update/open-release", b.handleUpdateOpenRelease)
}

func (b *desktopBridge) handleUpdateStatus(w http.ResponseWriter, _ *http.Request) {
	h := b.getUpdateHandler()
	if h == nil {
		writeBridgeJSON(w, http.StatusOK, updater.UpdateStatus{Managed: false, RuntimeKind: "desktop", State: updater.UpdateStateIdle})
		return
	}
	writeBridgeJSON(w, http.StatusOK, h.Status())
}

func (b *desktopBridge) handleUpdateCheck(w http.ResponseWriter, r *http.Request) {
	h := b.getUpdateHandler()
	if h == nil {
		writeBridgeJSON(w, http.StatusServiceUnavailable, map[string]any{"error": "desktop updater unavailable"})
		return
	}
	if r.URL.Query().Get("automatic") == "1" {
		writeBridgeJSON(w, http.StatusOK, h.CheckAuto())
		return
	}
	writeBridgeJSON(w, http.StatusOK, h.CheckSync(true))
}

func (b *desktopBridge) handleUpdateAction(w http.ResponseWriter, run func(desktopUpdateHandler) (updater.UpdateStatus, error)) {
	h := b.getUpdateHandler()
	if h == nil {
		writeBridgeJSON(w, http.StatusServiceUnavailable, map[string]any{"error": "desktop updater unavailable"})
		return
	}
	st, err := run(h)
	if err != nil {
		writeBridgeJSON(w, http.StatusConflict, map[string]any{"error": err.Error(), "status": st})
		return
	}
	writeBridgeJSON(w, http.StatusAccepted, st)
}

func (b *desktopBridge) handleUpdateOpenRelease(w http.ResponseWriter, _ *http.Request) {
	h := b.getUpdateHandler()
	if h == nil {
		writeBridgeJSON(w, http.StatusServiceUnavailable, map[string]any{"error": "desktop updater unavailable"})
		return
	}
	if err := h.OpenReleasePage(); err != nil {
		writeBridgeJSON(w, http.StatusInternalServerError, map[string]any{"error": err.Error()})
		return
	}
	writeBridgeJSON(w, http.StatusOK, map[string]any{"ok": true})
}
