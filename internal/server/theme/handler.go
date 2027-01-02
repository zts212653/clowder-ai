package theme

import (
	"errors"
	"io"
	"mime"
	"net/http"
	"net/url"
	"strings"

	"github.com/meow-club/clowder-ai-air/internal/plugins"
	"github.com/meow-club/clowder-ai-air/internal/server/httpx"
)

// AccessPolicy checks whether an HTTP request is permitted to access local theme endpoints.
type AccessPolicy struct {
	IsLoopback      func(*http.Request) bool
	IsAllowedHost   func(host string) bool
	IsAllowedOrigin func(origin, host string) bool
}

// Handler serves local theme management endpoints with explicit narrow dependencies.
type Handler struct {
	plugins       func() *plugins.Manager
	access        AccessPolicy
	resolveSource func(r *http.Request, sourceURL string) ([]byte, int, error)
}

func NewHandler(pluginsFn func() *plugins.Manager, access AccessPolicy) *Handler {
	return &Handler{plugins: pluginsFn, access: access}
}

// SetSourceResolver wires internal work/attachment URL byte resolution for inspect-source and import-source.
func (h *Handler) SetSourceResolver(fn func(r *http.Request, sourceURL string) ([]byte, int, error)) {
	h.resolveSource = fn
}

func (h *Handler) allowAccess(r *http.Request) bool {
	if h.access.IsLoopback != nil && !h.access.IsLoopback(r) {
		return false
	}
	if h.access.IsAllowedHost != nil && !h.access.IsAllowedHost(r.Host) {
		return false
	}
	if origin := r.Header.Get("Origin"); origin != "" {
		u, err := url.Parse(origin)
		if err != nil || !strings.EqualFold(u.Host, r.Host) || (h.access.IsAllowedOrigin != nil && !h.access.IsAllowedOrigin(origin, r.Host)) {
			return false
		}
	}
	return r.Header.Get("Sec-Fetch-Site") != "cross-site"
}

// Buffer only known fields. Never let multipart spill files to disk.
func readUpload(w http.ResponseWriter, r *http.Request) (map[string][]byte, error) {
	r.Body = http.MaxBytesReader(w, r.Body, plugins.ThemeUploadLimit+(64<<10))
	parts, err := r.MultipartReader()
	bad := errors.New("请选择单个 ZIP 主题包")
	if err != nil {
		return nil, bad
	}
	fields := make(map[string][]byte)
	for {
		part, err := parts.NextRawPart()
		if err == io.EOF {
			break
		}
		if err != nil {
			return nil, err
		}
		key := part.FormName()
		if _, seen := fields[key]; seen || (key == "file") != (part.FileName() != "") {
			return nil, bad
		}
		var limit int64
		switch key {
		case "file":
			limit = plugins.ThemeUploadLimit
		case "mode", "name", "targetRevision":
			limit = 1024
		default:
			return nil, bad
		}
		fields[key], err = io.ReadAll(io.LimitReader(part, limit+1))
		if err != nil {
			return nil, err
		}
		if int64(len(fields[key])) > limit {
			return nil, plugins.ErrThemeSize
		}
	}
	if len(fields["file"]) == 0 {
		return nil, bad
	}
	return fields, nil
}

func writeThemeError(w http.ResponseWriter, err error) {
	code := http.StatusUnprocessableEntity
	var size *http.MaxBytesError
	switch {
	case errors.Is(err, plugins.ErrThemeChanged):
		code = http.StatusPreconditionFailed
	case errors.Is(err, plugins.ErrThemeConflict):
		code = http.StatusConflict
	case errors.Is(err, plugins.ErrThemeReadOnly):
		code = http.StatusForbidden
	case errors.Is(err, plugins.ErrThemeStore):
		code = http.StatusInternalServerError
	case errors.Is(err, plugins.ErrThemeSize), errors.As(err, &size):
		code = http.StatusRequestEntityTooLarge
	}
	httpx.WriteErr(w, code, err)
}

func (h *Handler) HandleTheme(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	if !h.allowAccess(r) {
		httpx.WriteErr(w, http.StatusForbidden, errors.New("仅限本机外观设置"))
		return
	}
	var pm *plugins.Manager
	if h.plugins != nil {
		pm = h.plugins()
	}
	if pm == nil {
		httpx.WriteErr(w, http.StatusServiceUnavailable, errors.New("plugin manager not initialized"))
		return
	}
	id := r.PathValue("id")
	match := r.Header.Get("If-Match")
	if (r.Method == "PUT" || r.Pattern == "POST /api/v1/themes/import") && match == "" {
		httpx.WriteErr(w, http.StatusPreconditionRequired, plugins.ErrThemeChanged)
		return
	}
	var v plugins.ThemePreview
	var err error
	var read bool
	switch r.Pattern {
	case "GET /api/v1/themes/capabilities":
		httpx.WriteJSON(w, http.StatusOK, map[string]int{"editor": 1, "maxUpload": plugins.ThemeUploadLimit})
		return
	case "GET /api/v1/themes/{id}/export":
		data, e := pm.ExportTheme(id)
		if e != nil {
			writeThemeError(w, e)
			return
		}
		w.Header().Set("Content-Type", "application/zip")
		w.Header().Set("X-Content-Type-Options", "nosniff")
		w.Header().Set("Content-Disposition", mime.FormatMediaType("attachment", map[string]string{"filename": id + ".zip"}))
		_, _ = w.Write(data)
		return
	case "GET /api/v1/themes/{id}/editor":
		read = true
		v, err = pm.ThemeEditor(id, r.URL.Query().Get("template") == "1")
	case "POST /api/v1/themes/import", "POST /api/v1/themes/inspect":
		fields, e := readUpload(w, r)
		if e != nil {
			writeThemeError(w, e)
			return
		}
		read = r.Pattern == "POST /api/v1/themes/inspect"
		if read {
			v, err = pm.InspectTheme(fields["file"])
		} else if string(fields["mode"]) == "update" {
			targetRev := strings.TrimSpace(string(fields["targetRevision"]))
			if targetRev == "" {
				httpx.WriteErr(w, http.StatusPreconditionRequired, plugins.ErrThemeChanged)
				return
			}
			v, err = pm.UpdateThemeFromZip(fields["file"], match, targetRev)
		} else {
			v, err = pm.ImportTheme(fields["file"], match, string(fields["mode"]), string(fields["name"]))
		}
	case "POST /api/v1/themes", "PUT /api/v1/themes/{id}":
		if mt, _, _ := mime.ParseMediaType(r.Header.Get("Content-Type")); mt != "application/json" {
			httpx.WriteErr(w, http.StatusUnsupportedMediaType, errors.New("需要 JSON 参数"))
			return
		}
		r.Body = http.MaxBytesReader(w, r.Body, 64<<10)
		var req plugins.ThemeChange
		if e := httpx.DecodeStrictJSONWithLimit(r, &req, 64<<10); e != nil {
			writeThemeError(w, e)
			return
		}
		v, err = pm.SaveTheme(id, match, req)
	default:
		http.NotFound(w, r)
		return
	}
	if err != nil {
		writeThemeError(w, err)
		return
	}
	w.Header().Set("ETag", v.Revision)
	if read {
		httpx.WriteJSON(w, http.StatusOK, v)
		return
	}
	list, rev := pm.ListSnapshot()
	status := http.StatusCreated
	if r.Method == "PUT" {
		status = http.StatusOK
	}
	httpx.WriteJSON(w, status, map[string]any{"id": v.Manifest.ID, "name": v.Manifest.Name, "etag": v.Revision, "plugins": list, "revision": rev})
}

type sourceRequest struct {
	SourceURL      string `json:"sourceUrl"`
	Mode           string `json:"mode,omitempty"`
	Name           string `json:"name,omitempty"`
	TargetRevision string `json:"targetRevision,omitempty"`
}

// HandleThemeSource inspects or imports a theme ZIP directly from a validated internal
// work version or attachment API URL (no browser re-upload or arbitrary filesystem access).
func (h *Handler) HandleThemeSource(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	isImport := r.Pattern == "POST /api/v1/themes/import-source"
	if isImport {
		if !h.allowAccess(r) {
			httpx.WriteErr(w, http.StatusForbidden, errors.New("仅限本机外观设置"))
			return
		}
	} else {
		if r.Header.Get("Sec-Fetch-Site") == "cross-site" {
			httpx.WriteErr(w, http.StatusForbidden, errors.New("禁止跨站请求"))
			return
		}
		if origin := r.Header.Get("Origin"); origin != "" && h.access.IsAllowedOrigin != nil && !h.access.IsAllowedOrigin(origin, r.Host) {
			httpx.WriteErr(w, http.StatusForbidden, errors.New("禁止跨源请求"))
			return
		}
	}
	var pm *plugins.Manager
	if h.plugins != nil {
		pm = h.plugins()
	}
	if pm == nil || h.resolveSource == nil {
		httpx.WriteErr(w, http.StatusServiceUnavailable, errors.New("theme source service unavailable"))
		return
	}
	match := r.Header.Get("If-Match")
	if isImport && match == "" {
		httpx.WriteErr(w, http.StatusPreconditionRequired, plugins.ErrThemeChanged)
		return
	}
	if mt, _, _ := mime.ParseMediaType(r.Header.Get("Content-Type")); mt != "application/json" {
		httpx.WriteErr(w, http.StatusUnsupportedMediaType, errors.New("需要 JSON 参数"))
		return
	}
	var req sourceRequest
	if err := httpx.DecodeStrictJSONWithLimit(r, &req, 16<<10); err != nil {
		writeThemeError(w, err)
		return
	}
	data, status, err := h.resolveSource(r, req.SourceURL)
	if err != nil {
		if status == 0 {
			status = http.StatusBadRequest
		}
		httpx.WriteErr(w, status, err)
		return
	}
	if !isImport {
		v, verr := pm.InspectTheme(data)
		if verr != nil {
			writeThemeError(w, verr)
			return
		}
		w.Header().Set("ETag", v.Revision)
		httpx.WriteJSON(w, http.StatusOK, v)
		return
	}
	var v plugins.ThemePreview
	var ierr error
	if req.Mode == "update" {
		if strings.TrimSpace(req.TargetRevision) == "" {
			httpx.WriteErr(w, http.StatusPreconditionRequired, plugins.ErrThemeChanged)
			return
		}
		v, ierr = pm.UpdateThemeFromZip(data, match, req.TargetRevision)
	} else {
		v, ierr = pm.ImportTheme(data, match, req.Mode, req.Name)
	}
	if ierr != nil {
		writeThemeError(w, ierr)
		return
	}
	w.Header().Set("ETag", v.Revision)
	list, rev := pm.ListSnapshot()
	statusCode := http.StatusCreated
	if req.Mode == "update" {
		statusCode = http.StatusOK
	}
	httpx.WriteJSON(w, statusCode, map[string]any{"id": v.Manifest.ID, "name": v.Manifest.Name, "etag": v.Revision, "plugins": list, "revision": rev})
}
