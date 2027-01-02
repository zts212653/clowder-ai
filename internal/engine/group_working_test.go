package engine

import (
	"context"
	"sync"
	"testing"
	"testing/synctest"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/store"
)

func TestStartGroupTurnWorkingHeartbeatAndOrderedStop(t *testing.T) {
	t.Parallel()
	synctest.Test(t, func(t *testing.T) {
		e := &Engine{}
		e.hooks.turns.groupWorkingHeartbeat = 20 * time.Millisecond

		var mu sync.Mutex
		var events []bool

		e.SetGroupTurnHooks(func(ctx context.Context, topicID string, agent store.Agent, working bool) {
			mu.Lock()
			events = append(events, working)
			mu.Unlock()
		}, nil)

		stop := e.startGroupTurnWorking("topic-1", store.Agent{ID: "banban", Name: "斑斑"})
		synctest.Wait()
		// Advance past 2 heartbeat intervals so initial + 2 heartbeats fire deterministically.
		time.Sleep(45 * time.Millisecond)
		synctest.Wait()

		// Idempotent stop must emit exactly one trailing working=false after all working=true calls.
		stop()
		stop()
		synctest.Wait()

		// Advance past several more intervals to prove nothing fires after stop.
		time.Sleep(100 * time.Millisecond)
		synctest.Wait()

		mu.Lock()
		defer mu.Unlock()
		if len(events) < 4 {
			t.Fatalf("expected >=4 events (initial + >=2 heartbeats + final false), got %v", events)
		}
		for i := 0; i < len(events)-1; i++ {
			if !events[i] {
				t.Fatalf("unexpected working=false at index %d before end: %v", i, events)
			}
		}
		if events[len(events)-1] {
			t.Fatalf("expected final event to be working=false, got %v", events)
		}
	})
}

func TestStartGroupTurnWorkingStopCancelsInFlightHeartbeat(t *testing.T) {
	t.Parallel()

	e := &Engine{}
	e.hooks.turns.groupWorkingHeartbeat = 10 * time.Millisecond

	inFlight := make(chan struct{})
	canceled := make(chan struct{})
	finished := make(chan struct{})
	var firstDone sync.Once

	e.SetGroupTurnHooks(func(ctx context.Context, topicID string, agent store.Agent, working bool) {
		if working {
			firstDone.Do(func() {
				close(inFlight)
				<-ctx.Done()
				close(canceled)
			})
			return
		}
		close(finished)
	}, nil)

	stop := e.startGroupTurnWorking("topic-2", store.Agent{ID: "banban", Name: "斑斑"})
	select {
	case <-inFlight:
	case <-time.After(time.Second):
		t.Fatal("timed out waiting for in-flight working=true")
	}

	stop()
	select {
	case <-canceled:
	case <-time.After(time.Second):
		t.Fatal("expected stop() to cancel in-flight working=true context")
	}
	select {
	case <-finished:
	case <-time.After(time.Second):
		t.Fatal("expected working=false after in-flight working=true returns")
	}
}
