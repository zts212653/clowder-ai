package server

import (
	"errors"
	"net/http"
	"os"
	"path/filepath"
	"strings"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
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
func openValidatedLocalWorkFile(rawPath string) (*os.File, string, int, string, error) {
	if rawPath == "" {
		return nil, "", http.StatusBadRequest, "invalid_path", errors.New("path is required")
	}
	if strings.ContainsRune(rawPath, 0) {
		return nil, "", http.StatusBadRequest, "invalid_path", errors.New("invalid path")
	}
	if procutil.IsUNCOrDevicePath(rawPath) {
		return nil, "", http.StatusForbidden, "permission_denied", procutil.ErrPathUNCOrDevice
	}
	if !filepath.IsAbs(rawPath) {
		return nil, "", http.StatusBadRequest, "invalid_path", errors.New("file_path must be absolute")
	}
	resolved, err := procutil.EvalPath(rawPath)
	if err != nil {
		switch {
		case errors.Is(err, os.ErrNotExist):
			return nil, "", http.StatusNotFound, "not_found", errors.New("source file not found")
		case errors.Is(err, os.ErrPermission):
			return nil, "", http.StatusForbidden, "permission_denied", errors.New("permission denied")
		default:
			return nil, "", http.StatusBadRequest, "invalid_path", err
		}
	}
	if procutil.IsUNCOrDevicePath(resolved) {
		return nil, "", http.StatusForbidden, "permission_denied", procutil.ErrPathUNCOrDevice
	}
	info, err := os.Stat(resolved)
	if err != nil {
		switch {
		case errors.Is(err, os.ErrNotExist):
			return nil, "", http.StatusNotFound, "not_found", errors.New("source file not found")
		case errors.Is(err, os.ErrPermission):
			return nil, "", http.StatusForbidden, "permission_denied", errors.New("permission denied")
		default:
			return nil, "", http.StatusBadRequest, "invalid_path", err
		}
	}
	if !info.Mode().IsRegular() {
		return nil, "", http.StatusBadRequest, "invalid_path", errors.New("file_path must point to a regular file")
	}
	f, err := os.Open(resolved)
	if err != nil {
		switch {
		case errors.Is(err, os.ErrNotExist):
			return nil, "", http.StatusNotFound, "not_found", errors.New("source file not found")
		case errors.Is(err, os.ErrPermission):
			return nil, "", http.StatusForbidden, "permission_denied", errors.New("permission denied")
		default:
			return nil, "", http.StatusInternalServerError, "open_failed", errors.New("failed to open source file")
		}
	}
	return f, resolved, 0, "", nil
}

func classifyPublishWorkErrorCode(status int, err error) (int, string) {
	msg := strings.ToLower(err.Error())
	if status == http.StatusInsufficientStorage ||
		strings.Contains(msg, "no space") ||
		strings.Contains(msg, "disk full") ||
		strings.Contains(msg, "not enough space") {
		return http.StatusInsufficientStorage, "insufficient_storage"
	}
	if status == http.StatusRequestEntityTooLarge {
		return status, "file_too_large"
	}
	if status == http.StatusForbidden {
		return status, "permission_denied"
	}
	if status == http.StatusNotFound {
		return status, "not_found"
	}
	return status, "publish_failed"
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
	f, resolved, status, code, err := openValidatedLocalWorkFile(strings.TrimSpace(req.Path))
	if err != nil {
		writeJSON(w, status, map[string]any{
			"error": err.Error(),
			"code":  code,
		})
		return
	}
	defer f.Close()

	result, pubStatus, pubErr := s.publishWork(r.Context(), workPublishInput{
		Root:       worksRoot,
		File:       f,
		FileName:   filepath.Base(resolved),
		TopicID:    strings.TrimSpace(req.TopicID),
		AgentID:    strings.TrimSpace(req.AgentID),
		Slug:       strings.TrimSpace(req.Slug),
		Title:      strings.TrimSpace(req.Title),
		Note:       strings.TrimSpace(req.Note),
		SourcePath: resolved,
		Silent:     req.Silent,
		Open:       req.Open,
	})
	if pubErr != nil {
		finalStatus, errCode := classifyPublishWorkErrorCode(pubStatus, pubErr)
		writeJSON(w, finalStatus, map[string]any{
			"error": pubErr.Error(),
			"code":  errCode,
		})
		return
	}
	writeJSON(w, http.StatusCreated, result)
}
