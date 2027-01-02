package server

import (
	"context"
	"errors"
	"net/http"
	"strconv"
	"strings"

	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/relay"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

// --- Projects ---

func (s *Server) handleListProjects(w http.ResponseWriter, r *http.Request) {
	projects, err := s.store.ListProjects(r.Context())
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err)
		return
	}
	groups, err := s.store.ListUnassignedTopicGroups(r.Context())
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err)
		return
	}
	clipProjectsForRead(projects)
	writeJSON(w, http.StatusOK, map[string]any{"projects": projects, "unassignedTopicGroups": groups})
}

func (s *Server) publishProjectsChanged(ctx context.Context, deletedProjectID string) {
	if s.engine == nil {
		return
	}
	projects, err := s.store.ListProjects(ctx)
	if err != nil {
		return
	}
	payload := map[string]any{"projects": projects}
	if deletedProjectID != "" {
		payload["deletedProjectId"] = deletedProjectID
	}
	s.engine.Broker().Publish(engine.GlobalTopicKey, engine.SSEEvent{
		Type: "projects_changed",
		Data: payload,
	})
}

var (
	errRemoteProjectPathForbidden = errors.New("registering project paths is not allowed over remote tunnel")
	errRemoteProjectNotFound      = errors.New("project not found")
)

func writePermissionDenied(w http.ResponseWriter, msg string) {
	writeJSON(w, http.StatusForbidden, map[string]any{
		"error": msg,
		"code":  "permission_denied",
	})
}

func writeEnsureProjectErr(w http.ResponseWriter, err error) {
	if errors.Is(err, errRemoteProjectPathForbidden) {
		writePermissionDenied(w, err.Error())
		return
	}
	if errors.Is(err, errRemoteProjectNotFound) {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	if errors.Is(err, context.Canceled) || errors.Is(err, context.DeadlineExceeded) {
		writeErr(w, http.StatusInternalServerError, err)
		return
	}
	if errors.Is(err, store.ErrInvalidProjectPath) || errors.Is(err, store.ErrFieldTooLong) {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	writeErr(w, http.StatusInternalServerError, errors.New("failed to register project"))
}

func (s *Server) validateRemoteProjectIDs(ctx context.Context, projectIDs []string) ([]string, error) {
	if len(projectIDs) == 0 {
		return nil, nil
	}
	projects, err := s.store.ListProjects(ctx)
	if err != nil {
		return nil, err
	}
	known := make(map[string]struct{}, len(projects))
	for _, p := range projects {
		known[p.ID] = struct{}{}
	}
	validated := make([]string, 0, len(projectIDs))
	for _, rawID := range projectIDs {
		pid := strings.TrimSpace(rawID)
		if pid == "" {
			return nil, errRemoteProjectNotFound
		}
		if _, ok := known[pid]; !ok {
			return nil, errRemoteProjectNotFound
		}
		validated = append(validated, pid)
	}
	return validated, nil
}

func (s *Server) resolveTopicProjectIDs(ctx context.Context, projectIDs, projectPaths []string) ([]string, error) {
	if relay.IsRestrictedRemoteTunnel(ctx) {
		if len(projectPaths) > 0 {
			return nil, errRemoteProjectPathForbidden
		}
		return s.validateRemoteProjectIDs(ctx, projectIDs)
	}
	pids := append([]string{}, projectIDs...)
	for _, rawPath := range projectPaths {
		if strings.TrimSpace(rawPath) == "" {
			continue
		}
		p, err := s.store.EnsureProject(ctx, "", rawPath)
		if err != nil {
			return nil, err
		}
		pids = append(pids, p.ID)
	}
	return pids, nil
}

func (s *Server) handleCreateProject(w http.ResponseWriter, r *http.Request) {
	if relay.IsRestrictedRemoteTunnel(r.Context()) {
		writePermissionDenied(w, errRemoteProjectPathForbidden.Error())
		return
	}
	var body struct {
		Name string `json:"name"`
		Path string `json:"path"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	p, err := s.store.EnsureProject(r.Context(), body.Name, body.Path)
	if err != nil {
		writeEnsureProjectErr(w, err)
		return
	}
	s.publishProjectsChanged(r.Context(), "")
	writeJSON(w, http.StatusCreated, p)
}

func (s *Server) handleDeleteProject(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	err := s.store.DeleteProject(r.Context(), id)
	if err != nil {
		writeErrOrNotFound(w, http.StatusInternalServerError, err)
		return
	}
	s.forgetProject(id)
	s.cancelProjectSuggestion(id)
	s.publishProjectsChanged(r.Context(), id)
	w.WriteHeader(http.StatusNoContent)
}

// --- Topics ---

const maxListTopicsLimit = 1000

func parseTopicListPagination(r *http.Request) (store.TopicListOptions, error) {
	q := r.URL.Query()
	var opts store.TopicListOptions
	if rawLimit := strings.TrimSpace(q.Get("limit")); rawLimit != "" {
		n, err := strconv.Atoi(rawLimit)
		if err != nil || n <= 0 || n > maxListTopicsLimit {
			return store.TopicListOptions{}, errors.New("limit must be an integer between 1 and 1000")
		}
		opts.Limit = n
	}
	if rawOffset := strings.TrimSpace(q.Get("offset")); rawOffset != "" {
		n, err := strconv.Atoi(rawOffset)
		if err != nil || n < 0 {
			return store.TopicListOptions{}, errors.New("offset must be a non-negative integer")
		}
		opts.Offset = n
	}
	return opts, nil
}

func (s *Server) handleListTopics(w http.ResponseWriter, r *http.Request) {
	opts, err := parseTopicListPagination(r)
	if err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	archivedMode := strings.TrimSpace(r.URL.Query().Get("archived"))
	topics, err := s.store.ListTopicsPage(r.Context(), archivedMode, opts)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err)
		return
	}
	var archivedCount int
	if archivedMode == "only" && opts.Limit == 0 && opts.Offset == 0 {
		archivedCount = len(topics)
	} else {
		archivedCount, err = s.store.CountArchivedTopics(r.Context())
		if err != nil {
			writeErr(w, http.StatusInternalServerError, err)
			return
		}
	}
	s.engine.ProjectTopicViews(topics)
	clipTopicsForRead(topics)
	if q := r.URL.Query().Get("slim"); q == "1" || q == "true" {
		slimTopics, projects := slimTopicsForList(topics)
		writeJSON(w, http.StatusOK, map[string]any{
			"topics":        slimTopics,
			"projects":      projects,
			"archivedCount": archivedCount,
		})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"topics":        topics,
		"archivedCount": archivedCount,
	})
}

const settingTopicAutoPin = "topic_auto_pin_new"

func (s *Server) handleTopicAutoPin(w http.ResponseWriter, r *http.Request) {
	var value string
	var err error
	if r.Method == http.MethodPut {
		var body struct {
			Enabled *bool `json:"enabled"`
		}
		if err := decodeJSON(r, &body); err != nil || body.Enabled == nil {
			writeDecodeErr(w, err, "enabled must be a boolean")
			return
		}
		value = strconv.FormatBool(*body.Enabled)
		err = s.store.SetSetting(r.Context(), settingTopicAutoPin, value)
	} else {
		value, err = s.store.GetSetting(r.Context(), settingTopicAutoPin)
	}
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]bool{"enabled": value == "true"})
}

func (s *Server) handleCreateTopic(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Title             string            `json:"title"`
		LeadAgentID       *string           `json:"leadAgentId"`
		EndlessMode       bool              `json:"endlessMode"`
		EndlessGoal       string            `json:"endlessGoal"`
		FreshLoopMode     bool              `json:"freshLoopMode"`
		FreshLoopPrompt   string            `json:"freshLoopPrompt"`
		Pinned            *bool             `json:"pinned"`
		ProjectIDs        []string          `json:"projectIds"`
		ProjectPaths      []string          `json:"projectPaths"`
		SourceTopicID     string            `json:"sourceTopicId"`
		SourceMessageID   string            `json:"sourceMessageId"`
		PreferredAgentIDs []string          `json:"preferredAgentIds"`
		AgentEfforts      map[string]string `json:"agentEfforts"`
		ExternalKey       string            `json:"externalKey"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	externalKey := strings.TrimSpace(body.ExternalKey)
	if externalKey != "" {
		if !isLoopbackRequest(r) {
			writeErr(w, http.StatusForbidden, errors.New("externalKey is restricted to direct loopback requests"))
			return
		}
		if !store.IsExternalPluginTopicKey(externalKey) || len(externalKey) > 128 || strings.ContainsAny(externalKey, " \t\r\n") {
			writeErr(w, http.StatusBadRequest, errors.New("externalKey must start with 'plugin:' and contain no whitespace"))
			return
		}
		if existing, err := s.store.GetTopicByExternalKey(r.Context(), externalKey); err == nil {
			writeJSON(w, http.StatusOK, existing)
			return
		}
	}
	if err := store.CheckMaxRunes("title", body.Title, store.MaxTitleRunes); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	if err := store.CheckMaxRunes("endlessGoal", body.EndlessGoal, store.MaxSummaryRunes); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	if err := store.CheckMaxRunes("freshLoopPrompt", body.FreshLoopPrompt, store.MaxPromptRunes); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	if body.EndlessMode && body.FreshLoopMode {
		writeErr(w, http.StatusBadRequest, errors.New("RSI 模式与冷启循环不能同时开启"))
		return
	}
	if relay.IsRestrictedRemoteTunnel(r.Context()) && (body.EndlessMode || strings.TrimSpace(body.EndlessGoal) != "" || body.FreshLoopMode || strings.TrimSpace(body.FreshLoopPrompt) != "") {
		writePermissionDenied(w, "remote tunnel is not allowed to enable autonomous loop mode or set its prompt")
		return
	}

	leadID := ""
	if body.LeadAgentID != nil {
		var err error
		leadID, err = s.validateTopicLeadAgentID(r.Context(), *body.LeadAgentID, "")
		if err != nil {
			writeTopicValidationErr(w, err)
			return
		}
	}
	if body.EndlessMode && leadID == "" {
		writeErr(w, http.StatusBadRequest, errors.New("开启无穷模式必须先指定统筹成员"))
		return
	}
	if body.FreshLoopMode && leadID == "" {
		writeErr(w, http.StatusBadRequest, errors.New("开启冷启循环必须先指定统筹成员"))
		return
	}
	preferredAgentIDs, err := s.validateTopicPreferredAgentIDs(r.Context(), body.PreferredAgentIDs, nil)
	if err != nil {
		writeTopicValidationErr(w, err)
		return
	}
	var ok bool
	if body.SourceTopicID, ok = s.resolveOptionalTopicID(r.Context(), w, body.SourceTopicID); !ok {
		return
	}
	sourceTopicID, sourceMessageID, err := s.validateTopicSourceRefs(r.Context(), body.SourceTopicID, body.SourceMessageID)
	if err != nil {
		writeTopicValidationErr(w, err)
		return
	}
	if err := s.validateTopicAgentEfforts(r.Context(), body.AgentEfforts, nil); err != nil {
		writeTopicValidationErr(w, err)
		return
	}

	pids, err := s.resolveTopicProjectIDs(r.Context(), body.ProjectIDs, body.ProjectPaths)
	if err != nil {
		writeEnsureProjectErr(w, err)
		return
	}

	titleSource := store.TitleSourceAuto
	if strings.TrimSpace(body.Title) != "" {
		titleSource = store.TitleSourceManual
	}
	endlessGoal := strings.TrimSpace(strings.ReplaceAll(body.EndlessGoal, "\r\n", "\n"))
	endlessGoalSource := ""
	if endlessGoal != "" {
		endlessGoalSource = store.EndlessGoalSourceManual
	}
	freshLoopPrompt := strings.TrimSpace(strings.ReplaceAll(body.FreshLoopPrompt, "\r\n", "\n"))
	pinned := false
	if body.Pinned != nil {
		pinned = *body.Pinned
	} else if sourceTopicID == "" {
		value, err := s.store.GetSetting(r.Context(), settingTopicAutoPin)
		if err != nil {
			writeErr(w, http.StatusInternalServerError, err)
			return
		}
		pinned = value == "true"
	}
	created, err := s.store.CreateTopic(r.Context(), store.Topic{
		Title:             body.Title,
		TitleSource:       titleSource,
		ExternalKey:       externalKey,
		Status:            store.TopicIdle,
		StatusNote:        "",
		LeadAgentID:       leadID,
		EndlessMode:       body.EndlessMode,
		EndlessGoal:       endlessGoal,
		EndlessGoalSource: endlessGoalSource,
		FreshLoopMode:     body.FreshLoopMode,
		FreshLoopPrompt:   freshLoopPrompt,
		Pinned:            pinned,
		SourceTopicID:     sourceTopicID,
		SourceMessageID:   sourceMessageID,
		PreferredAgentIDs: preferredAgentIDs,
		AgentEfforts:      body.AgentEfforts,
	}, pids)
	if err != nil {
		if externalKey != "" {
			if existing, gErr := s.store.GetTopicByExternalKey(r.Context(), externalKey); gErr == nil {
				writeJSON(w, http.StatusOK, existing)
				return
			}
		}
		writeStoreErr(w, err)
		return
	}
	s.registerAuto(r.Context(), created)
	writeJSON(w, http.StatusCreated, created)
}

func (s *Server) handleGetTopic(w http.ResponseWriter, r *http.Request) {
	tp, err := s.store.GetTopic(r.Context(), r.PathValue("id"))
	if err != nil {
		writeErrOrNotFound(w, http.StatusInternalServerError, err)
		return
	}
	tp = s.engine.ProjectTopicView(tp)
	activeAgents := tp.ActiveAgentIDs
	if activeAgents == nil {
		activeAgents = []string{}
	}
	clipTopicForRead(&tp)
	writeJSON(w, http.StatusOK, map[string]any{
		"topic":             tp,
		"activeAgents":      activeAgents,
		"activeAgentStates": s.engine.ActiveAgentStates(tp.ID),
	})
}

type topicUpdatePayload struct {
	Title             *string            `json:"title"`
	Status            *store.TopicStatus `json:"status"`
	StatusNote        *string            `json:"statusNote"`
	LeadAgentID       *string            `json:"leadAgentId"`
	EndlessMode       *bool              `json:"endlessMode"`
	EndlessGoal       *string            `json:"endlessGoal"`
	FreshLoopMode     *bool              `json:"freshLoopMode"`
	FreshLoopPrompt   *string            `json:"freshLoopPrompt"`
	PreferredAgentIDs []string           `json:"preferredAgentIds"`
	AgentEfforts      map[string]string  `json:"agentEfforts"`
	Pinned            *bool              `json:"pinned"`
	Muted             *bool              `json:"muted"`
	Archived          *bool              `json:"archived"`
}

func (s *Server) handleUpdateTopic(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	existing, err := s.store.GetTopic(r.Context(), id)
	if err != nil {
		writeErrOrNotFound(w, http.StatusInternalServerError, err)
		return
	}

	wasEndless := existing.EndlessMode
	wasFreshLoop := existing.FreshLoopMode
	prevFreshPrompt := strings.TrimSpace(existing.FreshLoopPrompt)
	prevLeadID := existing.LeadAgentID
	var body topicUpdatePayload
	if err := decodeJSON(r, &body); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	leadCleared := body.LeadAgentID != nil && strings.TrimSpace(*body.LeadAgentID) == ""
	if relay.IsRestrictedRemoteTunnel(r.Context()) && (body.EndlessMode != nil || body.EndlessGoal != nil || body.FreshLoopMode != nil || body.FreshLoopPrompt != nil || ((wasEndless || wasFreshLoop) && leadCleared)) {
		writePermissionDenied(w, "remote tunnel is not allowed to change autonomous loop control fields")
		return
	}
	if body.LeadAgentID != nil {
		leadID, err := s.validateTopicLeadAgentID(r.Context(), *body.LeadAgentID, existing.LeadAgentID)
		if err != nil {
			writeTopicValidationErr(w, err)
			return
		}
		body.LeadAgentID = &leadID
	}
	if body.PreferredAgentIDs != nil {
		preferredIDs, err := s.validateTopicPreferredAgentIDs(r.Context(), body.PreferredAgentIDs, existing.PreferredAgentIDs)
		if err != nil {
			writeTopicValidationErr(w, err)
			return
		}
		body.PreferredAgentIDs = preferredIDs
	}
	if body.AgentEfforts != nil {
		if err := s.validateTopicAgentEfforts(r.Context(), body.AgentEfforts, existing.AgentEfforts); err != nil {
			writeTopicValidationErr(w, err)
			return
		}
	}
	loopPatch, err := validateTopicLoopPatch(existing, body, leadCleared)
	if err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	if err := applyTopicUpdatePatch(&existing, body); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	if body.Status != nil && existing.Status == store.TopicIdle && len(s.engine.ActiveAgents(id)) > 0 {
		writeErr(w, http.StatusBadRequest, errors.New("cannot set topic status to idle while agents are active; use POST /api/v1/topics/{id}/cancel"))
		return
	}

	if body.Archived != nil && *body.Archived && !existing.Archived {
		if body.Title != nil || body.LeadAgentID != nil || body.PreferredAgentIDs != nil || body.AgentEfforts != nil || body.Muted != nil {
			if _, err := s.store.UpdateTopic(r.Context(), existing); err != nil {
				writeErr(w, http.StatusInternalServerError, err)
				return
			}
			if body.Muted != nil {
				if err := s.syncTopicMutedWithFriend(r.Context(), existing); err != nil {
					writeErr(w, http.StatusInternalServerError, err)
					return
				}
			}
		}
		updated, err := s.engine.ArchiveTopic(r.Context(), id)
		if err != nil {
			writeTopicArchiveErr(w, err)
			return
		}
		s.forgetTopic(updated.ID)
		writeJSON(w, http.StatusOK, updated)
		return
	}
	restoring := body.Archived != nil && !*body.Archived && existing.Archived
	if restoring {
		existing.Archived = false
		existing.ArchivedAt = nil
	}

	updated, err := s.store.UpdateTopic(r.Context(), existing)
	if err != nil {
		writeStoreErr(w, err)
		return
	}
	updated, err = s.applyTopicLoopPatch(r.Context(), id, updated, loopPatch)
	if err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	if body.Muted != nil {
		if err := s.syncTopicMutedWithFriend(r.Context(), updated); err != nil {
			writeErr(w, http.StatusInternalServerError, err)
			return
		}
	}
	updated = s.engine.ProjectTopicView(updated)
	if restoring {
		s.engine.PublishArchiveChange(r.Context(), updated)
	} else {
		ev := engine.SSEEvent{Type: "topic_updated", Data: updated}
		s.engine.Broker().Publish(updated.ID, ev)
		s.engine.Broker().Publish(engine.GlobalTopicKey, ev)
	}
	updated = s.engine.ProjectTopicView(s.applyTopicLoopTransitions(r.Context(), wasEndless, wasFreshLoop, prevLeadID, prevFreshPrompt, updated))
	writeJSON(w, http.StatusOK, updated)
}

func applyTopicUpdatePatch(existing *store.Topic, body topicUpdatePayload) error {
	if body.Title != nil {
		nextTitle := strings.TrimSpace(*body.Title)
		if nextTitle == "" {
			return errors.New("标题不能为空")
		}
		if err := store.CheckMaxRunes("title", nextTitle, store.MaxTitleRunes); err != nil {
			return err
		}
		existing.Title = nextTitle
		existing.TitleSource = store.TitleSourceManual
	}
	if body.Status != nil {
		nextStatus, err := validateTopicPatchStatus(*body.Status)
		if err != nil {
			return err
		}
		if existing.Status != nextStatus {
			existing.StatusNote = ""
		}
		existing.Status = nextStatus
		existing.NeedsReplyNote = ""
	}
	if body.StatusNote != nil {
		nextNote := strings.TrimSpace(*body.StatusNote)
		if err := store.CheckMaxRunes("statusNote", nextNote, store.MaxSummaryRunes); err != nil {
			return err
		}
		existing.StatusNote = nextNote
	}
	if body.LeadAgentID != nil {
		existing.LeadAgentID = strings.TrimSpace(*body.LeadAgentID)
	}
	if body.PreferredAgentIDs != nil {
		existing.PreferredAgentIDs = body.PreferredAgentIDs
	}
	if body.AgentEfforts != nil {
		existing.AgentEfforts = body.AgentEfforts
	}
	if body.Pinned != nil {
		existing.Pinned = *body.Pinned
	}
	if body.Muted != nil {
		existing.Muted = *body.Muted
	}
	return nil
}

func (s *Server) applyTopicEndlessTransition(ctx context.Context, wasEndless bool, prevLeadID string, updated store.Topic) store.Topic {
	leadChanged := updated.EndlessMode && updated.LeadAgentID != "" && updated.LeadAgentID != prevLeadID
	if (!wasEndless && updated.EndlessMode) || leadChanged {
		s.engine.CancelEndlessTimer(updated.ID)
		if _, sErr := s.engine.StartEndlessTopic(context.Background(), updated.ID); sErr == nil {
			if refreshed, gErr := s.store.GetTopic(ctx, updated.ID); gErr == nil {
				return refreshed
			}
		}
	} else if wasEndless && !updated.EndlessMode && !updated.FreshLoopMode {
		s.engine.OnEndlessDisabled(updated.ID)
		if refreshed, gErr := s.store.GetTopic(ctx, updated.ID); gErr == nil {
			return refreshed
		}
	}
	return updated
}

func (s *Server) handleReorderTopics(w http.ResponseWriter, r *http.Request) {
	var body struct {
		TopicIDs []string `json:"topicIds"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	topics, err := s.store.ReorderTopics(r.Context(), body.TopicIDs)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err)
		return
	}
	payload := map[string]any{"topics": topics}
	s.engine.Broker().Publish(engine.GlobalTopicKey, engine.SSEEvent{
		Type: "topics_reordered",
		Data: payload,
	})
	writeJSON(w, http.StatusOK, payload)
}

func (s *Server) handleSetTopicProjects(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	var body struct {
		ProjectIDs   []string `json:"projectIds"`
		ProjectPaths []string `json:"projectPaths"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	pids, err := s.resolveTopicProjectIDs(r.Context(), body.ProjectIDs, body.ProjectPaths)
	if err != nil {
		writeEnsureProjectErr(w, err)
		return
	}
	updated, err := s.store.SetTopicProjects(r.Context(), id, pids)
	if err != nil {
		writeErrOrNotFound(w, http.StatusInternalServerError, err)
		return
	}
	s.forgetTopic(updated.ID)
	updated = s.engine.ProjectTopicView(updated)
	ev := engine.SSEEvent{Type: "topic_updated", Data: updated}
	s.engine.Broker().Publish(updated.ID, ev)
	s.engine.Broker().Publish(engine.GlobalTopicKey, ev)
	writeJSON(w, http.StatusOK, updated)
}

func (s *Server) deleteTopicAndCleanup(ctx context.Context, tp store.Topic) error {
	id := tp.ID
	var directChildIDs []string
	if rels, rErr := s.store.ListRelatedTopics(ctx, tp); rErr == nil {
		for _, rel := range rels {
			if rel.Role == store.TopicRelChild {
				directChildIDs = append(directChildIDs, rel.Topic.ID)
			}
		}
	}
	if s.engine != nil {
		s.engine.Cancel(id, "")
		s.engine.CancelEndlessTimer(id)
		_, _ = s.engine.CancelTopicWake(ctx, id)
	}
	if err := s.store.DeleteTopic(ctx, id); err != nil {
		return err
	}
	s.forgetTopic(id)
	if s.engine != nil {
		s.engine.CleanupTopicScratch(ctx, tp)
		s.engine.CleanupTopicDirs(id)
		ev := engine.SSEEvent{Type: "topic_deleted", Data: map[string]string{"topicId": id}}
		s.engine.Broker().Publish(id, ev)
		s.engine.Broker().Publish(engine.GlobalTopicKey, ev)
		for _, childID := range directChildIDs {
			if child, cErr := s.store.GetTopic(ctx, childID); cErr == nil {
				childEv := engine.SSEEvent{Type: "topic_updated", Data: s.engine.ProjectTopicView(child)}
				s.engine.Broker().Publish(child.ID, childEv)
				s.engine.Broker().Publish(engine.GlobalTopicKey, childEv)
			}
		}
	}
	return nil
}

func (s *Server) handleDeleteTopic(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	tp, err := s.store.GetTopic(r.Context(), id)
	if err != nil {
		writeErrOrNotFound(w, http.StatusInternalServerError, err)
		return
	}
	if strings.TrimSpace(tp.ExternalKey) == store.CompanionTopicExternalKey {
		writeErr(w, http.StatusBadRequest, errors.New("主猫日常话题受保护，不能彻底删除"))
		return
	}
	var boundGroup *store.CatGroup
	if groupID := store.GroupIDFromExternalKey(tp.ExternalKey); groupID != "" {
		if g, gErr := s.store.GetCatGroup(r.Context(), groupID); gErr == nil {
			boundGroup = &g
		}
	} else if g, gErr := s.store.GetCatGroupByTopicID(r.Context(), tp.ID); gErr == nil {
		boundGroup = &g
	}
	if boundGroup != nil {
		members, _ := s.store.ListCatGroupMembers(r.Context(), boundGroup.ID)
		if _, isDirect := s.resolveGroupDisplayContext(r.Context(), *boundGroup, members); isDirect {
			writeErr(w, http.StatusBadRequest, errors.New("该话题已绑定活跃的好友对话，不能直接删除，请先在右侧「对话信息」中退出对话"))
			return
		}
		writeErr(w, http.StatusBadRequest, errors.New("该话题已绑定活跃猫猫群，不能直接删除，请先退出猫猫群"))
		return
	}
	if err := s.deleteTopicAndCleanup(r.Context(), tp); err != nil {
		writeErrOrNotFound(w, http.StatusInternalServerError, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}
