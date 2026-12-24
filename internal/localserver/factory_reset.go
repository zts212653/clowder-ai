package localserver

import (
	"context"
	"errors"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
)

type ResetTopic struct {
	ID     string `json:"id"`
	Title  string `json:"title"`
	Status string `json:"status"`
}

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
		topics = append(topics, ResetTopic{id, inst.topicTitle(ctx, id), "working"})
	}
	return topics, nil, nil
}
