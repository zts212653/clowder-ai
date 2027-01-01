package server

import (
	"context"
	"errors"
	"strings"

	"github.com/meow-club/clowder-ai-air/internal/store"
)

type topicLoopPatch struct {
	modeChange         bool
	targetMode         bool
	freshModeChange    bool
	targetFreshMode    bool
	goalChanged        bool
	nextGoal           string
	freshPromptChanged bool
	nextFreshPrompt    string
}

func validateTopicLoopPatch(existing store.Topic, body topicUpdatePayload, leadCleared bool) (topicLoopPatch, error) {
	p := topicLoopPatch{
		targetMode:      existing.EndlessMode,
		targetFreshMode: existing.FreshLoopMode,
	}
	if body.EndlessMode != nil {
		p.modeChange, p.targetMode = true, *body.EndlessMode
	} else if leadCleared && existing.EndlessMode {
		p.modeChange, p.targetMode = true, false
	}
	if body.FreshLoopMode != nil {
		p.freshModeChange, p.targetFreshMode = true, *body.FreshLoopMode
	} else if leadCleared && existing.FreshLoopMode {
		p.freshModeChange, p.targetFreshMode = true, false
	}
	if p.modeChange && p.targetMode && p.freshModeChange && p.targetFreshMode {
		return p, errors.New("RSI 模式与冷启循环不能同时开启")
	}
	if body.EndlessGoal != nil {
		p.goalChanged = true
		p.nextGoal = strings.TrimSpace(strings.ReplaceAll(*body.EndlessGoal, "\r\n", "\n"))
		if err := store.CheckMaxRunes("endlessGoal", p.nextGoal, store.MaxSummaryRunes); err != nil {
			return p, err
		}
	}
	if body.FreshLoopPrompt != nil {
		p.freshPromptChanged = true
		p.nextFreshPrompt = strings.TrimSpace(strings.ReplaceAll(*body.FreshLoopPrompt, "\r\n", "\n"))
		if err := store.CheckMaxRunes("freshLoopPrompt", p.nextFreshPrompt, store.MaxPromptRunes); err != nil {
			return p, err
		}
	}
	archived := (body.Archived != nil && *body.Archived) || (body.Archived == nil && existing.Archived)
	noLead := (body.LeadAgentID != nil && strings.TrimSpace(*body.LeadAgentID) == "") ||
		(body.LeadAgentID == nil && strings.TrimSpace(existing.LeadAgentID) == "")
	if p.modeChange && p.targetMode {
		if archived {
			return p, errors.New("话题已归档，无法开启 RSI 模式")
		}
		if noLead {
			return p, errors.New("开启 RSI 模式必须先指定统筹成员")
		}
	}
	if p.freshModeChange && p.targetFreshMode {
		if archived {
			return p, errors.New("话题已归档，无法开启冷启循环")
		}
		if noLead {
			return p, errors.New("开启冷启循环必须先指定统筹成员")
		}
	}
	return p, nil
}

func (s *Server) applyTopicLoopPatch(ctx context.Context, id string, updated store.Topic, p topicLoopPatch) (store.Topic, error) {
	var err error
	if p.modeChange {
		updated, err = s.store.SetTopicEndlessMode(ctx, id, p.targetMode)
		if err != nil {
			return updated, err
		}
		if p.targetMode {
			s.revokeElevateTopic(id)
		}
	}
	if p.goalChanged {
		updated, err = s.store.SetTopicEndlessGoalManual(ctx, id, p.nextGoal)
		if err != nil {
			return updated, err
		}
	}
	if p.freshPromptChanged {
		updated, err = s.store.SetTopicFreshLoopPrompt(ctx, id, p.nextFreshPrompt)
		if err != nil {
			return updated, err
		}
	}
	if p.freshModeChange {
		updated, err = s.store.SetTopicFreshLoopMode(ctx, id, p.targetFreshMode)
		if err != nil {
			return updated, err
		}
		if p.targetFreshMode {
			s.revokeElevateTopic(id)
		}
	}
	return updated, nil
}

func (s *Server) applyTopicLoopTransitions(ctx context.Context, wasEndless, wasFreshLoop bool, prevLeadID, prevFreshPrompt string, updated store.Topic) store.Topic {
	updated = s.applyTopicEndlessTransition(ctx, wasEndless, prevLeadID, updated)
	leadChanged := updated.FreshLoopMode && updated.LeadAgentID != "" && updated.LeadAgentID != prevLeadID
	promptFilled := updated.FreshLoopMode && prevFreshPrompt == "" && strings.TrimSpace(updated.FreshLoopPrompt) != ""
	if (!wasFreshLoop && updated.FreshLoopMode) || leadChanged || promptFilled {
		if leadChanged || (!wasFreshLoop && updated.FreshLoopMode) {
			s.engine.CancelEndlessTimer(updated.ID)
		}
		if _, sErr := s.engine.StartFreshLoopTopic(context.Background(), updated.ID); sErr == nil {
			if refreshed, gErr := s.store.GetTopic(ctx, updated.ID); gErr == nil {
				return refreshed
			}
		}
	} else if wasFreshLoop && !updated.FreshLoopMode && !updated.EndlessMode {
		s.engine.OnEndlessDisabled(updated.ID)
		if refreshed, gErr := s.store.GetTopic(ctx, updated.ID); gErr == nil {
			return refreshed
		}
	}
	return updated
}
