package server

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"log"
	"net"
	"net/http"
	"net/url"
	"os"
	"path"
	"path/filepath"
	"strings"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/handoff"
	"github.com/meow-club/clowder-ai-air/internal/procutil"
	"github.com/meow-club/clowder-ai-air/internal/relay"
	"github.com/meow-club/clowder-ai-air/internal/store"
	"github.com/meow-club/clowder-ai-air/internal/updater"
)

var (
	errFolderPickerCanceled    = errors.New("folder picker canceled")
	errFolderPickerUnsupported = errors.New("native folder picker unsupported")
)

var ignoredTreeEntries = map[string]bool{
	".git":         true,
	"node_modules": true,
	".next":        true,
	".DS_Store":    true,
	"__pycache__":  true,
	".venv":        true,
	"dist":         true,
}

func (s *Server) handleTopicEvents(w http.ResponseWriter, r *http.Request) {
	topicID := r.PathValue("id")
	if clientID := strings.TrimSpace(r.URL.Query().Get("clientId")); clientID != "" && s.fsWatcher != nil {
		release := s.fsWatcher.TrackConnection(clientID)
		defer release()
	}
	s.streamSSE(w, r, topicID, fmt.Sprintf(`{"topicId":%q}`, topicID))
}

func (s *Server) handleSetTopicFSWatch(w http.ResponseWriter, r *http.Request) {
	topicID := r.PathValue("id")
	var body struct {
		ClientID string   `json:"clientId"`
		Paths    []string `json:"paths"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	clientID := strings.TrimSpace(body.ClientID)
	if clientID == "" {
		writeErr(w, http.StatusBadRequest, errors.New("clientId is required"))
		return
	}
	var trees map[string]treeListing
	if s.fsWatcher != nil {
		trees = s.fsWatcher.SetClientWatches(clientID, topicID, body.Paths)
	} else {
		trees = map[string]treeListing{}
	}
	writeJSON(w, http.StatusOK, map[string]any{"trees": trees})
}

func (s *Server) handleGlobalEvents(w http.ResponseWriter, r *http.Request) {
	s.ensureCommonsWatcher()
	s.streamSSE(w, r, engine.GlobalTopicKey, `{"scope":"global"}`)
}

const (
	defaultSSEFlushWindow = 32 * time.Millisecond
	maxSSEPendingBytes    = 32 * 1024
)

func isCoalescableSSEEvent(ev engine.SSEEvent) bool {
	return ev.Type == "delta" || ev.Type == "tool_progress"
}

type deltaFirstKey struct {
	msgID string
	kind  string
}

func sseEventMeta(ev engine.SSEEvent) (msgID, kind string) {
	switch d := ev.Data.(type) {
	case store.Message:
		return d.ID, ""
	case *store.Message:
		if d != nil {
			return d.ID, ""
		}
	case map[string]any:
		id, _ := d["messageId"].(string)
		if id == "" {
			id, _ = d["id"].(string)
		}
		k, _ := d["kind"].(string)
		return id, k
	case json.RawMessage:
		return decodeRawSSEMeta(d)
	case []byte:
		return decodeRawSSEMeta(d)
	}
	return "", ""
}

func decodeRawSSEMeta(raw []byte) (msgID, kind string) {
	if len(raw) == 0 {
		return "", ""
	}
	var m struct {
		MessageID string `json:"messageId"`
		ID        string `json:"id"`
		Kind      string `json:"kind"`
	}
	if json.Unmarshal(raw, &m) != nil {
		return "", ""
	}
	if m.MessageID != "" {
		return m.MessageID, m.Kind
	}
	return m.ID, m.Kind
}

func (s *Server) streamSSE(w http.ResponseWriter, r *http.Request, subKey, readyPayload string) {
	flusher, ok := w.(http.Flusher)
	if !ok {
		writeErr(w, http.StatusInternalServerError, errors.New("streaming unsupported"))
		return
	}

	w.Header().Set("Content-Type", "text/event-stream")
	w.Header().Set("Cache-Control", "no-cache")
	w.Header().Set("Connection", "keep-alive")
	w.Header().Set("X-Accel-Buffering", "no")

	ch, unsub := s.engine.Broker().Subscribe(subKey)
	defer unsub()

	if _, err := fmt.Fprintf(w, "retry: 200\nevent: ready\ndata: %s\n\n", readyPayload); err != nil {
		return
	}
	flusher.Flush()

	heartbeat := time.NewTicker(25 * time.Second)
	defer heartbeat.Stop()

	flushTimer := time.NewTimer(defaultSSEFlushWindow)
	flushTimer.Stop()
	defer flushTimer.Stop()

	var (
		pending      bytes.Buffer
		flushCh      <-chan time.Time
		seenDeltaKey = make(map[deltaFirstKey]struct{}, 8)
	)
	flushPending := func() bool {
		if flushCh != nil {
			flushTimer.Stop()
			flushCh = nil
		}
		if pending.Len() == 0 {
			return true
		}
		_, err := w.Write(pending.Bytes())
		pending.Reset()
		if err != nil {
			return false
		}
		flusher.Flush()
		return true
	}

	for {
		select {
		case <-r.Context().Done():
			return
		case <-s.lifecycle.sseStopCh:
			pending.WriteString("event: server_handover\ndata: {}\n\n")
			_ = flushPending()
			return
		case <-flushCh:
			flushCh = nil
			if !flushPending() {
				return
			}
		case <-heartbeat.C:
			if pending.Len() > 0 {
				if !flushPending() {
					return
				}
				continue
			}
			if _, err := fmt.Fprint(w, ": ping\n\n"); err != nil {
				return
			}
			flusher.Flush()
		case ev := <-ch:
			if ev.Type == "storage_scan_updated" && !localStorageRequest(r) {
				continue
			}
			payload, err := json.Marshal(ev.Data)
			if err != nil {
				continue
			}
			// Preserve each event and its streamRev verbatim; coalesce only transport Flush().
			fmt.Fprintf(&pending, "event: %s\ndata: %s\n\n", ev.Type, payload)

			immediate := !isCoalescableSSEEvent(ev) || pending.Len() >= maxSSEPendingBytes
			switch ev.Type {
			case "delta":
				msgID, kind := sseEventMeta(ev)
				key := deltaFirstKey{msgID: msgID, kind: kind}
				if _, seen := seenDeltaKey[key]; !seen {
					if len(seenDeltaKey) >= 512 {
						clear(seenDeltaKey)
					}
					seenDeltaKey[key] = struct{}{}
					immediate = true
				}
			case "message_done", "message_deleted":
				if msgID, _ := sseEventMeta(ev); msgID != "" {
					delete(seenDeltaKey, deltaFirstKey{msgID: msgID, kind: ""})
					delete(seenDeltaKey, deltaFirstKey{msgID: msgID, kind: "text"})
					delete(seenDeltaKey, deltaFirstKey{msgID: msgID, kind: "thinking"})
				}
			case "resync":
				clear(seenDeltaKey)
			}

			if immediate {
				if !flushPending() {
					return
				}
			} else if flushCh == nil {
				flushTimer.Reset(defaultSSEFlushWindow)
				flushCh = flushTimer.C
			}
		}
	}
}

func (s *Server) handleLocalHandover(w http.ResponseWriter, r *http.Request) {
	if !isLoopbackRequest(r) {
		writeErr(w, http.StatusForbidden, errors.New("local handover endpoint only accepts direct loopback requests"))
		return
	}
	s.lifecycle.handoverMu.RLock()
	fn := s.lifecycle.handoverFn
	s.lifecycle.handoverMu.RUnlock()
	if fn == nil {
		writeErr(w, http.StatusNotImplemented, errors.New("hot handover is not enabled on this instance"))
		return
	}
	var req HandoverRequest
	if err := decodeOptionalJSON(r, &req); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	res, err := fn(r.Context(), req)
	if err != nil {
		writeErr(w, http.StatusConflict, err)
		return
	}
	w.Header().Set("Connection", "close")
	writeJSON(w, http.StatusOK, res)
}

func (s *Server) handleLocalDeferRestart(w http.ResponseWriter, r *http.Request) {
	if !isLoopbackRequest(r) {
		writeErr(w, http.StatusForbidden, errors.New("local defer-restart endpoint only accepts direct loopback requests"))
		return
	}
	s.lifecycle.handoverMu.RLock()
	fn := s.lifecycle.deferRestartFn
	s.lifecycle.handoverMu.RUnlock()
	if fn == nil {
		writeErr(w, http.StatusNotImplemented, errors.New("deferred idle restart is not enabled on this instance"))
		return
	}
	var req DeferRestartRequest
	if err := decodeOptionalJSON(r, &req); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	res, err := fn(r.Context(), req)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err)
		return
	}
	w.Header().Set("Connection", "close")
	writeJSON(w, http.StatusOK, res)
}

func (s *Server) handleLocalShutdown(w http.ResponseWriter, r *http.Request) {
	if !isLoopbackRequest(r) {
		writeErr(w, http.StatusForbidden, errors.New("local shutdown endpoint only accepts direct loopback requests"))
		return
	}
	s.lifecycle.handoverMu.RLock()
	fn := s.lifecycle.shutdownFn
	s.lifecycle.handoverMu.RUnlock()
	if fn == nil {
		writeErr(w, http.StatusNotImplemented, errors.New("local shutdown is not enabled on this instance"))
		return
	}
	var req ShutdownRequest
	if err := decodeOptionalJSON(r, &req); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	// When an external updater/CLI is restarting only the thin desktop UI shell (e.g.
	// right after hot handover), suppress non-factory-reset shutdown calls so even an
	// older pre-fix desktop binary backs off immediately without stopping the backend.
	if reason := strings.TrimSpace(req.Reason); !strings.EqualFold(reason, "factory reset") && s.store != nil {
		if dbPath := strings.TrimSpace(s.store.Path()); dbPath != "" && dbPath != ":memory:" {
			if updater.IsKeepBackendOnQuitActive(filepath.Dir(dbPath)) {
				log.Printf("ignoring local shutdown (%s) during thin desktop shell restart", reason)
				writeErr(w, http.StatusForbidden, handoff.ErrDesktopManagedRequired)
				return
			}
		}
	}
	if err := fn(r.Context(), req); err != nil {
		if errors.Is(err, handoff.ErrDesktopManagedRequired) {
			writeErr(w, http.StatusForbidden, err)
			return
		}
		writeErr(w, http.StatusConflict, err)
		return
	}
	w.Header().Set("Connection", "close")
	writeJSON(w, http.StatusOK, map[string]string{"status": "shutting_down"})
}

func (s *Server) handleLocalBeginFactoryReset(w http.ResponseWriter, r *http.Request) {
	if !isLoopbackRequest(r) {
		writeErr(w, http.StatusForbidden, errors.New("local factory-reset endpoint only accepts direct loopback requests"))
		return
	}
	s.lifecycle.handoverMu.RLock()
	fn := s.lifecycle.beginFactoryResetFn
	s.lifecycle.handoverMu.RUnlock()
	if fn == nil {
		writeErr(w, http.StatusNotImplemented, errors.New("local factory reset is not enabled on this instance"))
		return
	}
	var req BeginFactoryResetRequest
	if err := decodeOptionalJSON(r, &req); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	res, err := fn(r.Context(), req.DataPath)
	if err != nil {
		if errors.Is(err, handoff.ErrDesktopManagedRequired) {
			writeErr(w, http.StatusForbidden, err)
			return
		}
		writeErr(w, http.StatusConflict, err)
		return
	}
	w.Header().Set("Connection", "close")
	writeJSON(w, http.StatusOK, res)
}

func (s *Server) handleLocalResumeFactoryReset(w http.ResponseWriter, r *http.Request) {
	if !isLoopbackRequest(r) {
		writeErr(w, http.StatusForbidden, errors.New("local factory-reset endpoint only accepts direct loopback requests"))
		return
	}
	s.lifecycle.handoverMu.RLock()
	fn := s.lifecycle.resumeFactoryResetFn
	s.lifecycle.handoverMu.RUnlock()
	if fn == nil {
		writeErr(w, http.StatusNotImplemented, errors.New("local factory reset is not enabled on this instance"))
		return
	}
	if err := fn(r.Context()); err != nil {
		if errors.Is(err, handoff.ErrDesktopManagedRequired) {
			writeErr(w, http.StatusForbidden, err)
			return
		}
		writeErr(w, http.StatusConflict, err)
		return
	}
	w.Header().Set("Connection", "close")
	writeJSON(w, http.StatusOK, map[string]string{"status": "resumed"})
}

func (s *Server) handleLocalPlannedRestart(w http.ResponseWriter, r *http.Request) {
	if !isLoopbackRequest(r) {
		writeErr(w, http.StatusForbidden, errors.New("local planned-restart endpoint only accepts direct loopback requests"))
		return
	}
	var req PlannedRestartRequest
	if err := decodeOptionalJSON(r, &req); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	s.lifecycle.handoverMu.RLock()
	fn := s.lifecycle.plannedRestartFn
	s.lifecycle.handoverMu.RUnlock()
	if fn != nil {
		res, err := fn(r.Context(), req)
		if err != nil {
			writeErr(w, http.StatusInternalServerError, err)
			return
		}
		w.Header().Set("Connection", "close")
		writeJSON(w, http.StatusOK, res)
		return
	}
	if s.engine == nil {
		writeErr(w, http.StatusNotImplemented, errors.New("engine is not available"))
		return
	}
	manifest, err := s.engine.PreparePlannedRestart(r.Context(), req.Reason)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err)
		return
	}
	if req.CancelActive {
		s.engine.CancelAllForPlannedRestart(req.Reason)
		waitCtx, cancel := context.WithTimeout(r.Context(), 2*time.Second)
		_ = s.engine.WaitContext(waitCtx)
		cancel()
	}
	topicSeen := make(map[string]struct{}, len(manifest.Turns))
	topicIDs := make([]string, 0, len(manifest.Turns))
	for _, t := range manifest.Turns {
		if _, ok := topicSeen[t.TopicID]; !ok {
			topicSeen[t.TopicID] = struct{}{}
			topicIDs = append(topicIDs, t.TopicID)
		}
	}
	w.Header().Set("Connection", "close")
	writeJSON(w, http.StatusOK, PlannedRestartResult{
		Status:        "prepared",
		Reason:        manifest.Reason,
		CapturedTurns: len(manifest.Turns),
		TopicIDs:      topicIDs,
	})
}

func (s *Server) handleLocalClearPlannedRestart(w http.ResponseWriter, r *http.Request) {
	if !isLoopbackRequest(r) {
		writeErr(w, http.StatusForbidden, errors.New("local planned-restart endpoint only accepts direct loopback requests"))
		return
	}
	handled, err := s.clearPlannedRestart(r.Context())
	if !handled {
		writeErr(w, http.StatusNotImplemented, errors.New("engine is not available"))
		return
	}
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err)
		return
	}
	w.Header().Set("Connection", "close")
	writeJSON(w, http.StatusOK, map[string]string{"status": "cleared"})
}

// --- Filesystem directory browser ---

func (s *Server) handleListDirs(w http.ResponseWriter, r *http.Request) {
	if relay.IsRemoteTunnel(r.Context()) {
		writeErr(w, http.StatusForbidden, errors.New("filesystem browsing is blocked over remote tunnel"))
		return
	}
	target := strings.TrimSpace(r.URL.Query().Get("path"))
	if target == "" {
		home, err := os.UserHomeDir()
		if err != nil {
			target = "/"
		} else {
			target = home
		}
	}
	if procutil.IsUNCOrDevicePath(target) {
		writeErr(w, http.StatusBadRequest, errors.New("UNC, device, and remote file:// paths are not supported"))
		return
	}
	clean := filepath.Clean(target)
	if procutil.IsUNCOrDevicePath(clean) {
		writeErr(w, http.StatusBadRequest, errors.New("UNC, device, and remote file:// paths are not supported"))
		return
	}
	entries, err := os.ReadDir(clean)
	if err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	type dirItem struct {
		Name string `json:"name"`
		Path string `json:"path"`
	}
	dirs := []dirItem{}
	for _, entry := range entries {
		if strings.HasPrefix(entry.Name(), ".") || !procutil.DirEntryIsDir(clean, entry) {
			continue
		}
		dirs = append(dirs, dirItem{
			Name: entry.Name(),
			Path: filepath.Join(clean, entry.Name()),
		})
	}
	parent := filepath.Dir(clean)
	if parent == clean {
		parent = ""
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"path":   clean,
		"parent": parent,
		"dirs":   dirs,
	})
}

func (s *Server) handleListTree(w http.ResponseWriter, r *http.Request) {
	if relay.IsRemoteTunnel(r.Context()) {
		writeErr(w, http.StatusForbidden, errors.New("filesystem browsing is blocked over remote tunnel"))
		return
	}
	target := strings.TrimSpace(r.URL.Query().Get("path"))
	if target == "" {
		writeErr(w, http.StatusBadRequest, errors.New("path is required"))
		return
	}
	if procutil.IsUNCOrDevicePath(target) {
		writeErr(w, http.StatusBadRequest, errors.New("UNC, device, and remote file:// paths are not supported"))
		return
	}
	includeHidden := r.URL.Query().Get("hidden") == "1" || r.URL.Query().Get("hidden") == "true"
	listing, err := readTreeListing(target, includeHidden)
	if err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	writeJSON(w, http.StatusOK, listing)
}

func (s *Server) handlePickFolder(w http.ResponseWriter, r *http.Request) {
	if relay.IsRemoteTunnel(r.Context()) {
		writeErr(w, http.StatusForbidden, errors.New("folder picker is blocked over remote tunnel"))
		return
	}
	picker := s.osHooks.pickDir
	if picker == nil {
		picker = pickLocalFolderOS
	}
	picked, err := picker(r.Context())
	if err != nil {
		switch {
		case errors.Is(err, errFolderPickerCanceled):
			writeJSON(w, http.StatusOK, map[string]any{"canceled": true})
			return
		case errors.Is(err, errFolderPickerUnsupported):
			writeJSON(w, http.StatusOK, map[string]any{"unsupported": true})
			return
		default:
			writeErr(w, http.StatusInternalServerError, err)
			return
		}
	}
	clean := filepath.Clean(picked)
	writeJSON(w, http.StatusOK, map[string]any{
		"path": clean,
		"name": filepath.Base(clean),
	})
}

// --- Static UI ---

func (s *Server) staticUIHandler() http.Handler {
	sub, err := fs.Sub(embeddedWeb, "webdist")
	if err != nil {
		return http.NotFoundHandler()
	}
	return newStaticUIHandler(sub)
}

var staticAssetExts = map[string]bool{
	".js": true, ".mjs": true, ".cjs": true, ".css": true, ".map": true,
	".wasm": true, ".woff": true, ".woff2": true, ".ttf": true, ".otf": true, ".eot": true,
	".svg": true, ".png": true, ".jpg": true, ".jpeg": true, ".gif": true, ".webp": true, ".ico": true,
	".json": true, ".webmanifest": true,
}

func isStaticAssetRequest(reqPath string) bool {
	if reqPath == "assets" || strings.HasPrefix(reqPath, "assets/") {
		return true
	}
	return staticAssetExts[strings.ToLower(path.Ext(reqPath))]
}

func newStaticUIHandler(sub fs.FS) http.Handler {
	fileServer := http.FileServer(http.FS(sub))

	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasPrefix(r.URL.Path, "/api/") {
			writeErr(w, http.StatusNotFound, errors.New("api route not found"))
			return
		}
		if _, err := fs.Stat(sub, "index.html"); err != nil {
			w.Header().Set("Content-Type", "text/plain; charset=utf-8")
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte("Clowder-L API is running. Run Vite dev server in web/ or `make build` to embed UI.\n"))
			return
		}
		reqPath := staticAssetPath(r.URL.Path)
		info, err := fs.Stat(sub, reqPath)
		serveIndex := reqPath == "index.html"
		if err != nil || info.IsDir() {
			if relay.ServePrecompressedAsset(w, r, sub, reqPath) {
				return
			}
			if fallbackPath, ok := familyAvatarWebPFallback(sub, reqPath); ok {
				r.URL.Path = "/" + fallbackPath
				fileServer.ServeHTTP(w, r)
				return
			}
			if isStaticAssetRequest(reqPath) {
				w.Header().Set("Cache-Control", "no-store")
				http.NotFound(w, r)
				return
			}
			r.URL.Path = "/"
			serveIndex = true
		}
		if serveIndex {
			w.Header().Set("Cache-Control", "no-cache, no-store, must-revalidate")
		}
		fileServer.ServeHTTP(w, r)
	})
}

// familyAvatarWebPFallback transparently maps legacy /avatars/family/<id>.png
// URLs persisted in older databases to their current .webp assets.
func familyAvatarWebPFallback(sub fs.FS, reqPath string) (string, bool) {
	if !strings.HasPrefix(reqPath, "avatars/family/") || !strings.HasSuffix(reqPath, ".png") {
		return "", false
	}
	candidate := strings.TrimSuffix(reqPath, ".png") + ".webp"
	info, err := fs.Stat(sub, candidate)
	if err != nil || info.IsDir() {
		return "", false
	}
	return candidate, true
}

// staticAssetPath normalizes a URL path into an io/fs-compatible POSIX relative path.
// Must use path.Clean (not filepath.Clean) so Windows does not convert '/' to '\' and
// break fs.Stat lookups against embed.FS.
func staticAssetPath(urlPath string) string {
	clean := strings.TrimPrefix(path.Clean("/"+urlPath), "/")
	if clean == "" || clean == "." {
		return "index.html"
	}
	return clean
}

// --- CORS & Host Origin Helpers ---

func splitHostOnly(hostport string) string {
	h := strings.TrimSpace(hostport)
	if h == "" {
		return ""
	}
	if parsedHost, _, err := net.SplitHostPort(h); err == nil {
		h = parsedHost
	}
	h = strings.TrimPrefix(strings.TrimSuffix(h, "]"), "[")
	return strings.ToLower(strings.TrimSpace(h))
}

func isAllowedLocalHost(hostport string) bool {
	h := splitHostOnly(hostport)
	if h == "" {
		return true
	}
	if h == "localhost" || h == "wails.localhost" || strings.HasSuffix(h, ".localhost") {
		return true
	}
	// IP literals (127.0.0.1, ::1, LAN/Tailscale IPs) do not resolve via DNS and are immune to DNS rebinding.
	return net.ParseIP(h) != nil
}

func isAllowedRequestOrigin(origin, reqHost string) bool {
	u, err := url.Parse(strings.TrimSpace(origin))
	if err != nil || u.Host == "" {
		return false
	}
	scheme := strings.ToLower(u.Scheme)
	if scheme != "http" && scheme != "https" && scheme != "wails" {
		return false
	}
	// Allow same-origin requests (e.g. LAN, Tailscale, or user-configured reverse proxy).
	if strings.EqualFold(strings.TrimSpace(u.Host), strings.TrimSpace(reqHost)) {
		return true
	}
	// Allow local loopback & Wails desktop origins across local dev ports (e.g. Vite :5173 -> :3030).
	h := splitHostOnly(u.Host)
	if h == "localhost" || h == "wails.localhost" || strings.HasSuffix(h, ".localhost") {
		return true
	}
	if ip := net.ParseIP(h); ip != nil && ip.IsLoopback() {
		return true
	}
	return false
}

func corsMiddleware(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		// External webhook ingress and browser extension WebSocket enforce their own auth / origin checks.
		p := r.URL.Path
		if strings.HasPrefix(p, "/api/v1/ingest/") || p == "/api/v1/browser/ws" {
			next.ServeHTTP(w, r)
			return
		}

		// Block DNS rebinding attempts against direct loopback connections with foreign domain Host headers.
		if isLoopbackRequest(r) && !isAllowedLocalHost(r.Host) {
			writeErr(w, http.StatusForbidden, fmt.Errorf("forbidden host %q", r.Host))
			return
		}

		origin := strings.TrimSpace(r.Header.Get("Origin"))
		if origin != "" {
			if !isAllowedRequestOrigin(origin, r.Host) {
				writeErr(w, http.StatusForbidden, errors.New("forbidden cross-origin request"))
				return
			}
			w.Header().Set("Access-Control-Allow-Origin", origin)
			w.Header().Set("Vary", "Origin")
			w.Header().Set("Access-Control-Allow-Methods", "GET, POST, PUT, PATCH, DELETE, OPTIONS")
			w.Header().Set("Access-Control-Allow-Headers", "Content-Type")
		}
		if r.Method == http.MethodOptions {
			w.WriteHeader(http.StatusNoContent)
			return
		}
		next.ServeHTTP(w, r)
	})
}
