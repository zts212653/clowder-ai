package engine

import (
	"context"
	"fmt"
	"regexp"
	"strings"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/store"
)

// EventCheckRequest passes incoming event metadata and raw body to a host-side check script runner.
type EventCheckRequest struct {
	SourceID     string
	SourceName   string
	EventType    string
	Title        string
	URL          string
	TopicID      string
	ProjectPaths []string
	CheckCmd     string
	TimeoutSec   int
	Stdin        []byte
	BatchCount   int
	DroppedCount int
}

// EventCheckResult captures the exit outcome of a webhook pre-flight check script.
type EventCheckResult struct {
	Status     string // "matched" | "skipped" | "error"
	ExitCode   int
	Stdout     string
	Stderr     string
	Summary    string
	TimedOut   bool
	DurationMS int64
}

// EventCheckRunner executes a pre-flight check command for external event wake gating.
type EventCheckRunner func(ctx context.Context, req EventCheckRequest) EventCheckResult

// SetEventCheckRunner injects the cross-platform check script executor (backed by internal/scheduler).
func (e *Engine) SetEventCheckRunner(fn EventCheckRunner) {
	e.hooks.mu.Lock()
	e.hooks.eventCheckRunner = fn
	e.hooks.mu.Unlock()
}

func (e *Engine) getEventCheckRunner() EventCheckRunner {
	e.hooks.mu.RLock()
	fn := e.hooks.eventCheckRunner
	e.hooks.mu.RUnlock()
	return fn
}

func (e *Engine) evaluateWakeConditions(
	ctx context.Context,
	tp store.Topic,
	sourceID, sourceName, title, matchText string,
	in EventInput,
	batchCount, droppedCount int,
	batchWake *batchWakeContext,
) (bool, string) {
	if pat := strings.TrimSpace(in.WakePattern); pat != "" {
		re, err := regexp.Compile(pat)
		if err != nil {
			return false, "唤醒正则无效，已跳过唤醒"
		}
		if !re.MatchString(matchText) {
			return false, fmt.Sprintf("未命中唤醒条件（%s）", pat)
		}
	}

	if in.WakeCooldownSec > 0 {
		var lastWake time.Time
		hasLastWake := false
		if batchWake != nil && batchWake.set && !batchWake.triggeredAt.IsZero() {
			lastWake = batchWake.triggeredAt
			hasLastWake = true
		}
		if dbLast, ok, err := e.store.LastEventWakeAt(ctx, sourceID); err == nil && ok {
			if !hasLastWake || dbLast.After(lastWake) {
				lastWake = dbLast
				hasLastWake = true
			}
		}
		if hasLastWake {
			elapsed := time.Since(lastWake)
			cooldown := time.Duration(in.WakeCooldownSec) * time.Second
			if elapsed < cooldown {
				remain := int((cooldown - elapsed + time.Second - 1) / time.Second)
				if remain < 1 {
					remain = 1
				}
				return false, fmt.Sprintf("唤醒冷却中（剩余 %ds）", remain)
			}
		}
	}

	if cmdStr := strings.TrimSpace(in.WakeCheckCmd); cmdStr != "" {
		if batchWake != nil && batchWake.set {
			fallback, err := store.NormalizeWakeFallbackMode(in.WakeFallbackMode)
			if err != nil || fallback == store.EventModeRecord {
				return false, "同批离线通知已合并触发单次唤醒"
			}
		}
		runner := e.getEventCheckRunner()
		if runner == nil {
			return false, "前置检查脚本执行器未就绪，已跳过唤醒"
		}
		checkCtx := ctx
		timeoutSec := store.NormalizeWakeCheckTimeoutSec(in.WakeCheckTimeoutSec)
		var cancel context.CancelFunc
		var checkStart time.Time
		if batchWake != nil && batchWake.checkBudget > 0 {
			remaining := batchWake.checkBudget - batchWake.checkUsed
			if remaining <= 0 {
				return false, "离线批前置检查已达单批耗时上限，已降级"
			}
			checkCtx, cancel = context.WithTimeout(ctx, remaining)
			defer cancel()
			if remSec := max(1, int((remaining+time.Second-1)/time.Second)); remSec < timeoutSec {
				timeoutSec = remSec
			}
			checkStart = time.Now()
		}
		var projectPaths []string
		for _, p := range tp.Projects {
			if strings.TrimSpace(p.Path) != "" {
				projectPaths = append(projectPaths, p.Path)
			}
		}
		stdinBytes := in.RawBody
		if len(stdinBytes) == 0 {
			stdinBytes = []byte(matchText)
		}
		res := runner(checkCtx, EventCheckRequest{
			SourceID:     sourceID,
			SourceName:   sourceName,
			EventType:    in.EventType,
			Title:        title,
			URL:          in.URL,
			TopicID:      tp.ID,
			ProjectPaths: projectPaths,
			CheckCmd:     cmdStr,
			TimeoutSec:   timeoutSec,
			Stdin:        stdinBytes,
			BatchCount:   batchCount,
			DroppedCount: droppedCount,
		})
		if batchWake != nil && batchWake.checkBudget > 0 {
			batchWake.checkUsed += time.Since(checkStart)
		}
		switch res.Status {
		case "matched":
			return true, ""
		case "skipped":
			if res.Summary != "" {
				return false, "前置检查未命中：" + res.Summary
			}
			return false, "前置检查未命中"
		default:
			if res.Summary != "" {
				return false, "前置检查异常，已降级：" + res.Summary
			}
			return false, "前置检查异常，已降级"
		}
	}

	return true, ""
}

func (e *Engine) finalizeConditionFallback(
	ctx context.Context,
	tp store.Topic,
	eventMsg store.Message,
	sourceName, title, body string,
	rawFallback store.EventMode,
	reason string,
	finalizeReceipt func(action string, woke bool),
) EventResult {
	fallback, err := store.NormalizeWakeFallbackMode(rawFallback)
	if err != nil {
		fallback = store.EventModeRecord
	}
	if fallback == store.EventModeNotify {
		res := e.finalizeNotifyEvent(ctx, tp, eventMsg, sourceName, title, body, finalizeReceipt)
		if reason != "" {
			eventMsg.RoutingNote = reason + "（已转喊我提醒）"
			_ = e.store.UpdateMessage(context.Background(), eventMsg)
			e.broker.Publish(tp.ID, SSEEvent{Type: "message_done", Data: eventMsg})
			res.Reason = reason
		}
		return res
	}
	if reason != "" {
		eventMsg.RoutingNote = reason + "（仅留痕）"
		_ = e.store.UpdateMessage(context.Background(), eventMsg)
		e.broker.Publish(tp.ID, SSEEvent{Type: "message_done", Data: eventMsg})
	}
	finalizeReceipt("recorded", false)
	return EventResult{
		Accepted:  true,
		TopicID:   tp.ID,
		MessageID: eventMsg.ID,
		Action:    "recorded",
		Reason:    reason,
	}
}
