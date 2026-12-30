package engine

import (
	"fmt"
	"strings"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

const compactionStepToolName = "context_compaction"

func (tr *turnRunner) emitSyntheticStepUse(id, toolName, input, output string, now time.Time) {
	useEv := store.ToolEvent{
		ID:        id,
		Type:      "tool_use",
		ToolName:  toolName,
		Input:     input,
		Output:    output,
		Status:    "pending",
		Timestamp: now.UTC(),
	}
	evMsgID, rev, stampedTE := tr.seg.appendToolUse(useEv)
	tr.e.broker.Publish(tr.task.topicID, SSEEvent{
		Type: "tool_event",
		Data: map[string]any{"messageId": evMsgID, "agentId": tr.agent.ID, "event": stampedTE, "rev": rev},
	})
}

func (tr *turnRunner) emitSyntheticStepResult(id, toolName string, startedAt, now time.Time, overrideDurMS int64, ok bool, input, detail string) {
	durMS := overrideDurMS
	if durMS <= 0 && !startedAt.IsZero() {
		durMS = now.Sub(startedAt).Milliseconds()
	}
	if durMS < 0 {
		durMS = 0
	}
	status := "ok"
	if !ok {
		status = "error"
	}
	resEv := store.ToolEvent{
		ID:         id,
		Type:       "tool_result",
		ToolName:   toolName,
		Input:      input,
		Output:     detail,
		Status:     status,
		DurationMS: durMS,
		Timestamp:  now.UTC(),
	}
	resMsgID, resRev, stampedRes := tr.seg.appendToolResult(resEv)
	tr.e.broker.Publish(tr.task.topicID, SSEEvent{
		Type: "tool_event",
		Data: map[string]any{"messageId": resMsgID, "agentId": tr.agent.ID, "event": stampedRes, "rev": resRev},
	})
}

func (tr *turnRunner) publishSyntheticStepProgress(toolID, input, detail string, replace bool, nowUTC time.Time) {
	evMsgID, rev, nextIn, preview, updated := tr.seg.updateToolProgress(toolID, input, detail, replace)
	if !updated {
		return
	}
	payload := map[string]any{
		"messageId": evMsgID,
		"agentId":   tr.agent.ID,
		"toolUseId": toolID,
		"output":    preview,
		"rev":       rev,
		"timestamp": nowUTC.Format(time.RFC3339Nano),
	}
	if nextIn != "" {
		payload["input"] = nextIn
	}
	tr.e.broker.Publish(tr.task.topicID, SSEEvent{Type: "tool_progress", Data: payload})
}

func (tr *turnRunner) closeActiveCLIRetry(st *attemptStreamState, now time.Time, ok bool, detail string) {
	if st.activeCLIRetryID == "" {
		return
	}
	tr.emitSyntheticStepResult(st.activeCLIRetryID, "自动重试", st.activeCLIRetryStart, now, 0, ok, "", detail)
	st.activeCLIRetryID = ""
	st.activeCLIRetryStart = time.Time{}
}

func (tr *turnRunner) closeActiveCompaction(st *attemptStreamState, now time.Time, overrideDurMS int64, ok bool, input, detail string) {
	if st.activeCompactionID == "" {
		return
	}
	tr.emitSyntheticStepResult(st.activeCompactionID, compactionStepToolName, st.activeCompactionStart, now, overrideDurMS, ok, input, detail)
	st.activeCompactionID = ""
	st.activeCompactionStart = time.Time{}
	st.activeCompactionTrigger = ""
	st.activeCompactionTokens = 0
}

func (tr *turnRunner) handleRetryEvent(st *attemptStreamState, ev runtime.Event) {
	now := time.Now()
	nowUTC := now.UTC()
	phase := strings.ToLower(strings.TrimSpace(ev.RetryPhase))
	if phase == "end" {
		detail := strings.TrimSpace(ev.Err)
		if detail == "" {
			if ev.RetrySuccess {
				detail = "重试成功，继续执行"
			} else {
				detail = "自动重试未成功"
			}
		}
		tr.closeActiveCLIRetry(st, now, ev.RetrySuccess, detail)
		tr.e.mu.Lock()
		tr.slot.lastEventAt = nowUTC
		if ev.RetrySuccess {
			tr.slot.lastActivity = "重试完成，继续执行"
		} else {
			tr.slot.lastActivity = "重试失败"
		}
		tr.e.mu.Unlock()
		return
	}

	retryLabel := formatCLIRetrySummary(ev)
	if st.activeCLIRetryID != "" && ev.RetryAttempt == 0 {
		// Repeated status ticks (e.g. Codex "Reconnecting... 2/3"): update in place.
		detail := strings.TrimSpace(ev.Text)
		if detail == "" {
			detail = retryLabel
		}
		tr.e.mu.Lock()
		tr.slot.lastEventAt = nowUTC
		tr.slot.lastActivity = retryLabel
		tr.e.mu.Unlock()
		tr.publishSyntheticStepProgress(st.activeCLIRetryID, "", detail, true, nowUTC)
		return
	}

	if st.activeCLIRetryID != "" {
		tr.closeActiveCLIRetry(st, now, false, "开始下一轮重试")
	}
	st.cliRetrySeq++
	st.activeCLIRetryID = fmt.Sprintf("cli-retry-%d-%d", st.attempt, st.cliRetrySeq)
	st.activeCLIRetryStart = now
	tr.emitSyntheticStepUse(
		st.activeCLIRetryID,
		"自动重试",
		retryLabel,
		clipToolProgressTail(strings.TrimSpace(ev.Err), maxToolProgressPreviewBytes, maxToolProgressPreviewLines),
		now,
	)
	tr.e.mu.Lock()
	tr.slot.lastEventAt = nowUTC
	tr.slot.lastActivity = retryLabel
	tr.e.mu.Unlock()
}

func (tr *turnRunner) startActiveCompaction(st *attemptStreamState, ev runtime.Event, now time.Time) {
	st.compactionSeq++
	st.activeCompactionID = fmt.Sprintf("cli-compact-%d-%d", st.attempt, st.compactionSeq)
	st.activeCompactionStart = now
	st.activeCompactionTrigger = strings.TrimSpace(ev.CompactionTrigger)
	st.activeCompactionTokens = ev.CompactionTokensBefore
	tr.emitSyntheticStepUse(
		st.activeCompactionID,
		compactionStepToolName,
		formatCompactionInput(st.activeCompactionTrigger, st.activeCompactionTokens, 0),
		clipToolProgressTail(strings.TrimSpace(ev.Text), maxToolProgressPreviewBytes, maxToolProgressPreviewLines),
		now,
	)
}

func (tr *turnRunner) handleCompactionEvent(st *attemptStreamState, ev runtime.Event) {
	now := time.Now()
	nowUTC := now.UTC()

	switch strings.ToLower(strings.TrimSpace(ev.CompactionPhase)) {
	case "end":
		trigger := strings.TrimSpace(ev.CompactionTrigger)
		if trigger == "" {
			trigger = st.activeCompactionTrigger
		}
		tokensBefore := ev.CompactionTokensBefore
		if tokensBefore <= 0 {
			tokensBefore = st.activeCompactionTokens
		}
		summaryInput := formatCompactionInput(trigger, tokensBefore, ev.CompactionTokensAfter)
		detail := formatCompactionEndOutput(ev, tokensBefore)
		if st.activeCompactionID == "" {
			st.compactionSeq++
			id := fmt.Sprintf("cli-compact-%d-%d", st.attempt, st.compactionSeq)
			tr.emitSyntheticStepUse(id, compactionStepToolName, summaryInput, "", now)
			tr.emitSyntheticStepResult(id, compactionStepToolName, time.Time{}, now, ev.DurationMS, ev.CompactionSuccess, "", detail)
		} else {
			tr.closeActiveCompaction(st, now, ev.DurationMS, ev.CompactionSuccess, summaryInput, detail)
		}
		tr.e.mu.Lock()
		tr.slot.lastEventAt = nowUTC
		if ev.CompactionSuccess {
			tr.slot.lastActivity = "上下文压缩完成，继续执行"
		} else {
			tr.slot.lastActivity = "上下文压缩失败"
		}
		tr.e.mu.Unlock()

	case "progress":
		if st.activeCompactionID == "" {
			tr.startActiveCompaction(st, ev, now)
		} else if ev.Text != "" {
			tr.publishSyntheticStepProgress(st.activeCompactionID, "", ev.Text, ev.ToolOutputReplace, nowUTC)
		}
		tr.e.mu.Lock()
		tr.slot.lastEventAt = nowUTC
		tr.slot.lastActivity = "正在压缩上下文"
		tr.e.mu.Unlock()

	default: // "start"
		if st.activeCompactionID == "" {
			tr.startActiveCompaction(st, ev, now)
		} else {
			if st.activeCompactionTrigger == "" {
				st.activeCompactionTrigger = strings.TrimSpace(ev.CompactionTrigger)
			}
			if st.activeCompactionTokens <= 0 && ev.CompactionTokensBefore > 0 {
				st.activeCompactionTokens = ev.CompactionTokensBefore
			}
			nextInput := formatCompactionInput(st.activeCompactionTrigger, st.activeCompactionTokens, 0)
			tr.publishSyntheticStepProgress(st.activeCompactionID, nextInput, strings.TrimSpace(ev.Text), true, nowUTC)
		}
		tr.e.mu.Lock()
		tr.slot.lastEventAt = nowUTC
		tr.slot.lastActivity = "正在压缩上下文"
		tr.e.mu.Unlock()
	}
}

func formatCLIRetrySummary(ev runtime.Event) string {
	var parts []string
	switch {
	case ev.RetryAttempt > 0 && ev.RetryMaxAttempts > 0:
		parts = append(parts, fmt.Sprintf("第 %d/%d 次重试", ev.RetryAttempt, ev.RetryMaxAttempts))
	case ev.RetryAttempt > 0:
		parts = append(parts, fmt.Sprintf("第 %d 次重试", ev.RetryAttempt))
	case strings.TrimSpace(ev.Text) != "":
		parts = append(parts, strings.TrimSpace(ev.Text))
	default:
		parts = append(parts, "自动重试中")
	}
	if ev.RetryDelayMS > 0 {
		sec := float64(ev.RetryDelayMS) / 1000.0
		if sec >= 10 {
			parts = append(parts, fmt.Sprintf("%.0fs 后", sec))
		} else {
			parts = append(parts, fmt.Sprintf("%.1fs 后", sec))
		}
	}
	return strings.Join(parts, " · ")
}

func formatCompactTokenCount(n int) string {
	if n >= 10000 {
		return fmt.Sprintf("%.0fk", float64(n)/1000.0)
	}
	if n >= 1000 {
		return fmt.Sprintf("%.1fk", float64(n)/1000.0)
	}
	return fmt.Sprintf("%d", n)
}

func formatCompactionTriggerLabel(trigger string) string {
	switch strings.ToLower(strings.TrimSpace(trigger)) {
	case "auto", "automatic":
		return "自动压缩"
	case "manual":
		return "手动压缩"
	case "threshold":
		return "达到阈值自动压缩"
	case "overflow":
		return "超限恢复压缩"
	default:
		return strings.TrimSpace(trigger)
	}
}

func formatCompactionInput(trigger string, tokensBefore, tokensAfter int) string {
	var parts []string
	if label := formatCompactionTriggerLabel(trigger); label != "" {
		parts = append(parts, label)
	}
	switch {
	case tokensBefore > 0 && tokensAfter > 0:
		parts = append(parts, fmt.Sprintf("%s → %s tokens", formatCompactTokenCount(tokensBefore), formatCompactTokenCount(tokensAfter)))
	case tokensBefore > 0:
		parts = append(parts, fmt.Sprintf("压缩前 %s tokens", formatCompactTokenCount(tokensBefore)))
	case tokensAfter > 0:
		parts = append(parts, fmt.Sprintf("压缩后 %s tokens", formatCompactTokenCount(tokensAfter)))
	}
	return strings.Join(parts, " · ")
}

func formatCompactionEndOutput(ev runtime.Event, tokensBefore int) string {
	if !ev.CompactionSuccess {
		if msg := strings.TrimSpace(ev.Err); msg != "" {
			return msg
		}
		return "上下文压缩失败"
	}
	header := "压缩完成"
	switch {
	case tokensBefore > 0 && ev.CompactionTokensAfter > 0:
		header = fmt.Sprintf("压缩完成 · %s → %s tokens", formatCompactTokenCount(tokensBefore), formatCompactTokenCount(ev.CompactionTokensAfter))
	case tokensBefore > 0:
		header = fmt.Sprintf("压缩完成 · 压缩前 %s tokens", formatCompactTokenCount(tokensBefore))
	case ev.CompactionTokensAfter > 0:
		header = fmt.Sprintf("压缩完成 · 压缩后 %s tokens", formatCompactTokenCount(ev.CompactionTokensAfter))
	}
	if summary := strings.TrimSpace(ev.Text); summary != "" {
		return header + "\n\n" + summary
	}
	return header
}
