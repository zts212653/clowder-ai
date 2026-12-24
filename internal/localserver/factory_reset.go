package localserver

import (
	"context"
	"errors"

	"github.com/meow-club/clowder-ai-air/internal/handoff"
	"github.com/meow-club/clowder-ai-air/internal/procutil"
	"github.com/meow-club/clowder-ai-air/internal/server"
)

type ResetTopic = handoff.ResetTopic

// BeginFactoryReset excludes a simultaneous hot handover and blocks new turns
// until shutdown. Call resume if the cold relaunch cannot be scheduled.
func (inst *Instance) BeginFactoryReset(ctx context.Context, db string) ([]ResetTopic, func(), error) {
	inst.handoverMu.Lock()
	if inst.eng == nil || !procutil.SamePath(db, inst.dataPath) || inst.handoverActive || inst.handedOff.Load() {
		inst.handoverMu.Unlock()
		return nil, nil, errors.New("backend unavailable or handing over")
	}
	ids := inst.eng.ActiveTopicIDs()
	if len(ids) == 0 {
		var resume func()
		ids, resume = inst.eng.PauseForReset()
		if resume != nil {
			inst.handoverActive = true
			inst.handoverMu.Unlock()
			return nil, func() { inst.handoverMu.Lock(); resume(); inst.handoverActive = false; inst.handoverMu.Unlock() }, nil
		}
	}
	inst.handoverMu.Unlock()
	topics := make([]ResetTopic, 0, len(ids))
	for _, id := range ids {
		topics = append(topics, ResetTopic{ID: id, Title: inst.topicTitle(ctx, id), Status: "working"})
	}
	return topics, nil, nil
}

func (inst *Instance) handleLocalBeginFactoryReset(ctx context.Context, db string) (server.BeginFactoryResetResult, error) {
	if db == "" {
		db = inst.dataPath
	}
	topics, resume, err := inst.BeginFactoryReset(ctx, db)
	if err != nil {
		return server.BeginFactoryResetResult{}, err
	}
	if len(topics) > 0 {
		return server.BeginFactoryResetResult{Paused: false, WorkingTopics: topics}, nil
	}
	inst.handoverMu.Lock()
	inst.resetResumeFn = resume
	inst.handoverMu.Unlock()
	return server.BeginFactoryResetResult{Paused: true}, nil
}

func (inst *Instance) handleLocalResumeFactoryReset(_ context.Context) error {
	inst.handoverMu.Lock()
	resume := inst.resetResumeFn
	inst.resetResumeFn = nil
	inst.handoverMu.Unlock()
	if resume != nil {
		resume()
	}
	return nil
}
