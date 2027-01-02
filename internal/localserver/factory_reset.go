package localserver

import (
	"context"
	"errors"
	"log"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/handoff"
	"github.com/meow-club/clowder-ai-air/internal/procutil"
	"github.com/meow-club/clowder-ai-air/internal/server"
)

type ResetTopic = handoff.ResetTopic

// factoryResetPauseLease bounds how long a remote factory-reset pause can remain
// armed without a matching resume or shutdown (e.g. if the desktop shell crashes
// between begin and writing the reset marker).
var factoryResetPauseLease = 30 * time.Second

// BeginFactoryReset excludes a simultaneous hot handover and blocks new turns
// until shutdown. Call resume if the cold relaunch cannot be scheduled.
func (inst *Instance) BeginFactoryReset(ctx context.Context, db string) ([]ResetTopic, func(), error) {
	inst.handoverMu.Lock()
	if inst.eng == nil || !procutil.SamePath(db, inst.dataPath) || inst.handoverActive || inst.HandedOff() {
		inst.handoverMu.Unlock()
		return nil, nil, errors.New("backend unavailable or handing over")
	}
	ids := inst.eng.ActiveTopicIDs()
	var resumeFn func()
	if len(ids) == 0 {
		var resume func()
		ids, resume = inst.eng.PauseForReset()
		if resume != nil {
			inst.handoverActive = true
			resumeFn = func() {
				inst.handoverMu.Lock()
				defer inst.handoverMu.Unlock()
				resume()
				inst.handoverActive = false
			}
		}
	}
	inst.handoverMu.Unlock()
	if resumeFn != nil {
		return nil, resumeFn, nil
	}
	topics := make([]ResetTopic, 0, len(ids))
	for _, id := range ids {
		topics = append(topics, ResetTopic{ID: id, Title: inst.topicTitle(ctx, id), Status: "working"})
	}
	return topics, nil, nil
}

func (inst *Instance) handleLocalBeginFactoryReset(ctx context.Context, db string) (server.BeginFactoryResetResult, error) {
	if !inst.managedByDesktop {
		return server.BeginFactoryResetResult{}, handoff.ErrDesktopManagedRequired
	}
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
	if inst.resetLeaseTimer != nil {
		inst.resetLeaseTimer.Stop()
	}
	inst.resetLeaseGen++
	gen := inst.resetLeaseGen
	inst.resetResumeFn = resume
	lease := factoryResetPauseLease
	if lease > 0 {
		inst.resetLeaseTimer = time.AfterFunc(lease, func() {
			inst.expireFactoryResetLease(gen)
		})
	}
	inst.handoverMu.Unlock()
	return server.BeginFactoryResetResult{Paused: true}, nil
}

func (inst *Instance) handleLocalResumeFactoryReset(_ context.Context) error {
	if !inst.managedByDesktop {
		return handoff.ErrDesktopManagedRequired
	}
	inst.handoverMu.Lock()
	resume := inst.resetResumeFn
	inst.resetResumeFn = nil
	inst.resetLeaseGen++
	if inst.resetLeaseTimer != nil {
		inst.resetLeaseTimer.Stop()
		inst.resetLeaseTimer = nil
	}
	inst.handoverMu.Unlock()
	if resume != nil {
		resume()
	}
	return nil
}

func (inst *Instance) expireFactoryResetLease(gen uint64) {
	inst.handoverMu.Lock()
	if inst.resetLeaseGen != gen || inst.resetResumeFn == nil {
		inst.handoverMu.Unlock()
		return
	}
	resume := inst.resetResumeFn
	inst.resetResumeFn = nil
	inst.resetLeaseTimer = nil
	inst.handoverMu.Unlock()
	log.Printf("warn: factory reset pause lease expired after %s; auto-resuming server", factoryResetPauseLease)
	resume()
}

func (inst *Instance) stopResetLeaseTimer() {
	inst.handoverMu.Lock()
	defer inst.handoverMu.Unlock()
	inst.resetLeaseGen++
	if inst.resetLeaseTimer != nil {
		inst.resetLeaseTimer.Stop()
		inst.resetLeaseTimer = nil
	}
}
