package server

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"os"
	goruntime "runtime"
	"strings"

	"github.com/meow-club/clowder-ai-air/internal/opener"
	"github.com/meow-club/clowder-ai-air/internal/relay"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

const errBlockedDefaultOpenMsg = "for safety, executable files cannot be launched directly; use reveal in file manager instead"

func openExternalURLOS(rawURL string) error {
	return opener.OpenURL(rawURL, opener.URLOptions{})
}

func (s *Server) resolveTopicLocalActionPath(ctx context.Context, topicID, rawPath string) (string, os.FileInfo, error) {
	if strings.ContainsRune(rawPath, 0) {
		return "", nil, errors.New("invalid path")
	}
	tp, err := s.store.GetTopic(ctx, topicID)
	if err != nil {
		return "", nil, err
	}

	cleanPath, _, _ := parseFileRefSpec(rawPath)
	if cleanPath == "" || cleanPath == "." {
		return "", nil, errors.New("path is required")
	}
	if opener.HasNTFSADS(cleanPath) {
		return "", nil, os.ErrPermission
	}

	resolved, _, resolveErr := s.resolveTopicFile(ctx, tp, cleanPath)
	if resolveErr != nil {
		return "", nil, resolveErr
	}
	if opener.HasNTFSADS(resolved) {
		return "", nil, os.ErrPermission
	}
	info, statErr := os.Stat(resolved)
	if statErr != nil {
		if errors.Is(statErr, os.ErrPermission) {
			return "", nil, os.ErrPermission
		}
		return "", nil, os.ErrNotExist
	}
	return resolved, info, nil
}

func (s *Server) handleRevealTopicFile(w http.ResponseWriter, r *http.Request) {
	if relay.IsRemoteTunnel(r.Context()) || !isLoopbackRequest(r) {
		writeErr(w, http.StatusForbidden, errors.New("local file manager actions are only available on localhost"))
		return
	}
	topicID := strings.TrimSpace(r.PathValue("id"))
	var body struct {
		Path string `json:"path"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	rawPath := strings.TrimSpace(body.Path)
	if rawPath == "" {
		writeErr(w, http.StatusBadRequest, errors.New("path is required"))
		return
	}

	cleanPath, _, _ := parseFileRefSpec(rawPath)
	resolved, _, err := s.resolveTopicLocalActionPath(r.Context(), topicID, rawPath)
	if err != nil {
		writeFileActionError(w, cleanPath, err)
		return
	}

	s.writeRevealLocalFile(w, resolved)
}

func (s *Server) writeRevealLocalFile(w http.ResponseWriter, clean string) {
	fn := s.osHooks.revealFile
	if fn == nil {
		fn = opener.RevealPath
	}
	if err := fn(clean); err != nil {
		writeErr(w, http.StatusInternalServerError, fmt.Errorf("failed to reveal in file manager: %w", err))
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"ok":   true,
		"path": clean,
		"os":   goruntime.GOOS,
	})
}

func (s *Server) handleOpenTopicFileDefault(w http.ResponseWriter, r *http.Request) {
	if relay.IsRemoteTunnel(r.Context()) || !isLoopbackRequest(r) {
		writeErr(w, http.StatusForbidden, errors.New("local open actions are only available on localhost"))
		return
	}
	topicID := strings.TrimSpace(r.PathValue("id"))
	var body struct {
		Path string `json:"path"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	rawPath := strings.TrimSpace(body.Path)
	if rawPath == "" {
		writeErr(w, http.StatusBadRequest, errors.New("path is required"))
		return
	}

	cleanPath, _, _ := parseFileRefSpec(rawPath)
	if opener.HasNTFSADS(cleanPath) {
		writeErr(w, http.StatusForbidden, errors.New(errBlockedDefaultOpenMsg))
		return
	}

	resolved, info, err := s.resolveTopicLocalActionPath(r.Context(), topicID, rawPath)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) && opener.IsBlockedDefaultOpenExt(cleanPath) {
			writeErr(w, http.StatusForbidden, errors.New(errBlockedDefaultOpenMsg))
			return
		}
		writeFileActionError(w, cleanPath, err)
		return
	}
	if info.IsDir() {
		if opener.IsBlockedDefaultOpenDir(cleanPath) || opener.IsBlockedDefaultOpenDir(resolved) {
			writeErr(w, http.StatusForbidden, errors.New(errBlockedDefaultOpenMsg))
			return
		}
	} else if opener.IsBlockedDefaultOpenExt(cleanPath) || opener.IsBlockedDefaultOpenExt(resolved) {
		writeErr(w, http.StatusForbidden, errors.New(errBlockedDefaultOpenMsg))
		return
	}

	safePath, err := opener.ValidateDefaultOpenPath(resolved)
	if err != nil {
		if errors.Is(err, os.ErrPermission) {
			writeErr(w, http.StatusForbidden, errors.New(errBlockedDefaultOpenMsg))
			return
		}
		writeFileActionError(w, resolved, err)
		return
	}

	fn := s.osHooks.openFile
	if fn == nil {
		fn = opener.OpenFile
	}
	if err := fn(safePath); err != nil {
		if errors.Is(err, os.ErrPermission) {
			writeErr(w, http.StatusForbidden, errors.New(errBlockedDefaultOpenMsg))
			return
		}
		writeErr(w, http.StatusInternalServerError, fmt.Errorf("failed to open file: %w", err))
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"ok":   true,
		"path": safePath,
		"os":   goruntime.GOOS,
	})
}

func (s *Server) handleLocalOpenURL(w http.ResponseWriter, r *http.Request) {
	if relay.IsRemoteTunnel(r.Context()) || !isLoopbackRequest(r) {
		writeErr(w, http.StatusForbidden, errors.New("local open-url endpoint is only available on localhost"))
		return
	}
	var body struct {
		URL string `json:"url"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	safeURL, err := opener.ValidateURL(body.URL)
	if err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	fn := s.osHooks.openURL
	if fn == nil {
		fn = openExternalURLOS
	}
	if err := fn(safeURL); err != nil {
		writeErrWithFields(w, http.StatusInternalServerError, fmt.Errorf("failed to open URL: %w", err), map[string]any{
			"code": opener.ErrorCode(err),
		})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"ok":  true,
		"url": safeURL,
		"os":  goruntime.GOOS,
	})
}

func writeFileActionError(w http.ResponseWriter, cleanPath string, err error) {
	switch {
	case errors.Is(err, store.ErrNotFound):
		writeErr(w, http.StatusNotFound, err)
	case errors.Is(err, os.ErrNotExist):
		if isUnresolvedRelativePath(cleanPath) {
			writeErrWithFields(
				w,
				http.StatusNotFound,
				errors.New("path cannot be resolved in current project or topic history"),
				map[string]any{"code": "unresolved_path", "path": cleanPath},
			)
			return
		}
		writeErrWithFields(
			w,
			http.StatusNotFound,
			errors.New("file not found"),
			map[string]any{"code": "not_found", "path": cleanPath},
		)
	case errors.Is(err, os.ErrPermission):
		writeErr(w, http.StatusForbidden, errors.New("permission denied"))
	default:
		writeErr(w, http.StatusBadRequest, err)
	}
}
