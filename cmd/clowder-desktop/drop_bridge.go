package main

import (
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"mime"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
)

const (
	droppedFileGrantTTL  = 3 * time.Minute
	maxDroppedGrants     = 64
	maxDroppedPathsPerOp = 32
)

type droppedFileGrant struct {
	path      string
	name      string
	expiresAt time.Time
}

func (b *desktopBridge) registerDroppedFileRoutes(mux *http.ServeMux) {
	mux.HandleFunc("/dropped-files", b.handleResolveDroppedFiles)
	mux.HandleFunc("/dropped-file/", b.handleReadDroppedFile)
}

func buildDesktopFilesDroppedEvent(rawPaths []string, target, targetID string) desktopFilesDroppedEvent {
	items := make([]desktopDroppedPathItem, 0, len(rawPaths))
	seen := make(map[string]bool, len(rawPaths))
	for _, raw := range rawPaths {
		if len(items) >= maxDroppedPathsPerOp {
			break
		}
		trimmed := strings.TrimSpace(raw)
		if trimmed == "" || strings.ContainsRune(trimmed, 0) || procutil.IsUNCOrDevicePath(trimmed) {
			continue
		}
		clean := filepath.Clean(trimmed)
		if procutil.IsUNCOrDevicePath(clean) {
			continue
		}
		if abs, err := filepath.Abs(clean); err == nil {
			clean = abs
		}
		if procutil.IsUNCOrDevicePath(clean) {
			continue
		}
		key := procutil.PathKey(clean)
		if seen[key] {
			continue
		}
		info, err := os.Stat(clean)
		if err != nil {
			continue
		}
		seen[key] = true
		item := desktopDroppedPathItem{
			Path:  clean,
			Name:  filepath.Base(clean),
			IsDir: info.IsDir(),
		}
		if !info.IsDir() {
			item.Size = info.Size()
		}
		items = append(items, item)
	}
	return desktopFilesDroppedEvent{
		Items:    items,
		TargetID: strings.TrimSpace(targetID),
		Target:   strings.TrimSpace(target),
	}
}

func (b *desktopBridge) handleResolveDroppedFiles(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	if !b.authorized(r, false) {
		http.Error(w, "unauthorized", http.StatusUnauthorized)
		return
	}
	var req struct {
		Paths    []string `json:"paths"`
		Target   string   `json:"target"`
		TargetID string   `json:"targetId"`
	}
	dec := json.NewDecoder(http.MaxBytesReader(w, r.Body, 64<<10))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&req); err != nil {
		writeBridgeJSON(w, http.StatusBadRequest, map[string]any{"error": "invalid dropped files payload"})
		return
	}
	ev := b.attachDroppedFileTokens(buildDesktopFilesDroppedEvent(req.Paths, req.Target, req.TargetID))
	writeBridgeJSON(w, http.StatusOK, ev)
}

func (b *desktopBridge) attachDroppedFileTokens(ev desktopFilesDroppedEvent) desktopFilesDroppedEvent {
	if len(ev.Items) == 0 {
		return ev
	}
	items := make([]desktopDroppedPathItem, len(ev.Items))
	copy(items, ev.Items)
	for i := range items {
		if items[i].IsDir || strings.TrimSpace(items[i].Path) == "" {
			continue
		}
		if tok := b.grantDroppedFile(items[i].Path, items[i].Name); tok != "" {
			items[i].ReadToken = tok
		}
	}
	ev.Items = items
	return ev
}

func (b *desktopBridge) grantDroppedFile(path, name string) string {
	var raw [24]byte
	if _, err := rand.Read(raw[:]); err != nil {
		return ""
	}
	tok := hex.EncodeToString(raw[:])
	now := time.Now()

	b.droppedMu.Lock()
	defer b.droppedMu.Unlock()
	if b.droppedTokens == nil {
		b.droppedTokens = make(map[string]droppedFileGrant)
	}
	for k, g := range b.droppedTokens {
		if now.After(g.expiresAt) {
			delete(b.droppedTokens, k)
		}
	}
	for len(b.droppedTokens) >= maxDroppedGrants {
		var oldestKey string
		var oldestExp time.Time
		for k, g := range b.droppedTokens {
			if oldestKey == "" || g.expiresAt.Before(oldestExp) {
				oldestKey = k
				oldestExp = g.expiresAt
			}
		}
		if oldestKey == "" {
			break
		}
		delete(b.droppedTokens, oldestKey)
	}
	b.droppedTokens[tok] = droppedFileGrant{
		path:      path,
		name:      name,
		expiresAt: now.Add(droppedFileGrantTTL),
	}
	return tok
}

func (b *desktopBridge) lookupDroppedFile(token string) (droppedFileGrant, bool) {
	b.droppedMu.Lock()
	defer b.droppedMu.Unlock()
	g, ok := b.droppedTokens[token]
	if !ok {
		return droppedFileGrant{}, false
	}
	if time.Now().After(g.expiresAt) {
		delete(b.droppedTokens, token)
		return droppedFileGrant{}, false
	}
	return g, true
}

func (b *desktopBridge) handleReadDroppedFile(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	if !b.authorized(r, false) {
		http.Error(w, "unauthorized", http.StatusUnauthorized)
		return
	}
	tok := strings.TrimSpace(strings.TrimPrefix(r.URL.Path, "/dropped-file/"))
	if tok == "" || strings.Contains(tok, "/") {
		http.Error(w, "not found", http.StatusNotFound)
		return
	}
	grant, ok := b.lookupDroppedFile(tok)
	if !ok {
		http.Error(w, "dropped file grant expired or unknown", http.StatusNotFound)
		return
	}
	f, err := os.Open(grant.path)
	if err != nil {
		http.Error(w, "failed to open dropped file", http.StatusNotFound)
		return
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil || !info.Mode().IsRegular() {
		http.Error(w, "dropped path is not a regular file", http.StatusBadRequest)
		return
	}

	ct := mime.TypeByExtension(strings.ToLower(filepath.Ext(grant.name)))
	if ct == "" {
		head := make([]byte, 512)
		n, _ := f.Read(head)
		_, _ = f.Seek(0, 0)
		if n > 0 {
			ct = http.DetectContentType(head[:n])
		}
	}
	if ct == "" {
		ct = "application/octet-stream"
	}
	w.Header().Set("Content-Type", ct)
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("Cache-Control", "no-store")
	http.ServeContent(w, r, grant.name, info.ModTime(), f)
}
