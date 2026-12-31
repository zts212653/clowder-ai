package engine

import (
	"context"
	"fmt"
	"strings"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/store"
)

// EventBatchInput replays a buffered batch of incoming events for one source,
// optionally preceded by a relay ring-buffer overflow summary.
// Each item runs through the exact same ingest, deduplication, per-item condition check
// (preserving untouched raw stdin), and explicit notify handling as single-event ingest,
// while consolidating wake dispatches across the whole source batch to at most 1 wake.
type EventBatchInput struct {
	SourceID            string
	SourceName          string
	DefaultMode         store.EventMode
	DefaultProjectID    string
	DefaultTopicID      string
	DefaultTopicKey     string
	DefaultTargets      []string
	MaxWakesPerHour     int
	WakePattern         string
	WakeCooldownSec     int
	WakeCheckCmd        string
	WakeCheckTimeoutSec int
	WakeFallbackMode    store.EventMode
	DroppedCount        int
	DroppedFirstAt      string
	DroppedLastAt       string
	MaxRetention        int
	Items               []EventInput
}

// EventBatchResult summarizes the consolidated replay outcome and identifies exact item
// indices that were durably persisted or deduplicated (safe to ACK on the relay).
type EventBatchResult struct {
	Persisted    int
	Deduplicated int
	Failed       int
	Wakes        int
	Notifies     int
	SummaryOK    bool
	SummaryMsgID string
	AckedIndexes []int
}

func formatBatchOverflowWindow(firstISO, lastISO string) string {
	parse := func(raw string) (time.Time, bool) {
		raw = strings.TrimSpace(raw)
		if raw == "" {
			return time.Time{}, false
		}
		if t, err := time.Parse(time.RFC3339, raw); err == nil {
			return t.Local(), true
		}
		if t, err := time.Parse(time.RFC3339Nano, raw); err == nil {
			return t.Local(), true
		}
		return time.Time{}, false
	}
	t1, ok1 := parse(firstISO)
	t2, ok2 := parse(lastISO)
	if !ok1 && !ok2 {
		return ""
	}
	if !ok2 {
		return t1.Format("01-02 15:04")
	}
	if !ok1 {
		return t2.Format("01-02 15:04")
	}
	if t1.Format("2006-01-02") == t2.Format("2006-01-02") {
		if t1.Format("15:04") == t2.Format("15:04") {
			return t1.Format("01-02 15:04")
		}
		return fmt.Sprintf("%s–%s", t1.Format("01-02 15:04"), t2.Format("15:04"))
	}
	return fmt.Sprintf("%s – %s", t1.Format("01-02 15:04"), t2.Format("01-02 15:04"))
}

const maxBatchWakeCheckBudget = 30 * time.Second

type batchWakeContext struct {
	set             bool
	triggeredAt     time.Time
	checkBudget     time.Duration
	checkUsed       time.Duration
	tp              store.Topic
	msg             store.Message
	sourceID        string
	sourceName      string
	in              EventInput
	finalizeReceipt func(action string, woke bool)
}

func (e *Engine) replaceDeferredWake(c *batchWakeContext, next batchWakeContext) {
	if c.set {
		if c.tp.ID != next.tp.ID {
			c.msg.RoutingNote = "同批离线通知已合并触发单次唤醒（仅留痕）"
			_ = e.store.UpdateMessage(context.Background(), c.msg)
			e.broker.Publish(c.tp.ID, SSEEvent{Type: "message_done", Data: c.msg})
		}
		if c.finalizeReceipt != nil {
			c.finalizeReceipt("recorded", false)
		}
	}
	next.set = true
	if next.triggeredAt.IsZero() {
		next.triggeredAt = time.Now().UTC()
	}
	next.checkBudget = c.checkBudget
	next.checkUsed = c.checkUsed
	*c = next
}

func batchWakeCheckBudget(timeoutSec int) time.Duration {
	perItem := time.Duration(store.NormalizeWakeCheckTimeoutSec(timeoutSec)) * time.Second
	return min(perItem*2, maxBatchWakeCheckBudget)
}

// IngestEventBatch persists an optional overflow summary followed by buffered events,
// consolidating all matching wake triggers for this source batch into at most one wake
// while bounding total pre-flight check script runtime and honoring in-batch cooldown.
func (e *Engine) IngestEventBatch(ctx context.Context, batch EventBatchInput) (EventBatchResult, error) {
	sourceID, err := store.NormalizeIngressSourceID(batch.SourceID)
	if err != nil {
		return EventBatchResult{}, err
	}
	sourceName := strings.TrimSpace(batch.SourceName)
	if sourceName == "" {
		sourceName = sourceID
	}
	defaultMode, err := store.NormalizeEventMode(batch.DefaultMode)
	if err != nil {
		defaultMode = store.EventModeWake
	}

	res := EventBatchResult{SummaryOK: batch.DroppedCount <= 0}
	if batch.DroppedCount > 0 {
		res.SummaryOK, res.SummaryMsgID = e.ingestBatchOverflowSummary(ctx, sourceID, sourceName, defaultMode, batch)
		if res.SummaryOK && len(batch.Items) == 0 && defaultMode == store.EventModeNotify {
			res.Notifies++
		}
	}

	var batchWake batchWakeContext
	if strings.TrimSpace(batch.WakeCheckCmd) != "" {
		batchWake.checkBudget = batchWakeCheckBudget(batch.WakeCheckTimeoutSec)
	}
	for i, rawItem := range batch.Items {
		if ctx.Err() != nil {
			res.Failed += len(batch.Items) - i
			break
		}
		item := prepareBatchEventInput(rawItem, sourceID, sourceName, defaultMode, batch)
		oneRes, oneErr := e.ingestOneEvent(ctx, item, &batchWake)
		if oneErr != nil {
			res.Failed++
			continue
		}
		res.AckedIndexes = append(res.AckedIndexes, i)
		if oneRes.Deduplicated {
			res.Deduplicated++
			continue
		}
		res.Persisted++
		if oneRes.Action == "notified" {
			res.Notifies++
		}
	}

	if batchWake.set {
		wRes, wErr := e.dispatchWakeEvent(ctx, batchWake.tp, batchWake.msg, batchWake.sourceID, batchWake.sourceName, batchWake.in, batchWake.finalizeReceipt)
		if wErr == nil && (wRes.Action == "woken" || wRes.Action == "steered") {
			res.Wakes++
		}
	}
	return res, ctx.Err()
}

func (e *Engine) ingestBatchOverflowSummary(
	ctx context.Context,
	sourceID, sourceName string,
	defaultMode store.EventMode,
	batch EventBatchInput,
) (bool, string) {
	retention := batch.MaxRetention
	if retention <= 0 {
		retention = 100
	}
	total := batch.DroppedCount + len(batch.Items)
	title := fmt.Sprintf("离线期间外部通知概览（%s）", sourceName)
	win := formatBatchOverflowWindow(batch.DroppedFirstAt, batch.DroppedLastAt)
	body := fmt.Sprintf("离线期间共收到 %d 条消息，因超过中继暂存上限（%d 条）已丢弃最早的 %d 条。以下为保留的最新 %d 条消息。",
		total, retention, batch.DroppedCount, len(batch.Items))
	if win != "" {
		body = fmt.Sprintf("离线期间共收到 %d 条消息，因超过中继暂存上限（%d 条）已丢弃最早的 %d 条（%s）。以下为保留的最新 %d 条消息。",
			total, retention, batch.DroppedCount, win, len(batch.Items))
	}
	summaryMode := store.EventModeRecord
	if len(batch.Items) == 0 && defaultMode == store.EventModeNotify {
		summaryMode = store.EventModeNotify
	}
	res, err := e.ingestOneEvent(ctx, EventInput{
		SourceID:         sourceID,
		SourceName:       sourceName,
		IdempotencyKey:   fmt.Sprintf("relay-drop:%s:%d:%s:%s", sourceID, batch.DroppedCount, strings.TrimSpace(batch.DroppedFirstAt), strings.TrimSpace(batch.DroppedLastAt)),
		EventType:        "webhook.overflow",
		Title:            title,
		Body:             body,
		TopicKey:         batch.DefaultTopicKey,
		DefaultProjectID: batch.DefaultProjectID,
		DefaultTopicID:   batch.DefaultTopicID,
		DefaultTargets:   batch.DefaultTargets,
		Mode:             summaryMode,
	}, nil)
	if err != nil {
		return false, ""
	}
	return true, res.MessageID
}

func prepareBatchEventInput(item EventInput, sourceID, sourceName string, defaultMode store.EventMode, batch EventBatchInput) EventInput {
	item.SourceID = sourceID
	item.Local = false
	item.TopicID = ""
	item.ProjectID = ""
	item.ProjectPath = ""
	item.Targets = nil
	if strings.TrimSpace(item.SourceName) == "" {
		item.SourceName = sourceName
	}
	if item.DefaultProjectID == "" {
		item.DefaultProjectID = batch.DefaultProjectID
	}
	if item.DefaultTopicID == "" {
		item.DefaultTopicID = batch.DefaultTopicID
	}
	if len(item.DefaultTargets) == 0 {
		item.DefaultTargets = batch.DefaultTargets
	}
	if item.MaxWakesPerHour == 0 {
		item.MaxWakesPerHour = batch.MaxWakesPerHour
	}
	if strings.TrimSpace(item.DefaultTopicID) != "" {
		item.TopicKey = ""
	} else if item.TopicKey == "" && batch.DefaultTopicKey != "" {
		item.TopicKey = batch.DefaultTopicKey
	}
	if strings.TrimSpace(string(item.Mode)) == "" {
		item.Mode = defaultMode
	}
	item.WakePattern = batch.WakePattern
	item.WakeCooldownSec = batch.WakeCooldownSec
	item.WakeCheckCmd = batch.WakeCheckCmd
	item.WakeCheckTimeoutSec = batch.WakeCheckTimeoutSec
	item.WakeFallbackMode = batch.WakeFallbackMode
	item.BatchCount = len(batch.Items)
	item.DroppedCount = batch.DroppedCount
	return item
}
