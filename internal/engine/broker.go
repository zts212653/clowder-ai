package engine

import (
	"sync"
)

type SSEEvent struct {
	Type string `json:"type"`
	Data any    `json:"data"`
}

// GlobalTopicKey is the broker subscription key for workspace-wide topic updates
// (unread counts, status transitions across background topics).
const GlobalTopicKey = "*"

const defaultBrokerSubBuffer = 256

type brokerSub struct {
	mu     sync.Mutex
	ch     chan SSEEvent
	lagged bool
}

func (s *brokerSub) send(threadID string, ev SSEEvent) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.lagged {
		// Wait until the consumer drains the pending resync event before resuming
		// normal delivery so burst traffic does not refill the queue with stale deltas.
		if len(s.ch) > 0 {
			return
		}
		s.lagged = false
	}
	select {
	case s.ch <- ev:
		return
	default:
	}
	// Buffer full: drop stale buffered frames, mark lagged, and enqueue a single
	// resync event so the client is guaranteed to re-fetch a clean REST snapshot
	// even if no further events are published (e.g. a dropped message_done).
	for {
		select {
		case <-s.ch:
		default:
			goto drained
		}
	}
drained:
	s.lagged = true
	resyncData := map[string]any{"reason": "lagged"}
	if threadID == GlobalTopicKey {
		resyncData["scope"] = "global"
	} else {
		resyncData["topicId"] = threadID
	}
	select {
	case s.ch <- SSEEvent{Type: "resync", Data: resyncData}:
	default:
	}
}

// Broker fans out thread-scoped realtime events to SSE subscribers.
type Broker struct {
	mu      sync.RWMutex
	subs    map[string]map[*brokerSub]struct{}
	tap     func(topicID string, ev SSEEvent)
	bufSize int
}

func NewBroker() *Broker {
	return newBrokerWithBuffer(defaultBrokerSubBuffer)
}

func newBrokerWithBuffer(bufSize int) *Broker {
	if bufSize <= 0 {
		bufSize = defaultBrokerSubBuffer
	}
	return &Broker{
		subs:    map[string]map[*brokerSub]struct{}{},
		bufSize: bufSize,
	}
}

// SetTap registers an optional observer called for every published event (used
// during hot handover drain to mirror SSE frames to the successor instance).
func (b *Broker) SetTap(fn func(topicID string, ev SSEEvent)) {
	b.mu.Lock()
	b.tap = fn
	b.mu.Unlock()
}

func (b *Broker) Subscribe(threadID string) (<-chan SSEEvent, func()) {
	b.mu.Lock()
	bufSize := b.bufSize
	if bufSize <= 0 {
		bufSize = defaultBrokerSubBuffer
	}
	sub := &brokerSub{ch: make(chan SSEEvent, bufSize)}
	if b.subs[threadID] == nil {
		b.subs[threadID] = map[*brokerSub]struct{}{}
	}
	b.subs[threadID][sub] = struct{}{}
	b.mu.Unlock()

	cancel := func() {
		b.mu.Lock()
		if m := b.subs[threadID]; m != nil {
			delete(m, sub)
			if len(m) == 0 {
				delete(b.subs, threadID)
			}
		}
		b.mu.Unlock()
	}
	return sub.ch, cancel
}

func (b *Broker) Publish(threadID string, ev SSEEvent) {
	b.publish(threadID, ev, true)
}

// PublishNoTap delivers ev to local SSE subscribers without invoking the handover
// drain tap (used for upstream-bridged events during handover to prevent duplicate forwarding).
func (b *Broker) PublishNoTap(threadID string, ev SSEEvent) {
	b.publish(threadID, ev, false)
}

func (b *Broker) publish(threadID string, ev SSEEvent, invokeTap bool) {
	b.mu.RLock()
	m := b.subs[threadID]
	tap := b.tap
	for sub := range m {
		sub.send(threadID, ev)
	}
	b.mu.RUnlock()
	if invokeTap && tap != nil {
		tap(threadID, ev)
	}
}
