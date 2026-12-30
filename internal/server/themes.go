package server

import (
	"errors"
	"io"
	"mime"
	"net/http"
	"net/url"
	"strings"

	"github.com/meow-club/clowder-ai-air/internal/plugins"
)

func themeAccess(r *http.Request) bool {
	if !isLoopbackRequest(r) || !isAllowedLocalHost(r.Host) {
		return false
	}
	if origin := r.Header.Get("Origin"); origin != "" {
		u, err := url.Parse(origin)
		if err != nil || !strings.EqualFold(u.Host, r.Host) || !isAllowedRequestOrigin(origin, r.Host) {
			return false
		}
	}
	return r.Header.Get("Sec-Fetch-Site") != "cross-site"
}

// Buffer only known fields. Never let multipart spill files to disk.
func themeUpload(w http.ResponseWriter, r *http.Request) (map[string][]byte, error) {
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
		case "mode", "name":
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

func themeError(w http.ResponseWriter, err error) {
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
	writeErr(w, code, err)
}

func (s *Server) handleTheme(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	if !themeAccess(r) {
		writeErr(w, 403, errors.New("仅限本机外观设置"))
		return
	}
	pm := s.requirePlugins(w)
	if pm == nil {
		return
	}
	id := r.PathValue("id")
	match := r.Header.Get("If-Match")
	if (r.Method == "PUT" || r.Pattern == "POST /api/v1/themes/import") && match == "" {
		writeErr(w, 428, plugins.ErrThemeChanged)
		return
	}
	var v plugins.ThemePreview
	var err error
	var read bool
	switch r.Pattern {
	case "GET /api/v1/themes/capabilities":
		writeJSON(w, 200, map[string]int{"editor": 1, "maxUpload": plugins.ThemeUploadLimit})
		return
	case "GET /api/v1/themes/{id}/export":
		data, e := pm.ExportTheme(id)
		if e != nil {
			themeError(w, e)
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
		fields, e := themeUpload(w, r)
		if e != nil {
			themeError(w, e)
			return
		}
		read = r.Pattern == "POST /api/v1/themes/inspect"
		if read {
			v, err = pm.InspectTheme(fields["file"])
		} else {
			v, err = pm.ImportTheme(fields["file"], match, string(fields["mode"]), string(fields["name"]))
		}
	case "POST /api/v1/themes", "PUT /api/v1/themes/{id}":
		if mt, _, _ := mime.ParseMediaType(r.Header.Get("Content-Type")); mt != "application/json" {
			writeErr(w, 415, errors.New("需要 JSON 参数"))
			return
		}
		r.Body = http.MaxBytesReader(w, r.Body, 64<<10)
		var req plugins.ThemeChange
		if e := decodeStrictJSONWithLimit(r, &req, 64<<10); e != nil {
			themeError(w, e)
			return
		}
		v, err = pm.SaveTheme(id, match, req)
	default:
		http.NotFound(w, r)
		return
	}
	if err != nil {
		themeError(w, err)
		return
	}
	w.Header().Set("ETag", v.Revision)
	if read {
		writeJSON(w, 200, v)
		return
	}
	list, rev := pm.ListSnapshot()
	status := http.StatusCreated
	if r.Method == "PUT" {
		status = http.StatusOK
	}
	writeJSON(w, status, map[string]any{"id": v.Manifest.ID, "name": v.Manifest.Name, "etag": v.Revision, "plugins": list, "revision": rev})
}
