package main

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"mime"
	"net/http"
	"net/url"
	"os"
	stdpath "path"
	"path/filepath"
	"strings"
	"sync"
	"time"
	"unicode"

	"github.com/meow-club/clowder-ai-air/internal/opener"
	"github.com/meow-club/clowder-ai-air/internal/procutil"
	"github.com/wailsapp/wails/v3/pkg/application"
)

const (
	maxDesktopDownloadBytes   = 256 << 20 // 256 MiB safety cap per save
	maxRevealTokenEntries     = 64
	desktopDownloadHTTPExpiry = 5 * time.Minute
)

var (
	errInvalidDownloadRequest = errors.New("invalid download request")
	errDownloadDialogBusy     = errors.New("another save dialog is already open")
	errDownloadTooLarge       = errors.New("file exceeds maximum desktop download size")
	errRevealTokenNotFound    = errors.New("reveal token not found or expired")
)

type desktopDownloadSaveResult struct {
	Saved       bool   `json:"saved,omitempty"`
	Cancelled   bool   `json:"cancelled,omitempty"`
	Path        string `json:"path,omitempty"`
	FileName    string `json:"fileName,omitempty"`
	Bytes       int64  `json:"bytes,omitempty"`
	RevealToken string `json:"revealToken,omitempty"`
}

type desktopDownloadHandler interface {
	SaveFromBackend(ctx context.Context, rawPath, suggestedName string) (desktopDownloadSaveResult, int, error)
	SaveFromReader(ctx context.Context, r io.Reader, suggestedName string) (desktopDownloadSaveResult, int, error)
	Reveal(token string) (string, int, error)
}

func (b *desktopBridge) SetDownloadHandler(h desktopDownloadHandler) {
	b.downloadMu.Lock()
	b.downloadCtrl = h
	b.downloadMu.Unlock()
}

func (b *desktopBridge) getDownloadHandler() desktopDownloadHandler {
	b.downloadMu.RLock()
	h := b.downloadCtrl
	b.downloadMu.RUnlock()
	return h
}

func (b *desktopBridge) registerDownloadRoutes(mux *http.ServeMux) {
	mux.HandleFunc("/download/save", b.handleDownloadSave)
	mux.HandleFunc("/download/reveal", b.handleDownloadReveal)
}

func (b *desktopBridge) handleDownloadSave(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	if !b.authorized(r, false) {
		http.Error(w, "unauthorized", http.StatusUnauthorized)
		return
	}
	h := b.getDownloadHandler()
	if h == nil {
		writeBridgeJSON(w, http.StatusServiceUnavailable, map[string]any{"error": "desktop download unavailable"})
		return
	}

	mediaType, _, _ := mime.ParseMediaType(r.Header.Get("Content-Type"))
	if mediaType == "application/json" {
		var req struct {
			Path     string `json:"path"`
			FileName string `json:"fileName"`
		}
		dec := json.NewDecoder(http.MaxBytesReader(w, r.Body, 16<<10))
		dec.DisallowUnknownFields()
		if err := dec.Decode(&req); err != nil {
			writeBridgeJSON(w, http.StatusBadRequest, map[string]any{"error": "invalid download payload"})
			return
		}
		res, code, err := h.SaveFromBackend(r.Context(), req.Path, req.FileName)
		if err != nil {
			writeBridgeJSON(w, code, map[string]any{"error": err.Error()})
			return
		}
		writeBridgeJSON(w, code, res)
		return
	}

	name := strings.TrimSpace(r.URL.Query().Get("name"))
	res, code, err := h.SaveFromReader(r.Context(), r.Body, name)
	if err != nil {
		writeBridgeJSON(w, code, map[string]any{"error": err.Error()})
		return
	}
	writeBridgeJSON(w, code, res)
}

func (b *desktopBridge) handleDownloadReveal(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	if !b.authorized(r, false) {
		http.Error(w, "unauthorized", http.StatusUnauthorized)
		return
	}
	h := b.getDownloadHandler()
	if h == nil {
		writeBridgeJSON(w, http.StatusServiceUnavailable, map[string]any{"error": "desktop download unavailable"})
		return
	}
	var req struct {
		Token string `json:"token"`
	}
	dec := json.NewDecoder(http.MaxBytesReader(w, r.Body, 4<<10))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&req); err != nil {
		writeBridgeJSON(w, http.StatusBadRequest, map[string]any{"error": "invalid reveal payload"})
		return
	}
	savedPath, code, err := h.Reveal(req.Token)
	if err != nil {
		writeBridgeJSON(w, code, map[string]any{"error": err.Error()})
		return
	}
	writeBridgeJSON(w, code, map[string]any{"ok": true, "path": savedPath})
}

type wailsDownloadController struct {
	app        *application.App
	mainWin    *application.WebviewWindow
	backendURL func() string
	defaultDir func() string
	pickSave   func(suggestedName, initialDir string) (path string, cancelled bool, err error)
	revealPath func(absPath string) error
	httpClient *http.Client
	maxBytes   int64

	dialogMu sync.Mutex

	revealMu    sync.Mutex
	revealMap   map[string]string
	revealOrder []string
}

func newWailsDownloadController(
	app *application.App,
	mainWin *application.WebviewWindow,
	backendURL func() string,
) *wailsDownloadController {
	c := &wailsDownloadController{
		app:        app,
		mainWin:    mainWin,
		backendURL: backendURL,
		defaultDir: defaultDesktopDownloadsDir,
		revealPath: opener.RevealPath,
		maxBytes:   maxDesktopDownloadBytes,
		revealMap:  make(map[string]string),
	}
	c.httpClient = &http.Client{
		Timeout: desktopDownloadHTTPExpiry,
		CheckRedirect: func(req *http.Request, via []*http.Request) error {
			if len(via) >= 3 {
				return errors.New("too many redirects")
			}
			if len(via) > 0 && !sameOriginURL(req.URL, via[0].URL) {
				return errors.New("cross-origin redirect blocked")
			}
			return nil
		},
	}
	c.pickSave = c.promptWailsSaveDialog
	return c
}

func sameOriginURL(a, b *url.URL) bool {
	if a == nil || b == nil {
		return false
	}
	return strings.EqualFold(a.Scheme, b.Scheme) && strings.EqualFold(a.Host, b.Host)
}

func isDialogCancelledErr(err error) bool {
	if err == nil {
		return false
	}
	msg := strings.ToLower(strings.TrimSpace(err.Error()))
	return strings.Contains(msg, "cancelled by user") || strings.Contains(msg, "canceled by user")
}

func (c *wailsDownloadController) promptWailsSaveDialog(suggestedName, initialDir string) (string, bool, error) {
	if c.app == nil {
		return "", false, errors.New("desktop application unavailable")
	}
	dlg := c.app.Dialog.SaveFile()
	dlg.SetFilename(suggestedName)
	dlg.CanCreateDirectories(true)
	dlg.AllowsOtherFileTypes(true)
	if initialDir != "" {
		dlg.SetDirectory(initialDir)
	}
	if c.mainWin != nil {
		dlg.AttachToWindow(c.mainWin)
	}
	chosen, err := dlg.PromptForSingleSelection()
	if err != nil {
		if isDialogCancelledErr(err) {
			return "", true, nil
		}
		return "", false, err
	}
	chosen = strings.TrimSpace(chosen)
	if chosen == "" {
		return "", true, nil
	}
	return chosen, false, nil
}

func (c *wailsDownloadController) pickPath(suggestedName string) (string, bool, int, error) {
	if !c.dialogMu.TryLock() {
		return "", false, http.StatusConflict, errDownloadDialogBusy
	}
	defer c.dialogMu.Unlock()

	initialDir := ""
	if c.defaultDir != nil {
		initialDir = strings.TrimSpace(c.defaultDir())
	}
	cleanName := sanitizeDownloadFileName(suggestedName, "download")
	chosen, cancelled, err := c.pickSave(cleanName, initialDir)
	if err != nil {
		return "", false, http.StatusInternalServerError, fmt.Errorf("open save dialog: %w", err)
	}
	if cancelled || strings.TrimSpace(chosen) == "" {
		return "", true, http.StatusOK, nil
	}
	return filepath.Clean(chosen), false, http.StatusOK, nil
}

func validateBackendDownloadPath(rawPath string) (string, error) {
	trimmed := strings.TrimSpace(rawPath)
	if trimmed == "" || len(trimmed) > 4096 || strings.IndexFunc(trimmed, unicode.IsControl) >= 0 {
		return "", fmt.Errorf("%w: invalid download path", errInvalidDownloadRequest)
	}
	if !strings.HasPrefix(trimmed, "/") || strings.HasPrefix(trimmed, "//") || strings.HasPrefix(trimmed, `/\`) {
		return "", fmt.Errorf("%w: download path must be same-origin relative", errInvalidDownloadRequest)
	}
	u, err := url.Parse(trimmed)
	if err != nil || u.Scheme != "" || u.Host != "" {
		return "", fmt.Errorf("%w: malformed download path", errInvalidDownloadRequest)
	}
	cleanPath := stdpath.Clean(u.Path)
	if !strings.HasPrefix(cleanPath, "/api/v1/") {
		return "", fmt.Errorf("%w: download path must target /api/v1/", errInvalidDownloadRequest)
	}
	return u.RequestURI(), nil
}

func (c *wailsDownloadController) buildBackendURL(relPath string) (string, error) {
	if c.backendURL == nil {
		return "", errors.New("backend URL unavailable")
	}
	base := strings.TrimSpace(c.backendURL())
	if base == "" {
		return "", errors.New("backend URL unavailable")
	}
	u, err := url.Parse(base)
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" {
		return "", errors.New("invalid backend URL")
	}
	rel, err := url.Parse(relPath)
	if err != nil {
		return "", err
	}
	resolved := u.ResolveReference(rel)
	if !sameOriginURL(u, resolved) {
		return "", fmt.Errorf("%w: cross-origin download rejected", errInvalidDownloadRequest)
	}
	return resolved.String(), nil
}

func (c *wailsDownloadController) SaveFromBackend(ctx context.Context, rawPath, suggestedName string) (desktopDownloadSaveResult, int, error) {
	relPath, err := validateBackendDownloadPath(rawPath)
	if err != nil {
		return desktopDownloadSaveResult{}, http.StatusBadRequest, err
	}
	fullURL, err := c.buildBackendURL(relPath)
	if err != nil {
		return desktopDownloadSaveResult{}, http.StatusServiceUnavailable, err
	}

	explicitName := sanitizeExplicitFileName(suggestedName)
	if explicitName != "" {
		destPath, cancelled, code, pickErr := c.pickPath(explicitName)
		if pickErr != nil || cancelled {
			return desktopDownloadSaveResult{Cancelled: cancelled}, code, pickErr
		}
		resp, statusCode, fetchErr := c.fetchBackend(ctx, fullURL)
		if fetchErr != nil {
			return desktopDownloadSaveResult{}, statusCode, fetchErr
		}
		defer resp.Body.Close()
		written, writeCode, writeErr := writeStreamAtomic(destPath, resp.Body, c.effectiveMaxBytes())
		if writeErr != nil {
			return desktopDownloadSaveResult{}, writeCode, writeErr
		}
		return c.buildSavedResult(destPath, written), http.StatusOK, nil
	}

	// No explicit filename (e.g. CSV export whose timestamped name comes from Content-Disposition):
	// fetch first to learn the authoritative filename, stage safely to a temp file, then prompt.
	resp, statusCode, fetchErr := c.fetchBackend(ctx, fullURL)
	if fetchErr != nil {
		return desktopDownloadSaveResult{}, statusCode, fetchErr
	}
	defer resp.Body.Close()

	inferredName := filenameFromContentDisposition(resp.Header.Get("Content-Disposition"))
	if inferredName == "" {
		inferredName = filenameFromRequestPath(relPath)
	}
	return c.stagePromptAndMove(resp.Body, inferredName)
}

func (c *wailsDownloadController) SaveFromReader(_ context.Context, r io.Reader, suggestedName string) (desktopDownloadSaveResult, int, error) {
	if r == nil {
		return desktopDownloadSaveResult{}, http.StatusBadRequest, fmt.Errorf("%w: empty body", errInvalidDownloadRequest)
	}
	return c.stagePromptAndMove(r, suggestedName)
}

func (c *wailsDownloadController) stagePromptAndMove(r io.Reader, suggestedName string) (desktopDownloadSaveResult, int, error) {
	stageFile, err := os.CreateTemp("", ".clowder-dl-stage-*")
	if err != nil {
		return desktopDownloadSaveResult{}, http.StatusInternalServerError, fmt.Errorf("create staging file: %w", err)
	}
	stagePath := stageFile.Name()
	defer func() { _ = procutil.Remove(stagePath) }()

	written, copyCode, copyErr := copyBounded(stageFile, r, c.effectiveMaxBytes())
	closeErr := stageFile.Close()
	if copyErr != nil {
		return desktopDownloadSaveResult{}, copyCode, copyErr
	}
	if closeErr != nil {
		return desktopDownloadSaveResult{}, http.StatusInternalServerError, fmt.Errorf("close staging file: %w", closeErr)
	}

	destPath, cancelled, code, pickErr := c.pickPath(suggestedName)
	if pickErr != nil || cancelled {
		return desktopDownloadSaveResult{Cancelled: cancelled}, code, pickErr
	}
	if err := moveOrCopyFileAtomic(stagePath, destPath, c.effectiveMaxBytes()); err != nil {
		return desktopDownloadSaveResult{}, http.StatusInternalServerError, err
	}
	return c.buildSavedResult(destPath, written), http.StatusOK, nil
}

func (c *wailsDownloadController) fetchBackend(ctx context.Context, fullURL string) (*http.Response, int, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, fullURL, nil)
	if err != nil {
		return nil, http.StatusBadRequest, fmt.Errorf("build download request: %w", err)
	}
	client := c.httpClient
	if client == nil {
		client = http.DefaultClient
	}
	resp, err := client.Do(req)
	if err != nil {
		return nil, http.StatusBadGateway, fmt.Errorf("download failed: %w", err)
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		msg := extractBackendErrorMessage(resp.Body, resp.StatusCode)
		_ = resp.Body.Close()
		status := resp.StatusCode
		if status < 400 || status >= 600 {
			status = http.StatusBadGateway
		}
		return nil, status, errors.New(msg)
	}
	return resp, http.StatusOK, nil
}

func extractBackendErrorMessage(body io.Reader, statusCode int) string {
	raw, _ := io.ReadAll(io.LimitReader(body, 4096))
	trimmed := strings.TrimSpace(string(raw))
	if trimmed != "" {
		var payload struct {
			Error string `json:"error"`
		}
		if json.Unmarshal([]byte(trimmed), &payload) == nil && strings.TrimSpace(payload.Error) != "" {
			return strings.TrimSpace(payload.Error)
		}
		if !strings.HasPrefix(trimmed, "<") && len(trimmed) <= 200 {
			return trimmed
		}
	}
	return fmt.Sprintf("download failed (HTTP %d)", statusCode)
}

func (c *wailsDownloadController) effectiveMaxBytes() int64 {
	if c.maxBytes > 0 {
		return c.maxBytes
	}
	return maxDesktopDownloadBytes
}

func (c *wailsDownloadController) buildSavedResult(destPath string, written int64) desktopDownloadSaveResult {
	token := c.registerRevealToken(destPath)
	return desktopDownloadSaveResult{
		Saved:       true,
		Path:        destPath,
		FileName:    filepath.Base(destPath),
		Bytes:       written,
		RevealToken: token,
	}
}

func (c *wailsDownloadController) registerRevealToken(absPath string) string {
	var raw [16]byte
	if _, err := rand.Read(raw[:]); err != nil {
		return ""
	}
	token := hex.EncodeToString(raw[:])
	c.revealMu.Lock()
	if c.revealMap == nil {
		c.revealMap = make(map[string]string)
	}
	c.revealMap[token] = absPath
	c.revealOrder = append(c.revealOrder, token)
	for len(c.revealOrder) > maxRevealTokenEntries {
		oldest := c.revealOrder[0]
		c.revealOrder = c.revealOrder[1:]
		delete(c.revealMap, oldest)
	}
	c.revealMu.Unlock()
	return token
}

func (c *wailsDownloadController) Reveal(token string) (string, int, error) {
	token = strings.TrimSpace(token)
	if token == "" {
		return "", http.StatusBadRequest, fmt.Errorf("%w: token is required", errInvalidDownloadRequest)
	}
	c.revealMu.Lock()
	savedPath, ok := c.revealMap[token]
	c.revealMu.Unlock()
	if !ok || savedPath == "" {
		return "", http.StatusNotFound, errRevealTokenNotFound
	}
	revealFn := c.revealPath
	if revealFn == nil {
		revealFn = opener.RevealPath
	}
	if err := revealFn(savedPath); err != nil {
		return "", http.StatusInternalServerError, err
	}
	return savedPath, http.StatusOK, nil
}

func copyBounded(dst io.Writer, src io.Reader, limit int64) (int64, int, error) {
	n, err := io.Copy(dst, io.LimitReader(src, limit+1))
	if err != nil {
		return n, http.StatusBadGateway, fmt.Errorf("read download stream: %w", err)
	}
	if n > limit {
		return n, http.StatusRequestEntityTooLarge, errDownloadTooLarge
	}
	return n, http.StatusOK, nil
}

func validateDestFilePath(destPath string) error {
	clean := filepath.Clean(strings.TrimSpace(destPath))
	if clean == "" || !filepath.IsAbs(clean) {
		return fmt.Errorf("invalid destination path")
	}
	if info, err := os.Stat(clean); err == nil && info.IsDir() {
		return fmt.Errorf("destination is a directory")
	}
	return nil
}

func writeStreamAtomic(destPath string, src io.Reader, limit int64) (int64, int, error) {
	if err := validateDestFilePath(destPath); err != nil {
		return 0, http.StatusBadRequest, err
	}
	dir := filepath.Dir(destPath)
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return 0, http.StatusInternalServerError, fmt.Errorf("create destination directory: %w", err)
	}
	tmp, err := os.CreateTemp(dir, ".clowder-dl-*.tmp")
	if err != nil {
		return 0, http.StatusInternalServerError, fmt.Errorf("create temporary file: %w", err)
	}
	tmpPath := tmp.Name()
	cleanup := true
	defer func() {
		if cleanup {
			_ = procutil.Remove(tmpPath)
		}
	}()

	written, code, copyErr := copyBounded(tmp, src, limit)
	if copyErr != nil {
		_ = tmp.Close()
		return 0, code, copyErr
	}
	if err := tmp.Chmod(0o644); err != nil {
		// Non-fatal on filesystems without POSIX chmod semantics.
		_ = err
	}
	if err := tmp.Sync(); err != nil {
		_ = tmp.Close()
		return 0, http.StatusInternalServerError, fmt.Errorf("sync destination file: %w", err)
	}
	if err := tmp.Close(); err != nil {
		return 0, http.StatusInternalServerError, fmt.Errorf("close destination file: %w", err)
	}
	if err := procutil.RenameWithRetry(tmpPath, destPath); err != nil {
		return 0, http.StatusInternalServerError, fmt.Errorf("finalize destination file: %w", err)
	}
	cleanup = false
	return written, http.StatusOK, nil
}

func moveOrCopyFileAtomic(stagePath, destPath string, limit int64) error {
	if err := validateDestFilePath(destPath); err != nil {
		return err
	}
	dir := filepath.Dir(destPath)
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return fmt.Errorf("create destination directory: %w", err)
	}
	_ = os.Chmod(stagePath, 0o644)
	if err := procutil.RenameWithRetry(stagePath, destPath); err == nil {
		return nil
	}
	// Cross-device/volume fallback: stream copy into destination dir and atomically rename.
	src, err := os.Open(stagePath)
	if err != nil {
		return fmt.Errorf("reopen staged download: %w", err)
	}
	defer src.Close()
	_, _, writeErr := writeStreamAtomic(destPath, src, limit)
	return writeErr
}

func filenameFromContentDisposition(header string) string {
	header = strings.TrimSpace(header)
	if header == "" {
		return ""
	}
	_, params, err := mime.ParseMediaType(header)
	if err != nil {
		return ""
	}
	return sanitizeExplicitFileName(params["filename"])
}

func filenameFromRequestPath(relPath string) string {
	u, err := url.Parse(relPath)
	if err != nil {
		return ""
	}
	if qp := strings.TrimSpace(u.Query().Get("path")); qp != "" {
		normalized := strings.ReplaceAll(qp, `\`, "/")
		if base := sanitizeExplicitFileName(stdpath.Base(normalized)); base != "" {
			return base
		}
	}
	base := stdpath.Base(u.Path)
	if base == "" || base == "." || base == "/" || base == "raw" || base == "file" {
		return ""
	}
	return sanitizeExplicitFileName(base)
}

func sanitizeExplicitFileName(raw string) string {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return ""
	}
	normalized := strings.ReplaceAll(trimmed, `\`, "/")
	base := stdpath.Base(normalized)
	if base == "." || base == ".." || base == "/" {
		return ""
	}
	var b strings.Builder
	for _, r := range base {
		if unicode.IsControl(r) || r == '/' || r == '\\' || r == ':' || r == '*' || r == '?' || r == '"' || r == '<' || r == '>' || r == '|' {
			b.WriteByte('_')
			continue
		}
		b.WriteRune(r)
	}
	cleaned := strings.TrimRight(strings.TrimSpace(b.String()), ". ")
	if cleaned == "" || cleaned == "." || cleaned == ".." {
		return ""
	}
	if isWindowsReservedDeviceName(cleaned) {
		cleaned = "_" + cleaned
	}
	if len([]rune(cleaned)) > 160 {
		ext := stdpath.Ext(cleaned)
		stem := strings.TrimSuffix(cleaned, ext)
		extRunes := []rune(ext)
		stemRunes := []rune(stem)
		if len(extRunes) < 24 && len(stemRunes) > 160-len(extRunes) {
			cleaned = string(stemRunes[:160-len(extRunes)]) + ext
		} else {
			cleaned = string([]rune(cleaned)[:160])
		}
	}
	return cleaned
}

func sanitizeDownloadFileName(raw, fallback string) string {
	if clean := sanitizeExplicitFileName(raw); clean != "" {
		return clean
	}
	if clean := sanitizeExplicitFileName(fallback); clean != "" {
		return clean
	}
	return "download"
}

func isWindowsReservedDeviceName(name string) bool {
	stem := name
	if dot := strings.IndexByte(stem, '.'); dot >= 0 {
		stem = stem[:dot]
	}
	switch strings.ToUpper(strings.TrimSpace(stem)) {
	case "CON", "PRN", "AUX", "NUL",
		"COM1", "COM2", "COM3", "COM4", "COM5", "COM6", "COM7", "COM8", "COM9",
		"LPT1", "LPT2", "LPT3", "LPT4", "LPT5", "LPT6", "LPT7", "LPT8", "LPT9":
		return true
	default:
		return false
	}
}
