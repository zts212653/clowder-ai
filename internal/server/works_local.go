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
		writeJSON(w, status, map[string]any{
			"error": err.Error(),
			"code":  code,
		})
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
		writeJSON(w, finalStatus, map[string]any{
			"error": pubErr.Error(),
			"code":  errCode,
		})
		return
	}
	writeJSON(w, http.StatusCreated, result)
}
