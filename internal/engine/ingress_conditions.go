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
		if lastWake, ok, err := e.store.LastEventWakeAt(ctx, sourceID); err == nil && ok {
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
		runner := e.getEventCheckRunner()
		if runner == nil {
			return false, "前置检查脚本执行器未就绪，已跳过唤醒"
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
		res := runner(ctx, EventCheckRequest{
			SourceID:     sourceID,
			SourceName:   sourceName,
			EventType:    in.EventType,
			Title:        title,
			URL:          in.URL,
			TopicID:      tp.ID,
			ProjectPaths: projectPaths,
			CheckCmd:     cmdStr,
			TimeoutSec:   in.WakeCheckTimeoutSec,
			Stdin:        stdinBytes,
			BatchCount:   batchCount,
			DroppedCount: droppedCount,
		})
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
