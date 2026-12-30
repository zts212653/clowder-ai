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
func themeUpload(w http.ResponseWriter, r *http.Request) ([]byte, map[string]string, error) {
	r.Body = http.MaxBytesReader(w, r.Body, plugins.ThemeUploadLimit+(64<<10))
	parts, err := r.MultipartReader()
	bad := errors.New("请选择单个 ZIP 主题包")
	if err != nil {
		return nil, nil, bad
	}
	var file []byte
	fields := map[string]string{}
	for {
		part, err := parts.NextRawPart()
		if err == io.EOF {
			break
		}
		if err != nil {
			return nil, nil, err
		}
		key := part.FormName()
		switch key {
		case "file":
			if file != nil || part.FileName() == "" {
				return nil, nil, bad
			}
			file, err = io.ReadAll(io.LimitReader(part, plugins.ThemeUploadLimit+1))
			if len(file) > plugins.ThemeUploadLimit {
				return nil, nil, plugins.ErrThemeSize
			}
		case "mode", "name":
			if _, ok := fields[key]; ok || part.FileName() != "" {
				return nil, nil, bad
			}
			var b []byte
			b, err = io.ReadAll(io.LimitReader(part, 1025))
			if len(b) > 1024 {
				return nil, nil, plugins.ErrThemeSize
			}
			fields[key] = string(b)
		default:
			return nil, nil, bad
		}
		if err != nil {
			return nil, nil, err
		}
	}
	if len(file) == 0 {
		return nil, nil, bad
	}
	return file, fields, nil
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
	if (r.Method == "PUT" || r.URL.Path == "/api/v1/themes/import") && match == "" {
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
		data, fields, e := themeUpload(w, r)
		if e != nil {
			themeError(w, e)
			return
		}
		read = r.URL.Path == "/api/v1/themes/inspect"
		if read {
			v, err = pm.InspectTheme(data)
		} else {
			v, err = pm.ImportTheme(data, match, fields["mode"], fields["name"])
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
