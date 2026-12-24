package engine

import (
	"sync"
	"testing"
	"time"
)

func TestBrokerLaggedOverflowEmitsResyncAndRecovers(t *testing.T) {
	t.Parallel()
	b := newBrokerWithBuffer(8)

	fastCh, unsubFast := b.Subscribe("topic-1")
	defer unsubFast()
	slowCh, unsubSlow := b.Subscribe("topic-1")
	defer unsubSlow()

	fastAck := make(chan struct{}, 1)
	fastDone := make(chan int, 1)
	go func() {
		count := 0
		for ev := range fastCh {
			if ev.Type == "resync" {
				t.Errorf("fast subscriber unexpectedly received resync: %+v", ev)
			}
			count++
			select {
			case fastAck <- struct{}{}:
			default:
			}
			if ev.Type == "message_done" {
				fastDone <- count
				return
			}
		}
	}()

	// Overflow slowCh completely while fastCh consumes each event; final event is message_done
	// and NO further events arrive.
	for i := 1; i <= 20; i++ {
		b.Publish("topic-1", SSEEvent{
			Type: "delta",
			Data: map[string]any{"messageId": "m1", "text": "x", "rev": i},
		})
		<-fastAck
	}
	b.Publish("topic-1", SSEEvent{
		Type: "message_done",
		Data: map[string]any{"id": "m1"},
	})

	select {
	case n := <-fastDone:
		if n != 21 {
			t.Fatalf("fast subscriber expected 21 events, got %d", n)
		}
	case <-time.After(2 * time.Second):
		t.Fatalf("timed out waiting for fast subscriber")
	}

	// Slow subscriber wakes up after burst ends and MUST receive resync even with no further publishes.
	select {
	case ev := <-slowCh:
		if ev.Type != "resync" {
			t.Fatalf("slow subscriber expected resync after overflow, got %+v", ev)
		}
		data, ok := ev.Data.(map[string]any)
		if !ok || data["reason"] != "lagged" || data["topicId"] != "topic-1" {
			t.Fatalf("unexpected resync payload: %+v", ev.Data)
		}
	case <-time.After(time.Second):
		t.Fatalf("timed out waiting for slow subscriber resync event")
	}

	// Channel should be empty right after draining the single resync frame.
	select {
	case extra := <-slowCh:
		t.Fatalf("expected only a single resync event queued, got extra: %+v", extra)
	default:
	}

	// Publishing after slow subscriber consumed resync resumes normal delivery.
	b.Publish("topic-1", SSEEvent{Type: "topic_updated", Data: map[string]any{"id": "topic-1"}})
	select {
	case ev := <-slowCh:
		if ev.Type != "topic_updated" {
			t.Fatalf("expected normal delivery after resync consumed, got %+v", ev)
		}
	case <-time.After(time.Second):
		t.Fatalf("timed out waiting for resumed event delivery")
	}
}

func TestBrokerGlobalOverflowEmitsGlobalScopeResync(t *testing.T) {
	t.Parallel()
	b := newBrokerWithBuffer(4)
	ch, unsub := b.Subscribe(GlobalTopicKey)
	defer unsub()

	for i := 0; i < 10; i++ {
		b.Publish(GlobalTopicKey, SSEEvent{Type: "topic_updated", Data: map[string]any{"n": i}})
	}

	select {
	case ev := <-ch:
		if ev.Type != "resync" {
			t.Fatalf("expected resync on global overflow, got %+v", ev)
		}
		data, ok := ev.Data.(map[string]any)
		if !ok || data["scope"] != "global" || data["reason"] != "lagged" {
			t.Fatalf("unexpected global resync payload: %+v", ev.Data)
		}
	case <-time.After(time.Second):
		t.Fatalf("timed out waiting for global resync")
	}
}

func TestBrokerConcurrentPublishAndSubscribeRaceFree(t *testing.T) {
	t.Parallel()
	b := newBrokerWithBuffer(4)
	ch, unsub := b.Subscribe("topic-race")
	defer unsub()

	doneRead := make(chan struct{})
	go func() {
		defer close(doneRead)
		for i := 0; i < 40; i++ {
			select {
			case <-ch:
			case <-time.After(50 * time.Millisecond):
				return
			}
		}
	}()

	var wg sync.WaitGroup
	for g := 0; g < 4; g++ {
		wg.Add(1)
		go func(id int) {
			defer wg.Done()
			for i := 0; i < 50; i++ {
				b.Publish("topic-race", SSEEvent{Type: "delta", Data: map[string]any{"g": id, "i": i}})
			}
		}(g)
	}
	wg.Wait()
	<-doneRead
}
