package engine

import (
	"context"
	"time"
)

// engineTaskState tracks active async engine tasks under Engine.mu so Wait/WaitContext
// synchronize safely with concurrent task starts without sync.WaitGroup 0->1 races.
type engineTaskState struct {
	active int
	idleCh chan struct{}
}

func (e *Engine) trackTaskLocked() {
	if e.tasks.active == 0 {
		e.tasks.idleCh = make(chan struct{})
	}
	e.tasks.active++
}

func (e *Engine) startTask() bool {
	e.mu.Lock()
	expired := e.expirePlannedRestartLocked(time.Now().UTC())
	if e.handover.shuttingDown {
		e.mu.Unlock()
		if expired {
			e.deleteExpiredPlannedRestartSetting()
		}
		return false
	}
	e.trackTaskLocked()
	e.mu.Unlock()
	if expired {
		e.deleteExpiredPlannedRestartSetting()
	}
	return true
}

func (e *Engine) finishTask() {
	e.mu.Lock()
	e.tasks.active--
	if e.tasks.active < 0 {
		e.mu.Unlock()
		panic("engine: negative active task counter")
	}
	if e.tasks.active == 0 && e.tasks.idleCh != nil {
		close(e.tasks.idleCh)
		e.tasks.idleCh = nil
	}
	e.mu.Unlock()
}

func (e *Engine) Wait() {
	_ = e.WaitContext(nil)
}

// WaitContext waits for all in-flight engine goroutines to exit or until ctx expires.
func (e *Engine) WaitContext(ctx context.Context) error {
	for {
		e.mu.Lock()
		if e.tasks.active == 0 {
			e.mu.Unlock()
			return nil
		}
		ch := e.tasks.idleCh
		e.mu.Unlock()
		if ctx == nil {
			<-ch
			continue
		}
		select {
		case <-ch:
		case <-ctx.Done():
			return ctx.Err()
		}
	}
}
