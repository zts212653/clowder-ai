package server

import (
	"errors"
	"net/http"
	"strings"

	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/relay"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func (s *Server) handleSpawnSubtopic(w http.ResponseWriter, r *http.Request) {
	sourceTopicID := strings.TrimSpace(r.PathValue("id"))
	var body struct {
		engine.SpawnSubtopicRequest
		ProjectPaths []string `json:"projectPaths"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	if len(body.AgentEfforts) > 0 {
		if err := s.validateTopicAgentEfforts(r.Context(), body.AgentEfforts, nil); err != nil {
			writeTopicValidationErr(w, err)
			return
		}
	}
	if relay.IsRestrictedRemoteTunnel(r.Context()) {
		if len(body.ProjectPaths) > 0 {
			writePermissionDenied(w, errRemoteProjectPathForbidden.Error())
			return
		}
		validatedPIDs, err := s.validateRemoteProjectIDs(r.Context(), body.ProjectIDs)
		if err != nil {
			writeEnsureProjectErr(w, err)
			return
		}
		body.ProjectIDs = validatedPIDs
	} else if len(body.ProjectPaths) > 0 {
		pids, err := s.resolveTopicProjectIDs(r.Context(), body.ProjectIDs, body.ProjectPaths)
		if err != nil {
			writeEnsureProjectErr(w, err)
			return
		}
		body.ProjectIDs = pids
	}
	body.SourceTopicID = sourceTopicID
	res, err := s.engine.SpawnSubtopic(r.Context(), body.SpawnSubtopicRequest)
	if err != nil {
		writeErrOrNotFound(w, http.StatusBadRequest, err)
		return
	}
	writeJSON(w, http.StatusCreated, res)
}

func (s *Server) handleListTopicRelations(w http.ResponseWriter, r *http.Request) {
	topicID := strings.TrimSpace(r.PathValue("id"))
	rels, err := s.engine.ListSubtopicRelations(r.Context(), topicID)
	if err != nil {
		writeErrOrNotFound(w, http.StatusInternalServerError, err)
		return
	}
	if rels == nil {
		rels = []store.TopicRelation{}
	}
	writeJSON(w, http.StatusOK, map[string]any{"relations": rels})
}

func (s *Server) handleSetTopicParent(w http.ResponseWriter, r *http.Request) {
	topicID := strings.TrimSpace(r.PathValue("id"))
	var body struct {
		ParentTopicID string `json:"parentTopicId"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	parentID, ok := s.resolveOptionalTopicID(r.Context(), w, body.ParentTopicID)
	if !ok {
		return
	}
	updated, err := s.engine.SetTopicParent(r.Context(), topicID, parentID)
	if err != nil {
		writeErrOrNotFound(w, http.StatusBadRequest, err)
		return
	}
	writeJSON(w, http.StatusOK, updated)
}

func writeTopicArchiveErr(w http.ResponseWriter, err error) {
	switch {
	case errors.Is(err, store.ErrNotFound):
		writeErr(w, http.StatusNotFound, err)
	case errors.Is(err, engine.ErrTopicArchiveBusy):
		writeErr(w, http.StatusConflict, err)
	case errors.Is(err, engine.ErrTopicArchiveNotAllowed):
		writeErr(w, http.StatusBadRequest, err)
	default:
		writeErr(w, http.StatusInternalServerError, err)
	}
}

func (s *Server) handleSetTopicArchive(w http.ResponseWriter, r *http.Request) {
	topicID := strings.TrimSpace(r.PathValue("id"))
	var body engine.TopicArchiveInput
	if err := decodeJSON(r, &body); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	body.TopicID = topicID
	res, err := s.engine.SetTopicArchive(r.Context(), body)
	if err != nil {
		writeTopicArchiveErr(w, err)
		return
	}
	for _, id := range res.ArchivedIDs {
		s.forgetTopic(id)
	}
	writeJSON(w, http.StatusOK, res)
}

func (s *Server) handleArchiveTopicSubtree(w http.ResponseWriter, r *http.Request) {
	topicID := strings.TrimSpace(r.PathValue("id"))
	res, err := s.engine.ArchiveTopicSubtree(r.Context(), topicID)
	if err != nil {
		writeTopicArchiveErr(w, err)
		return
	}
	for _, id := range res.ArchivedIDs {
		s.forgetTopic(id)
	}
	writeJSON(w, http.StatusOK, res)
}

func (s *Server) handleUnarchiveTopicsBatch(w http.ResponseWriter, r *http.Request) {
	var body struct {
		TopicIDs []string `json:"topicIds"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	restored, err := s.engine.UnarchiveTopics(r.Context(), body.TopicIDs)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"topics": restored})
}
