package server

import (
	"errors"
	"net/http"
	"os"

	"github.com/meow-club/clowder-ai-air/internal/library"
)

func (s *Server) handleDisableExternalMCP(w http.ResponseWriter, r *http.Request) {
	name := r.PathValue("name")
	var body struct {
		AgentID     string `json:"agentId"`
		Fingerprint string `json:"fingerprint"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeDecodeErr(w, err, "invalid json")
		return
	}
	res, err := s.libMgr().DisableExternalMCP(name, body.AgentID, body.Fingerprint)
	if err != nil {
		var pathErr *os.PathError
		switch {
		case errors.Is(err, library.ErrExternalConflict):
			writeJSON(w, http.StatusConflict, map[string]any{"error": err.Error(), "code": "external_conflict"})
		case errors.Is(err, library.ErrExternalParseIncomplete):
			writeJSON(w, http.StatusConflict, map[string]any{"error": err.Error(), "code": "external_parse_incomplete"})
		case errors.Is(err, library.ErrExternalBackupFailed):
			writeJSON(w, http.StatusInternalServerError, map[string]any{"error": err.Error(), "code": "external_backup_failed", "result": res})
		case errors.Is(err, library.ErrExternalRemoveFailed):
			writeJSON(w, http.StatusInternalServerError, map[string]any{"error": err.Error(), "code": "external_remove_failed", "result": res})
		case errors.As(err, &pathErr):
			writeJSON(w, http.StatusInternalServerError, map[string]any{"error": err.Error(), "code": "external_io_error"})
		default:
			writeLibError(w, http.StatusBadRequest, err.Error())
		}
		return
	}
	view, err := s.libMgr().View()
	if err != nil {
		writeLibError(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"result": res,
		"sync":   res.Sync,
		"view":   view,
	})
}
