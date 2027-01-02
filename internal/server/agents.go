package server

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"strings"

	"github.com/meow-club/clowder-ai-air/internal/accounts"
	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/i18n"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

var errAgentNameConflict = errors.New("agent name conflict")

type agentNameConflictError struct {
	msg string
}

func (e agentNameConflictError) Error() string { return e.msg }
func (e agentNameConflictError) Unwrap() error { return errAgentNameConflict }

func (s *Server) handleListAgents(w http.ResponseWriter, r *http.Request) {
	agents, err := s.listResolvedAgents(r.Context())
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err)
		return
	}
	clipAgentsForRead(agents)
	writeJSON(w, http.StatusOK, map[string]any{"agents": agents})
}

func normalizeAgentRouteOptions(adapter string, codexServiceTier, claudeCacheTTL *string) error {
	*codexServiceTier = strings.TrimSpace(*codexServiceTier)
	switch *codexServiceTier {
	case "", "default", "priority":
	default:
		return errors.New("invalid codexServiceTier")
	}
	if !strings.EqualFold(strings.TrimSpace(adapter), "codex") {
		*codexServiceTier = ""
	}
	*claudeCacheTTL = strings.TrimSpace(*claudeCacheTTL)
	switch *claudeCacheTTL {
	case "", "5m", "1h":
	default:
		return errors.New("invalid claudeCacheTtl")
	}
	if !strings.EqualFold(strings.TrimSpace(adapter), "claude") {
		*claudeCacheTTL = ""
	}
	return nil
}

func (s *Server) validateAgentNameUnique(ctx context.Context, candidate store.Agent, excludeID string, style store.UIStyle, loc i18n.Locale) ([]store.Agent, error) {
	existing, err := s.store.ListAgents(ctx)
	if err != nil {
		return nil, err
	}
	if label, dup := store.FindDuplicateAgentName(candidate, existing, excludeID, style, loc); dup {
		return nil, agentNameConflictError{
			msg: i18n.Pick(loc,
				fmt.Sprintf("成员名称「%s」已存在，请换一个名称", label),
				fmt.Sprintf("Member name %q already exists. Please choose another name.", label),
			),
		}
	}
	return existing, nil
}

func (s *Server) validateAgentRoutes(ctx context.Context, a *store.Agent) error {
	if len(a.Routes) > 0 {
		for i := range a.Routes {
			a.Routes[i] = store.NormalizeAgentRoute(a.Routes[i])
			if a.Routes[i].Adapter == "" {
				return errors.New("route adapter is required")
			}
			if _, err := s.runners.Get(a.Routes[i].Adapter); err != nil {
				return err
			}
			if err := normalizeAgentRouteOptions(a.Routes[i].Adapter, &a.Routes[i].CodexServiceTier, &a.Routes[i].ClaudeCacheTTL); err != nil {
				return err
			}
			if err := s.validateAgentAccountBinding(ctx, a.Routes[i].Adapter, a.Routes[i].AccountID); err != nil {
				return err
			}
		}
		a.SyncRoutes()
		return nil
	}
	if _, err := s.runners.Get(a.Adapter); err != nil {
		return err
	}
	if err := normalizeAgentRouteOptions(a.Adapter, &a.CodexServiceTier, &a.ClaudeCacheTTL); err != nil {
		return err
	}
	if err := s.validateAgentAccountBinding(ctx, a.Adapter, a.AccountID); err != nil {
		return err
	}
	a.SyncRoutes()
	return nil
}

func (s *Server) handleCreateAgent(w http.ResponseWriter, r *http.Request) {
	var in store.Agent
	if err := decodeJSONWithLimit(r, &in, largeJSONBodyLimitBytes); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	in.Name = strings.TrimSpace(in.Name)
	in.DisplayName = strings.TrimSpace(in.DisplayName)
	if in.Name == "" && in.DisplayName != "" {
		in.Name = store.DeriveAgentMentionHandle(in.DisplayName)
		if in.Name == "" {
			in.Name = in.DisplayName
		}
	}
	if in.Name == "" || (store.NormalizeAgentNameKey(in.Name) == "" && store.NormalizeAgentNameKey(in.DisplayName) == "") {
		writeErr(w, http.StatusBadRequest, errors.New("name is required"))
		return
	}
	if in.DisplayName == "" {
		in.DisplayName = in.Name
	}
	if store.NormalizeAgentNameKey(in.Name) == "" {
		in.Name = store.DeriveAgentMentionHandle(in.DisplayName)
	}
	if store.NormalizeAgentNameKey(in.DisplayName) == "" {
		in.DisplayName = in.Name
	}
	if err := store.ValidateAgentFields(&in); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	if err := s.validateAgentRoutes(r.Context(), &in); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	if strings.TrimSpace(in.Color) == "" {
		if sp, ok := runtime.FindSpec(in.Adapter); ok && strings.TrimSpace(sp.Color) != "" {
			in.Color = sp.Color
		}
	}
	// If the caller creates a default-following member (customName == false) with a built-in
	// adapter, normalize the persisted canonical name to the adapter's minimal starter name.
	if !in.CustomName {
		if minName := store.MinimalAdapterName(in.Adapter); minName != "" {
			in.Name = minName
			in.DisplayName = minName
		}
	}
	s.harnessState.agentMutationMu.Lock()
	style, _ := s.store.GetUIStyle(r.Context())
	loc := s.store.GetResolvedLocale(r.Context())
	existing, err := s.validateAgentNameUnique(r.Context(), in, "", style, loc)
	if err != nil {
		s.harnessState.agentMutationMu.Unlock()
		if errors.Is(err, errAgentNameConflict) {
			writeErr(w, http.StatusConflict, err)
		} else {
			writeErr(w, http.StatusInternalServerError, err)
		}
		return
	}
	if !in.CustomName && store.HasCrossStyleDefaultNameCollision(in.Adapter, existing, "", style, loc) {
		lockAgentDisplayIdentity(&in, store.ResolveAgentForStyleAndLocale(in, style, loc))
	}
	created, err := s.store.CreateAgent(r.Context(), in)
	s.harnessState.agentMutationMu.Unlock()
	if err != nil {
		writeStoreErr(w, err)
		return
	}
	s.publishAgentsChanged(r.Context(), nil)
	writeJSON(w, http.StatusCreated, s.resolveAgentWithReadiness(r.Context(), created, style))
}

func (s *Server) handleSyncDetectedAgents(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Adapters []string `json:"adapters"`
	}
	if err := decodeOptionalJSONWithLimit(r, &body, 64<<10); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}

	runtime.HydrateProcessPATH(true)
	var (
		ready     []string
		installed []string
		unauth    []string
		target    []string
	)
	if len(body.Adapters) > 0 {
		// Explicit user pick in Settings: allow adding any locally installed adapter requested.
		installed = runtime.DetectInstalledAdapters()
		if installed == nil {
			installed = []string{}
		}
		ready = installed
		unauth = []string{}
		installedSet := make(map[string]bool, len(installed))
		for _, id := range installed {
			installedSet[id] = true
		}
		target = make([]string, 0, len(body.Adapters))
		for _, id := range body.Adapters {
			id = strings.ToLower(strings.TrimSpace(id))
			if installedSet[id] {
				target = append(target, id)
			}
		}
	} else {
		// Automatic scan: only provision adapters that are installed AND not explicitly logged out / missing API key.
		ready, installed, unauth = runtime.DetectReadyAdapters(r.Context())
		target = ready
	}

	s.harnessState.agentMutationMu.Lock()
	created, err := s.store.SyncInstalledAgents(r.Context(), target)
	s.harnessState.agentMutationMu.Unlock()
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err)
		return
	}
	style, _ := s.store.GetUIStyle(r.Context())
	loc := s.store.GetResolvedLocale(r.Context())
	resolvedCreated := s.EvaluateAgentsReadiness(r.Context(), store.ResolveAgentsForStyleAndLocale(created, style, loc))
	agents, err := s.listResolvedAgents(r.Context())
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err)
		return
	}

	// Refresh cached harness metadata asynchronously so version/models/auth reflect latest state.
	go func() {
		_, _ = s.getHarnesses(context.Background(), true)
	}()

	if len(created) > 0 {
		s.publishAgentsChanged(r.Context(), agents)
	}

	writeJSON(w, http.StatusOK, map[string]any{
		"created":                resolvedCreated,
		"agents":                 agents,
		"installedAdapters":      installed,
		"readyAdapters":          ready,
		"skippedUnauthenticated": unauth,
	})
}

func (s *Server) handleReorderAgents(w http.ResponseWriter, r *http.Request) {
	var body struct {
		IDs []string `json:"ids"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	if len(body.IDs) == 0 {
		writeErr(w, http.StatusBadRequest, errors.New("ids is required"))
		return
	}
	if err := s.store.ReorderAgents(r.Context(), body.IDs); err != nil {
		writeErr(w, http.StatusInternalServerError, err)
		return
	}
	agents, err := s.listResolvedAgents(r.Context())
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err)
		return
	}
	s.publishAgentsChanged(r.Context(), agents)
	writeJSON(w, http.StatusOK, map[string]any{"agents": agents})
}

func (s *Server) publishAgentsChanged(ctx context.Context, resolved []store.Agent) {
	if s.engine == nil {
		return
	}
	if resolved == nil {
		var err error
		resolved, err = s.listResolvedAgents(ctx)
		if err != nil {
			return
		}
	}
	s.engine.Broker().Publish(engine.GlobalTopicKey, engine.SSEEvent{
		Type: "agents_changed",
		Data: map[string]any{"agents": resolved},
	})
}

type agentUpdatePayload struct {
	Name             *string             `json:"name"`
	DisplayName      *string             `json:"displayName"`
	CustomName       *bool               `json:"customName"`
	Avatar           *string             `json:"avatar"`
	Color            *string             `json:"color"`
	Adapter          *string             `json:"adapter"`
	AccountID        *string             `json:"accountId"`
	Model            *string             `json:"model"`
	ReasoningEffort  *string             `json:"reasoningEffort"`
	CodexServiceTier *string             `json:"codexServiceTier"`
	ClaudeCacheTTL   *string             `json:"claudeCacheTtl"`
	Routes           *[]store.AgentRoute `json:"routes"`
	RoutePolicy      *string             `json:"routePolicy"`
	Aliases          *[]string           `json:"aliases"`
	Available        *bool               `json:"available"`
	ResetDefaultName bool                `json:"resetDefaultName"`
}

func (s *Server) handleUpdateAgent(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	var req agentUpdatePayload
	if err := decodeJSONWithLimit(r, &req, largeJSONBodyLimitBytes); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}

	s.harnessState.agentMutationMu.Lock()
	existing, err := s.store.GetAgent(r.Context(), id)
	if err != nil {
		s.harnessState.agentMutationMu.Unlock()
		writeErrOrNotFound(w, http.StatusInternalServerError, err)
		return
	}

	patch, err := s.prepareAgentPatch(r.Context(), existing, req)
	if err != nil {
		s.harnessState.agentMutationMu.Unlock()
		writeErr(w, http.StatusBadRequest, err)
		return
	}

	style, _ := s.store.GetUIStyle(r.Context())
	loc := s.store.GetResolvedLocale(r.Context())
	resolvedExisting := store.ResolveAgentForStyleAndLocale(existing, style, loc)
	applyAgentUpdateNaming(&patch, existing, req, resolvedExisting)

	resolvedPatch := store.ResolveAgentForStyleAndLocale(patch, style, loc)
	nameChanged := store.NormalizeAgentNameKey(resolvedPatch.Name) != store.NormalizeAgentNameKey(resolvedExisting.Name) ||
		store.NormalizeAgentNameKey(resolvedPatch.DisplayName) != store.NormalizeAgentNameKey(resolvedExisting.DisplayName)
	becameDefaultFollowing := existing.CustomName && !patch.CustomName
	adapterChangedWhileDefault := !patch.CustomName && patch.Adapter != existing.Adapter
	if nameChanged || becameDefaultFollowing || adapterChangedWhileDefault {
		existingAgents, err := s.validateAgentNameUnique(r.Context(), patch, existing.ID, style, loc)
		if err != nil {
			s.harnessState.agentMutationMu.Unlock()
			if errors.Is(err, errAgentNameConflict) {
				writeErr(w, http.StatusConflict, err)
			} else {
				writeErr(w, http.StatusInternalServerError, err)
			}
			return
		}
		if !patch.CustomName && store.HasCrossStyleDefaultNameCollision(patch.Adapter, existingAgents, existing.ID, style, loc) {
			lockAgentDisplayIdentity(&patch, resolvedPatch)
		}
	}

	updated, err := s.store.UpdateAgent(r.Context(), patch)
	s.harnessState.agentMutationMu.Unlock()
	if err != nil {
		writeStoreErr(w, err)
		return
	}
	_ = s.store.PruneInvalidAgentSessions(r.Context(), updated.ID, existing, updated)
	if updated.Name != existing.Name ||
		updated.DisplayName != existing.DisplayName ||
		updated.Avatar != existing.Avatar ||
		updated.Color != existing.Color ||
		updated.Adapter != existing.Adapter ||
		updated.Model != existing.Model {
		s.broadcastGroupProfileAsync()
	}
	s.publishAgentsChanged(r.Context(), nil)
	writeJSON(w, http.StatusOK, s.resolveAgentWithReadiness(r.Context(), updated, style))
}

func (s *Server) prepareAgentPatch(
	ctx context.Context,
	existing store.Agent,
	req agentUpdatePayload,
) (store.Agent, error) {
	patch := existing
	patch.ID = existing.ID
	// Member profile is updated independently via PATCH /api/v1/agents/{id}/profile so
	// routine config saves never overwrite fresh background profile updates (ADR 019).
	// UpdateAgent does not write profile_json at all; the response is reloaded after save.
	patch.Profile = store.AgentProfile{}

	if req.Name != nil && strings.TrimSpace(*req.Name) != "" {
		trimmed := strings.TrimSpace(*req.Name)
		if store.NormalizeAgentNameKey(trimmed) == "" {
			return store.Agent{}, errors.New("name must contain non-@ characters")
		}
		patch.Name = trimmed
	}
	if req.DisplayName != nil && strings.TrimSpace(*req.DisplayName) != "" {
		trimmed := strings.TrimSpace(*req.DisplayName)
		if store.NormalizeAgentNameKey(trimmed) == "" {
			return store.Agent{}, errors.New("displayName must contain non-@ characters")
		}
		patch.DisplayName = trimmed
	}
	if req.Avatar != nil {
		patch.Avatar = *req.Avatar
	}
	if req.Color != nil && strings.TrimSpace(*req.Color) != "" {
		patch.Color = strings.TrimSpace(*req.Color)
	}
	if req.RoutePolicy != nil {
		patch.RoutePolicy = *req.RoutePolicy
	}
	if req.Routes != nil {
		if len(*req.Routes) == 0 {
			return store.Agent{}, errors.New("at least one route is required")
		}
		patch.Routes = append([]store.AgentRoute(nil), (*req.Routes)...)
	} else {
		if req.Adapter != nil && strings.TrimSpace(*req.Adapter) != "" {
			patch.Adapter = strings.TrimSpace(*req.Adapter)
		}
		if req.AccountID != nil {
			patch.AccountID = strings.TrimSpace(*req.AccountID)
		}
		if req.Model != nil {
			patch.Model = *req.Model
		}
		if req.ReasoningEffort != nil {
			patch.ReasoningEffort = *req.ReasoningEffort
		}
		if req.CodexServiceTier != nil {
			patch.CodexServiceTier = *req.CodexServiceTier
		}
		if req.ClaudeCacheTTL != nil {
			patch.ClaudeCacheTTL = *req.ClaudeCacheTTL
		}
		// Switching harness clears any stale account binding unless the caller passed a valid account for the new adapter.
		if patch.Adapter != existing.Adapter && strings.TrimSpace(patch.AccountID) == existing.AccountID {
			patch.AccountID = ""
		}
		if len(patch.Routes) > 0 {
			routesCopy := append([]store.AgentRoute(nil), patch.Routes...)
			routesCopy[0] = patch.PrimaryRoute()
			patch.Routes = routesCopy
		}
	}
	if req.Aliases != nil {
		if *req.Aliases == nil {
			patch.Aliases = []string{}
		} else {
			patch.Aliases = *req.Aliases
		}
	}
	if req.Available != nil {
		patch.Available = *req.Available
	}
	if err := store.ValidateAgentFields(&patch); err != nil {
		return store.Agent{}, err
	}
	if err := s.validateAgentRoutes(ctx, &patch); err != nil {
		return store.Agent{}, err
	}
	return patch, nil
}

func lockAgentDisplayIdentity(target *store.Agent, resolved store.Agent) {
	base := strings.TrimSpace(resolved.DisplayName)
	if base == "" {
		base = strings.TrimSpace(resolved.Name)
	}
	target.DisplayName = base
	if h := store.DeriveAgentMentionHandle(base); h != "" {
		target.Name = h
	} else {
		target.Name = base
	}
	target.CustomName = true
}

func applyAgentUpdateNaming(
	patch *store.Agent,
	existing store.Agent,
	req agentUpdatePayload,
	resolvedExisting store.Agent,
) {
	nameSubmitted := (req.Name != nil && strings.TrimSpace(*req.Name) != "") ||
		(req.DisplayName != nil && strings.TrimSpace(*req.DisplayName) != "")
	adapterChanged := patch.Adapter != existing.Adapter
	unchangedResolved := patch.DisplayName == resolvedExisting.DisplayName && patch.Name == resolvedExisting.Name

	if req.ResetDefaultName || (existing.CustomName && req.CustomName != nil && !*req.CustomName) {
		patch.CustomName = false
		if minName := store.MinimalAdapterName(patch.Adapter); minName != "" {
			patch.Name = minName
			patch.DisplayName = minName
		}
		return
	}
	if req.CustomName != nil && *req.CustomName {
		// Honor explicit rename intent unconditionally (e.g. renaming "Inky" to "砚砚" in English UI).
		if !existing.CustomName && !nameSubmitted {
			lockAgentDisplayIdentity(patch, resolvedExisting)
			return
		}
		patch.CustomName = true
		return
	}
	if existing.CustomName {
		patch.CustomName = true
		return
	}
	// Keep default-following semantics when the caller omitted name fields or echoed back
	// the currently active resolved name unchanged — except when switching harness, where we
	// preserve the member's visible name instead of mutating it to the new harness's default.
	if !nameSubmitted || unchangedResolved {
		if adapterChanged {
			lockAgentDisplayIdentity(patch, resolvedExisting)
			return
		}
		patch.CustomName = false
		if minName := store.MinimalAdapterName(patch.Adapter); minName != "" {
			patch.Name = minName
			patch.DisplayName = minName
		} else {
			patch.Name = existing.Name
			patch.DisplayName = existing.DisplayName
		}
		return
	}
	patch.CustomName = true
}

func (s *Server) handleUpdateAgentProfile(w http.ResponseWriter, r *http.Request) {
	id := strings.TrimSpace(r.PathValue("id"))
	var patch store.AgentProfilePatch
	if err := decodeJSON(r, &patch); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	if patch.ByAgent || isAgentOrCLIRequest(r) {
		writeErr(w, http.StatusLocked, errors.New("Agent 不能直接写成员画像，请提交 evolution.apply 提案"))
		return
	}
	updated, err := s.store.UpdateAgentProfile(r.Context(), id, patch)
	if err != nil {
		s.writeAgentProfileError(w, err, updated)
		return
	}
	style, _ := s.store.GetUIStyle(r.Context())
	s.publishAgentsChanged(r.Context(), nil)
	writeJSON(w, http.StatusOK, s.resolveAgentWithReadiness(r.Context(), updated, style))
}

// writeAgentProfileError maps profile lock/conflict/validation errors to their
// contract status codes. Conflicts include the current version and content.
func (s *Server) writeAgentProfileError(w http.ResponseWriter, err error, current store.Agent) {
	switch {
	case errors.Is(err, store.ErrAgentProfileLocked):
		writeErr(w, http.StatusLocked, err)
	case errors.Is(err, store.ErrAgentProfileConflict):
		fields := map[string]any{}
		if current.ID != "" {
			fields["currentVersion"] = current.Profile.Version
			fields["currentProfile"] = current.Profile
		}
		writeErrWithFields(w, http.StatusConflict, err, fields)
	case errors.Is(err, store.ErrAgentProfileBadRequest):
		writeErr(w, http.StatusBadRequest, err)
	default:
		writeStoreErr(w, err)
	}
}

// handleGetAgentProfileHistory returns the dedicated snapshot history for one agent.
// Ordinary member lists and SSE never include history bodies.
func (s *Server) handleGetAgentProfileHistory(w http.ResponseWriter, r *http.Request) {
	id := strings.TrimSpace(r.PathValue("id"))
	view, err := s.store.GetAgentProfileHistory(r.Context(), id)
	if err != nil {
		writeErrOrNotFound(w, http.StatusInternalServerError, err)
		return
	}
	writeJSON(w, http.StatusOK, view)
}

// handleRestoreAgentProfile restores selected fields from a persisted snapshot.
func (s *Server) handleRestoreAgentProfile(w http.ResponseWriter, r *http.Request) {
	id := strings.TrimSpace(r.PathValue("id"))
	var req store.ProfileRestoreRequest
	if err := decodeJSON(r, &req); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	req.ByAgent = req.ByAgent || isAgentOrCLIRequest(r)
	updated, err := s.store.RestoreAgentProfile(r.Context(), id, req)
	if err != nil {
		if errors.Is(err, store.ErrAgentProfileConflict) {
			if fresh, ferr := s.store.ReloadAgentProfile(r.Context(), id); ferr == nil {
				updated = fresh
			}
		}
		s.writeAgentProfileError(w, err, updated)
		return
	}
	style, _ := s.store.GetUIStyle(r.Context())
	s.publishAgentsChanged(r.Context(), nil)
	writeJSON(w, http.StatusOK, s.resolveAgentWithReadiness(r.Context(), updated, style))
}

func (s *Server) validateAgentAccountBinding(ctx context.Context, adapter, accountID string) error {
	accountID = strings.TrimSpace(accountID)
	if accountID == "" || s.accountsManager() == nil {
		return nil
	}
	acc, ok := s.accountsManager().GetAccountView(ctx, accountID)
	if !ok {
		return errors.New("所选账号不存在或已被移除")
	}
	if strings.HasPrefix(accountID, accounts.ProviderKeyBindingPrefix) {
		adp := strings.ToLower(strings.TrimSpace(adapter))
		for _, cap := range s.accountsManager().Capabilities() {
			if cap.ID == adp && cap.AcceptsAPIProviders {
				return nil
			}
		}
		return errors.New("当前 CLI 不支持绑定 API 服务商密钥")
	}
	if !strings.EqualFold(acc.Adapter, strings.TrimSpace(adapter)) {
		return errors.New("所选账号与当前 CLI 不匹配")
	}
	return nil
}

func (s *Server) deleteAgentCascade(ctx context.Context, id string) error {
	cleanup, err := s.store.DeleteAgentWithCleanup(ctx, id)
	if err != nil {
		return err
	}
	if s.engine != nil {
		s.engine.OnAgentDeleted(ctx, id, cleanup)
	}
	if cleanup.SchedulesAffected {
		s.publishSchedulesChanged()
	}
	if mgr := s.loadedCompanionMgr(); mgr != nil {
		_ = mgr.HandleAgentDeleted(ctx, id)
	}
	if fm := s.friendsManager(); fm != nil {
		fm.HandleAgentDeleted(id)
	}
	s.clearDeletedAgentFromMemory(ctx, id)
	s.publishAgentsChanged(ctx, nil)
	return nil
}

func (s *Server) handleDeleteAgent(w http.ResponseWriter, r *http.Request) {
	id := strings.TrimSpace(r.PathValue("id"))
	if err := s.deleteAgentCascade(r.Context(), id); err != nil {
		writeErrOrNotFound(w, http.StatusInternalServerError, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}
