package engine

import (
	"context"
	"sync"
	"testing"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/store"
)

func TestStartGroupTurnWorkingHeartbeatAndOrderedStop(t *testing.T) {
	t.Parallel()

	e := &Engine{}
	e.hooks.turns.groupWorkingHeartbeat = 20 * time.Millisecond

	var mu sync.Mutex
	var events []bool
	started := make(chan struct{}, 1)
	refreshed := make(chan struct{}, 1)
	finished := make(chan struct{}, 1)

	e.SetGroupTurnHooks(func(ctx context.Context, topicID string, agent store.Agent, working bool) {
		mu.Lock()
		events = append(events, working)
		trueCount := 0
		for _, w := range events {
			if w {
				trueCount++
			}
		}
		mu.Unlock()
		if working {
			if trueCount == 1 {
				select {
				case started <- struct{}{}:
				default:
				}
			}
			if trueCount >= 3 {
				select {
				case refreshed <- struct{}{}:
				default:
				}
			}
			return
		}
		select {
		case finished <- struct{}{}:
		default:
		}
	}, nil)

	stop := e.startGroupTurnWorking("topic-1", store.Agent{ID: "banban", Name: "斑斑"})
	select {
	case <-started:
	case <-time.After(time.Second):
		t.Fatal("timed out waiting for initial working=true")
	}
	select {
	case <-refreshed:
	case <-time.After(time.Second):
		t.Fatal("timed out waiting for heartbeat refresh working=true")
	}

	// Idempotent stop must emit exactly one trailing working=false after all working=true calls.
	stop()
	stop()
	select {
	case <-finished:
	case <-time.After(time.Second):
		t.Fatal("timed out waiting for trailing working=false")
	}

	// Allow any stray ticker ticks to prove nothing fires after stop.
	time.Sleep(60 * time.Millisecond)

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
