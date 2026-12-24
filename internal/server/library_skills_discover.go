package server

import "net/http"

func (s *Server) handlePreviewDiscoveredSkill(w http.ResponseWriter, r *http.Request) {
	name := r.PathValue("name")
	agent := r.URL.Query().Get("agent")
	variantID := r.URL.Query().Get("variantId")
	preview, err := s.libMgr().GetDiscoveredSkillPreview(name, agent, variantID)
	if err != nil {
		writeLibError(w, http.StatusBadRequest, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, preview)
}

func (s *Server) handleTakeoverDiscoveredSkill(w http.ResponseWriter, r *http.Request) {
	name := r.PathValue("name")
	var body struct {
		SourceAgent  string   `json:"sourceAgent"`
		VariantID    string   `json:"variantId"`
		TargetAgents []string `json:"targetAgents"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeDecodeErr(w, err, "invalid json")
		return
	}
	res, err := s.libMgr().TakeoverDiscoveredSkill(name, body.SourceAgent, body.VariantID, body.TargetAgents)
	if err != nil {
		writeLibError(w, http.StatusBadRequest, err.Error())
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
