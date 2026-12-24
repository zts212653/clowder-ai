package server

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"slices"
	"sort"
	"strings"

	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

var errInvalidTopicInput = errors.New("invalid topic input")

func writeTopicValidationErr(w http.ResponseWriter, err error) {
	if errors.Is(err, errInvalidTopicInput) {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	writeErr(w, http.StatusInternalServerError, err)
}

func validateTopicPatchStatus(raw store.TopicStatus) (store.TopicStatus, error) {
	status := store.TopicStatus(strings.TrimSpace(string(raw)))
	if !status.IsValid() {
		return "", fmt.Errorf(
			"%w: invalid topic status %q: valid statuses are idle, working, needs_reply, error (PATCH only allows idle)",
			errInvalidTopicInput, string(raw),
		)
	}
	if status != store.TopicIdle {
		return "", fmt.Errorf(
			"%w: topic status %q is managed by the engine and cannot be set via PATCH (allowed: idle)",
			errInvalidTopicInput, string(status),
		)
	}
	return status, nil
}

func (s *Server) validateTopicLeadAgentID(ctx context.Context, rawLeadID, existingLeadID string) (string, error) {
	leadID := strings.TrimSpace(rawLeadID)
	if leadID == "" {
		return "", nil
	}
	if existingLeadID != "" && leadID == strings.TrimSpace(existingLeadID) {
		// Preserve unchanged pre-existing lead on PATCH (consistent with validateTopicAgentEfforts).
		return leadID, nil
	}
	if _, err := s.store.GetAgent(ctx, leadID); errors.Is(err, store.ErrNotFound) {
		return "", fmt.Errorf("%w: unknown leadAgentId %q", errInvalidTopicInput, leadID)
	} else if err != nil {
		return "", err
	}
	return leadID, nil
}

func (s *Server) validateTopicPreferredAgentIDs(ctx context.Context, rawIDs, existingIDs []string) ([]string, error) {
	if len(rawIDs) == 0 {
		return []string{}, nil
	}
	var existingSet map[string]struct{}
	if len(existingIDs) > 0 {
		existingSet = make(map[string]struct{}, len(existingIDs))
		for _, id := range existingIDs {
			if trimmed := strings.TrimSpace(id); trimmed != "" {
				existingSet[trimmed] = struct{}{}
			}
		}
	}
	out := make([]string, 0, len(rawIDs))
	seen := make(map[string]struct{}, len(rawIDs))
	for _, rawID := range rawIDs {
		agentID := strings.TrimSpace(rawID)
		if agentID == "" {
			return nil, fmt.Errorf("%w: preferredAgentIds must not contain empty agent ID", errInvalidTopicInput)
		}
		if _, dup := seen[agentID]; dup {
			continue
		}
		seen[agentID] = struct{}{}
		if _, kept := existingSet[agentID]; !kept {
			if _, err := s.store.GetAgent(ctx, agentID); errors.Is(err, store.ErrNotFound) {
				return nil, fmt.Errorf("%w: unknown agent %q in preferredAgentIds", errInvalidTopicInput, agentID)
			} else if err != nil {
				return nil, err
			}
		}
		out = append(out, agentID)
	}
	return out, nil
}

func (s *Server) validateTopicSourceRefs(ctx context.Context, rawSourceTopicID, rawSourceMessageID string) (string, string, error) {
	sourceTopicID := strings.TrimSpace(rawSourceTopicID)
	sourceMessageID := strings.TrimSpace(rawSourceMessageID)
	if sourceTopicID != "" {
		if _, err := s.store.GetTopic(ctx, sourceTopicID); errors.Is(err, store.ErrNotFound) {
			return "", "", fmt.Errorf("%w: unknown sourceTopicId %q", errInvalidTopicInput, sourceTopicID)
		} else if err != nil {
			return "", "", err
		}
	}
	if sourceMessageID != "" {
		msg, err := s.store.GetMessage(ctx, sourceMessageID)
		if errors.Is(err, store.ErrNotFound) {
			return "", "", fmt.Errorf("%w: unknown sourceMessageId %q", errInvalidTopicInput, sourceMessageID)
		}
		if err != nil {
			return "", "", err
		}
		if sourceTopicID != "" && msg.TopicID != sourceTopicID {
			return "", "", fmt.Errorf(
				"%w: sourceMessageId %q does not belong to sourceTopicId %q",
				errInvalidTopicInput, sourceMessageID, sourceTopicID,
			)
		}
	}
	return sourceTopicID, sourceMessageID, nil
}

func (s *Server) validateTopicAgentEfforts(ctx context.Context, efforts map[string]string, existing map[string]string) error {
	if len(efforts) == 0 {
		return nil
	}
	keys := make([]string, 0, len(efforts))
	for k := range efforts {
		keys = append(keys, k)
	}
	sort.Strings(keys)

	for _, rawKey := range keys {
		agentID := strings.TrimSpace(rawKey)
		effort := strings.TrimSpace(efforts[rawKey])
		if effort == "" {
			// Empty value clears any override for this agent.
			continue
		}
		if agentID == "" {
			return fmt.Errorf("%w: agentEfforts key must not be empty", errInvalidTopicInput)
		}
		if existing != nil && strings.TrimSpace(existing[agentID]) == effort {
			// Preserve unchanged pre-existing overrides on PATCH (e.g., after an agent is deleted or switched models).
			continue
		}
		agent, err := s.store.GetAgent(ctx, agentID)
		if errors.Is(err, store.ErrNotFound) {
			return fmt.Errorf("%w: unknown agent %q in agentEfforts", errInvalidTopicInput, agentID)
		}
		if err != nil {
			return err
		}
		levels := s.supportedAgentEffortLevels(agent)
		if len(levels) == 0 {
			return fmt.Errorf(
				"%w: agent %q (adapter %q) does not support effort overrides",
				errInvalidTopicInput, agentID, agent.Adapter,
			)
		}
		if !slices.Contains(levels, effort) {
			return fmt.Errorf(
				"%w: invalid effort %q for agent %q: allowed values are %s",
				errInvalidTopicInput, effort, agentID, strings.Join(levels, ", "),
			)
		}
	}
	return nil
}

func (s *Server) supportedAgentEffortLevels(agent store.Agent) []string {
	s.harnessState.mu.Lock()
	cached := s.harnessState.cache
	s.harnessState.mu.Unlock()
	return resolveHarnessEffortLevels(cached, agent.Adapter, agent.Model)
}

func resolveHarnessEffortLevels(cached []runtime.DetectedHarness, adapter, model string) []string {
	adapter = strings.TrimSpace(adapter)
	model = strings.TrimSpace(model)
	if adapter == "" {
		return nil
	}
	for _, h := range cached {
		if !strings.EqualFold(strings.TrimSpace(h.ID), adapter) {
			continue
		}
		opt := findEffectiveHarnessModelOption(h, model)
		if opt != nil {
			if len(opt.EffortLevels) > 0 {
				return opt.EffortLevels
			}
			if model != "" && strings.TrimSpace(opt.DefaultEffort) == "" && harnessHasPerModelEfforts(h) {
				return nil
			}
		}
		if len(h.DefaultEffortLevels) > 0 {
			return h.DefaultEffortLevels
		}
		break
	}
	if spec, ok := runtime.FindSpec(adapter); ok && len(spec.DefaultEffortLevels) > 0 {
		return spec.DefaultEffortLevels
	}
	return nil
}

func findEffectiveHarnessModelOption(h runtime.DetectedHarness, explicitModel string) *runtime.ModelOption {
	if explicitModel != "" {
		for i := range h.ModelOptions {
			if strings.EqualFold(strings.TrimSpace(h.ModelOptions[i].ID), explicitModel) {
				return &h.ModelOptions[i]
			}
		}
		return nil
	}
	if defID := strings.TrimSpace(h.DefaultModel); defID != "" {
		for i := range h.ModelOptions {
			if strings.EqualFold(strings.TrimSpace(h.ModelOptions[i].ID), defID) {
				return &h.ModelOptions[i]
			}
		}
	}
	for i := range h.ModelOptions {
		if h.ModelOptions[i].IsDefault {
			return &h.ModelOptions[i]
		}
	}
	return nil
}

func harnessHasPerModelEfforts(h runtime.DetectedHarness) bool {
	for _, opt := range h.ModelOptions {
		if len(opt.EffortLevels) > 0 {
			return true
		}
	}
	return false
}
