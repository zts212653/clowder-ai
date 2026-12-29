package server

import (
	"encoding/json"
	"errors"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"strings"

	"github.com/meow-club/clowder-ai-air/internal/opener"
	"github.com/meow-club/clowder-ai-air/internal/procutil"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

const maxPublishFromLocalJSONBytes = 64 << 10

type publishWorkFromLocalRequest struct {
	TopicID string `json:"topicId"`
	Path    string `json:"path"`
	Slug    string `json:"slug"`
	Title   string `json:"title"`
	Note    string `json:"note"`
	AgentID string `json:"agentId"`
	Silent  bool   `json:"silent"`
	Open    bool   `json:"open"`
}

// openValidatedLocalWorkFile validates that rawPath is an absolute, non-UNC/device regular file
// before opening it. Shared by POST /api/v1/works/from-local and MCP publish_artifact.
func openValidatedLocalWorkFile(rawPath string) (*os.File, string, int64, int, string, error) {
	if rawPath == "" {
		return nil, "", 0, http.StatusBadRequest, "invalid_path", errors.New("path is required")
	}
	if strings.ContainsRune(rawPath, 0) {
		return nil, "", 0, http.StatusBadRequest, "invalid_path", errors.New("invalid path")
	}
	if procutil.IsUNCOrDevicePath(rawPath) {
		return nil, "", 0, http.StatusForbidden, "permission_denied", procutil.ErrPathUNCOrDevice
	}
	if !filepath.IsAbs(rawPath) {
		return nil, "", 0, http.StatusBadRequest, "invalid_path", errors.New("file_path must be absolute")
	}
	resolved, err := procutil.EvalPath(rawPath)
	if err != nil {
		switch {
		case errors.Is(err, os.ErrNotExist):
			return nil, "", 0, http.StatusNotFound, "not_found", errors.New("source file not found")
		case errors.Is(err, os.ErrPermission):
			return nil, "", 0, http.StatusForbidden, "permission_denied", errors.New("permission denied")
		default:
			return nil, "", 0, http.StatusBadRequest, "invalid_path", err
		}
	}
	if procutil.IsUNCOrDevicePath(resolved) {
		return nil, "", 0, http.StatusForbidden, "permission_denied", procutil.ErrPathUNCOrDevice
	}
	info, err := os.Stat(resolved)
	if err != nil {
		switch {
		case errors.Is(err, os.ErrNotExist):
			return nil, "", 0, http.StatusNotFound, "not_found", errors.New("source file not found")
		case errors.Is(err, os.ErrPermission):
			return nil, "", 0, http.StatusForbidden, "permission_denied", errors.New("permission denied")
		default:
			return nil, "", 0, http.StatusBadRequest, "invalid_path", err
		}
	}
	if !info.Mode().IsRegular() {
		return nil, "", 0, http.StatusBadRequest, "invalid_path", errors.New("file_path must point to a regular file")
	}
	f, err := os.Open(resolved)
	if err != nil {
		switch {
		case errors.Is(err, os.ErrNotExist):
			return nil, "", 0, http.StatusNotFound, "not_found", errors.New("source file not found")
		case errors.Is(err, os.ErrPermission):
			return nil, "", 0, http.StatusForbidden, "permission_denied", errors.New("permission denied")
		default:
			return nil, "", 0, http.StatusInternalServerError, "open_failed", errors.New("failed to open source file")
		}
	}
	return f, resolved, info.Size(), 0, "", nil
}

func (s *Server) resolveLocalWorkDisplayName(topicID, resolved string) string {
	name := filepath.Base(resolved)
	if topicID == "" || s.engine == nil {
		return name
	}
	if adir, aErr := s.engine.TopicAttachmentsDir(topicID); aErr == nil && adir != "" {
		if adirEval, eErr := procutil.EvalPath(adir); eErr == nil && isPathWithin(resolved, adirEval) {
			if _, orig, ok := strings.Cut(name, "__"); ok && orig != "" {
				return orig
			}
		}
	}
	return name
}

func classifyPublishWorkErrorCode(status int) (int, string) {
	switch status {
	case http.StatusInsufficientStorage:
		return status, "insufficient_storage"
	case http.StatusRequestEntityTooLarge:
		return status, "file_too_large"
	case http.StatusForbidden:
		return status, "permission_denied"
	case http.StatusNotFound:
		return status, "not_found"
	default:
		return status, "publish_failed"
	}
}

// handlePublishWorkFromLocal streams a validated local regular file straight into publishWork
// without buffering the entire file in browser memory or writing an extra multipart temp copy.
func (s *Server) handlePublishWorkFromLocal(w http.ResponseWriter, r *http.Request) {
	if !localStorageRequest(r) {
		writeJSON(w, http.StatusForbidden, map[string]any{
			"error": "from-local work publishing is only available on localhost",
			"code":  "permission_denied",
		})
		return
	}
	if s.engine == nil {
		writeErr(w, http.StatusServiceUnavailable, errors.New("work storage unavailable"))
		return
	}
	worksRoot, err := s.engine.WorksRootDir()
	if err != nil {
		writeErr(w, http.StatusServiceUnavailable, err)
		return
	}
	var req publishWorkFromLocalRequest
	if err := decodeStrictJSONWithLimit(r, &req, maxPublishFromLocalJSONBytes); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{
			"error": err.Error(),
			"code":  "invalid_request",
		})
		return
	}
	f, resolved, size, status, code, err := openValidatedLocalWorkFile(strings.TrimSpace(req.Path))
	if err != nil {
		writeErrWithFields(w, status, err, map[string]any{"code": code})
		return
	}
	defer f.Close()

	topicID := strings.TrimSpace(req.TopicID)
	result, pubStatus, pubErr := s.publishWork(r.Context(), workPublishInput{
		Root:       worksRoot,
		File:       f,
		FileName:   s.resolveLocalWorkDisplayName(topicID, resolved),
		Size:       size,
		TopicID:    topicID,
		AgentID:    strings.TrimSpace(req.AgentID),
		Slug:       strings.TrimSpace(req.Slug),
		Title:      strings.TrimSpace(req.Title),
		Note:       strings.TrimSpace(req.Note),
		SourcePath: resolved,
		Silent:     req.Silent,
		Open:       req.Open,
	})
	if pubErr != nil {
		finalStatus, errCode := classifyPublishWorkErrorCode(pubStatus)
		writeErrWithFields(w, finalStatus, pubErr, map[string]any{"code": errCode})
		return
	}
	writeWorkPublication(w, r, result)
}

func isValidLocalWorkSourcePath(p string) bool {
	return p != "" && !strings.ContainsRune(p, 0) && !procutil.IsUNCOrDevicePath(p) && filepath.IsAbs(p) && !opener.HasNTFSADS(p)
}

func inspectWorkSourceStatus(rawPath string, cache map[string]string) string {
	p := strings.TrimSpace(rawPath)
	if !isValidLocalWorkSourcePath(p) {
		return ""
	}
	if status, ok := cache[p]; ok {
		return status
	}
	status := "missing"
	if _, err := os.Stat(p); err == nil {
		status = "present"
	}
	if cache != nil {
		cache[p] = status
	}
	return status
}

func decorateWorkVersionSource(v *store.WorkVersion, exposeSource bool, cache map[string]string) {
	if v == nil {
		return
	}
	if !exposeSource {
		v.SourcePath, v.SourceStatus = "", ""
		return
	}
	v.SourceStatus = inspectWorkSourceStatus(v.SourcePath, cache)
}

func decorateWorkSource(w *store.Work, exposeSource bool, cache map[string]string) {
	if w == nil {
		return
	}
	decorateWorkVersionSource(w.Latest, exposeSource, cache)
	for i := range w.Versions {
		decorateWorkVersionSource(&w.Versions[i], exposeSource, cache)
	}
}

func cloneWorkWithoutSource(w store.Work) store.Work {
	if w.Latest != nil {
		v := *w.Latest
		w.Latest = &v
	}
	if len(w.Versions) > 0 {
		w.Versions = slices.Clone(w.Versions)
	}
	decorateWorkSource(&w, false, nil)
	return w
}

func rawSSEBytes(data any) ([]byte, bool) {
	switch raw := data.(type) {
	case json.RawMessage:
		return raw, true
	case []byte:
		return raw, true
	}
	return nil, false
}

func sanitizeWorkSSEData(eventType string, data any) any {
	switch eventType {
	case "work_published", "work_updated":
		if w, ok := data.(store.Work); ok {
			return cloneWorkWithoutSource(w)
		}
		if raw, ok := rawSSEBytes(data); ok {
			var w store.Work
			if json.Unmarshal(raw, &w) == nil {
				return cloneWorkWithoutSource(w)
			}
		}
	case "work_open":
		if ev, ok := data.(workOpenEvent); ok {
			ev.Work = cloneWorkWithoutSource(ev.Work)
			return ev
		}
		if raw, ok := rawSSEBytes(data); ok {
			var ev workOpenEvent
			if json.Unmarshal(raw, &ev) == nil {
				ev.Work = cloneWorkWithoutSource(ev.Work)
				return ev
			}
		}
	}
	return data
}

func sanitizeUploadedSourcePath(r *http.Request) string {
	if !isOwnerControlRequest(r) {
		return ""
	}
	p := strings.TrimSpace(r.FormValue("sourcePath"))
	if !isValidLocalWorkSourcePath(p) {
		return ""
	}
	return p
}

func writeWorkPublication(w http.ResponseWriter, r *http.Request, pub workPublication) {
	if !isOwnerControlRequest(r) {
		pub.Work = cloneWorkWithoutSource(pub.Work)
		pub.Version.SourcePath, pub.Version.SourceStatus = "", ""
	}
	writeJSON(w, http.StatusCreated, pub)
}

func (s *Server) handleRevealWorkSource(w http.ResponseWriter, r *http.Request) {
	if !isLoopbackRequest(r) {
		writeErr(w, http.StatusForbidden, errors.New("local file manager actions are only available on localhost"))
		return
	}
	_, ver, status, err := s.resolveWorkVersion(r)
	if err != nil {
		writeErr(w, status, err)
		return
	}
	rawPath := strings.TrimSpace(ver.SourcePath)
	if rawPath == "" {
		writeErrWithFields(w, http.StatusNotFound, errors.New("work version has no recorded source path"), map[string]any{"code": "no_source_path"})
		return
	}
	if !isValidLocalWorkSourcePath(rawPath) {
		writeErrWithFields(w, http.StatusForbidden, errors.New("permission denied"), map[string]any{"code": "permission_denied"})
		return
	}
	clean := filepath.Clean(rawPath)
	if _, err := os.Stat(clean); err != nil {
		if errors.Is(err, os.ErrPermission) {
			writeErrWithFields(w, http.StatusForbidden, errors.New("permission denied"), map[string]any{"code": "permission_denied"})
			return
		}
		writeErrWithFields(w, http.StatusNotFound, errors.New("source file not found"), map[string]any{"code": "not_found"})
		return
	}
	s.writeRevealLocalFile(w, clean)
}
