package runtime

import (
	"context"
	"encoding/json"
	"slices"
	"time"
)

// claudeBackground follows the tasks Claude Code keeps running behind a turn. The CLI
// reports them only while stdin stays open, so closing it at the first result loses them.
type claudeBackground struct {
	running    []claudeBackgroundTask // latest full list announced by the CLI
	unreported map[string]bool        // finished runs Claude has not answered for yet
	held       bool                   // the answer is complete; the turn is open only for unreported
}

type claudeBackgroundTask struct {
	RunID        string `json:"run_id"`
	Description  string `json:"description"`
	ParentTaskID string `json:"parent_task_id"`
}

func (b *claudeBackground) observe(env *claudeStreamEnvelope) {
	switch {
	case env.fromBackgroundTask():
		delete(b.unreported, env.Origin.RunID)
	case env.Type == "user" && env.IsReplay:
		b.held = false // Claude moved on to a new message
	case env.Subtype == "background_tasks_changed":
		// A subagent's own tasks report to the subagent, never to the main conversation.
		var tasks []claudeBackgroundTask
		_ = json.Unmarshal(env.Tasks, &tasks)
		b.running = slices.DeleteFunc(tasks, func(t claudeBackgroundTask) bool { return t.ParentTaskID != "" })
	case env.Subtype == "task_notification" && env.Status != "stopped":
		// Foreground subagents raise this frame too but are never listed; stopped tasks get no follow-up.
		if slices.ContainsFunc(b.running, func(t claudeBackgroundTask) bool { return t.RunID == env.RunID }) {
			if b.unreported == nil {
				b.unreported = map[string]bool{}
			}
			b.unreported[env.RunID] = true
		}
	}
}

func (b *claudeBackground) descriptions() []string {
	out := make([]string, len(b.running))
	for i, t := range b.running {
		out[i] = t.Description
	}
	return out
}

// holdForBackground keeps the turn open past a result when background work would
// otherwise be lost, and reports whether it did: it waits up to grace for Claude to
// follow up on a finished task, or asks it to settle the ones still running.
func (h *claudeRunHandle) holdForBackground(bg *claudeBackground, grace time.Duration) bool {
	h.mu.Lock()
	idle := !h.closed.Load() && h.sawInitialReplay && len(h.pendingSteers) == 0
	bg.held = idle && len(bg.unreported) > 0
	if bg.held {
		h.stopReportTimerLocked()
		var timer *time.Timer
		timer = time.AfterFunc(grace, func() {
			h.mu.Lock()
			defer h.mu.Unlock()
			if h.reportTimer == timer {
				h.endTurnLocked()
			}
		})
		h.reportTimer = timer
	}
	h.mu.Unlock()
	if bg.held || !idle || len(bg.running) == 0 || h.backgroundPrompt == nil {
		return bg.held
	}
	// Outside h.mu: the engine takes its own lock in here.
	ask := h.backgroundPrompt(bg.descriptions())
	return ask != "" && h.Steer(context.Background(), ask) == nil
}

// markQueryStarted drops the follow-up deadline: Claude is answering, which ends in another result.
func (h *claudeRunHandle) markQueryStarted() {
	h.mu.Lock()
	h.stopReportTimerLocked()
	h.mu.Unlock()
}

func (h *claudeRunHandle) stopReportTimerLocked() {
	if h.reportTimer != nil {
		h.reportTimer.Stop()
		h.reportTimer = nil
	}
}
