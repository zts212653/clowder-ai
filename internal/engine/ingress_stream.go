package engine

import (
	"context"

	"github.com/meow-club/clowder-ai-air/internal/applog"
)

// Broker events are wakeups only. A dropped notification never changes replay.
func IngressStreamKey(source string) string { return "ingress:" + source }

// A bridge can report slot_drained or EOF before the delegated goroutine has
// registered its next slot. Keep both topic settlement and ingress chains open
// across that gap under e.mu.
func (e *Engine) beginPendingDelegateLocked(topic string) {
	if topic == "" {
		return
	}
	if e.handover.pendingDelegates == nil {
		e.handover.pendingDelegates = map[string]int{}
	}
	e.handover.pendingDelegates[topic]++
}

func (e *Engine) endPendingDelegate(topic string) bool {
	if topic == "" {
		return false
	}
	e.mu.Lock()
	if e.handover.pendingDelegates[topic] > 0 {
		e.handover.pendingDelegates[topic]--
	}
	last := e.handover.pendingDelegates[topic] == 0
	if last {
		delete(e.handover.pendingDelegates, topic)
	}
	e.mu.Unlock()
	return last
}

func (e *Engine) beginIngressDelegate(topic string) {
	e.mu.Lock()
	e.beginPendingDelegateLocked(topic)
	e.mu.Unlock()
}

func (e *Engine) finishIngressDelegate(topic string) {
	if e.endPendingDelegate(topic) {
		e.recordIngressReplies(topic)
	}
}

func (e *Engine) recordIngressReplies(topic string) {
	if _, ok := e.ingressTopics.Load(topic); !ok {
		return
	}
	e.ingressMu.Lock()
	defer e.ingressMu.Unlock()
	settled := !e.IsTopicBusy(topic) && !e.isDraining() && !e.isPlannedRestartActive()
	sources, pending, err := e.store.RecordIngressReplies(context.Background(), topic, settled)
	if err != nil {
		applog.Warn("engine", "ingress.reply_failed", "err", err)
		return
	}
	if !pending {
		e.ingressTopics.Delete(topic)
	}
	for _, source := range sources {
		e.broker.PublishNoTap(IngressStreamKey(source), SSEEvent{Type: "reply"})
	}
}

// Recover unresolved roots after handover, including a crash between finalizing
// the last message and recording the terminal cursor.
func (e *Engine) RecoverIngressReplies(ctx context.Context, source string) error {
	topics, err := e.store.PendingIngressTopics(ctx, source)
	if err != nil {
		return err
	}
	for _, topic := range topics {
		e.ingressTopics.Store(topic, true)
		e.recordIngressReplies(topic)
	}
	return nil
}
