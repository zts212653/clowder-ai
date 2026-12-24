package server

import (
	"errors"
	"net/http"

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
		switch {
		case errors.Is(err, library.ErrExternalConflict), errors.Is(err, library.ErrExternalParseIncomplete):
			writeLibError(w, http.StatusConflict, err.Error())
		case errors.Is(err, library.ErrExternalBackupFailed):
			writeLibError(w, http.StatusInternalServerError, err.Error())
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
