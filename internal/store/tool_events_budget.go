package store

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"
	"unicode/utf8"
)

const (
	// MaxPersistedToolEventsBytes is the hard per-message ceiling for messages.tool_events_json.
	// Keeps ordinary turns completely lossless while preventing 200+ tool-call turns from
	// producing multi-megabyte SQLite rows (MRSI-001).
	MaxPersistedToolEventsBytes = 96 * 1024

	toolBudgetKeepHeadEvents = 2
	toolBudgetKeepTailEvents = 6
	toolBudgetMaxToolNameLen = 64
	toolBudgetSummaryBytes   = 256
)

var toolInputSummaryKeys = []string{
	"path", "Path", "file", "File", "file_path", "filePath", "TargetFile", "AbsolutePath",
	"CommandLine", "command", "cmd", "query", "Query", "pattern", "Pattern", "url", "Url", "SearchPath",
}

func clipUTF8Bytes(s string, maxBytes int) string {
	if maxBytes <= 0 || len(s) <= maxBytes {
		return s
	}
	end := maxBytes
	for end > 0 && !utf8.RuneStart(s[end]) {
		end--
	}
	return s[:end]
}

func truncateToolNameForBudget(name string, maxBytes int) string {
	if maxBytes <= 0 || len(name) <= maxBytes {
		return name
	}
	return clipUTF8Bytes(name, maxBytes) + "…"
}

// CompactToolInputSummary condenses an oversized tool_use JSON/text input into a short
// diagnostic snippet while preserving high-signal locator fields (path, command, query, url).
func CompactToolInputSummary(input string, maxBytes int) string {
	if len(input) <= maxBytes {
		return input
	}
	trimmed := strings.TrimSpace(input)
	if strings.HasPrefix(trimmed, "{") {
		var obj map[string]any
		if json.Unmarshal([]byte(trimmed), &obj) == nil {
			summary := make(map[string]any, 4)
			valCap := max(48, maxBytes/2)
			for _, key := range toolInputSummaryKeys {
				rawVal, ok := obj[key]
				if !ok {
					continue
				}
				switch v := rawVal.(type) {
				case string:
					if len(v) > valCap {
						v = clipUTF8Bytes(v, valCap) + "…"
					}
					summary[key] = v
				case float64, bool:
					summary[key] = v
				}
				if len(summary) >= 3 {
					break
				}
			}
			if len(summary) > 0 {
				summary["_omittedBytes"] = len(input)
				if b, err := json.Marshal(summary); err == nil && len(b) <= maxBytes+64 {
					return string(b)
				}
			}
		}
	}
	head := clipUTF8Bytes(trimmed, max(32, maxBytes-48))
	omitted := len(input) - len(head)
	if omitted <= 0 {
		return input
	}
	return fmt.Sprintf("%s… [omitted %d bytes]", head, omitted)
}

func compactToolOutputSummary(output string, maxBytes int, isThinking bool) string {
	if len(output) <= maxBytes {
		return output
	}
	head := clipUTF8Bytes(output, max(32, maxBytes-64))
	omitted := len(output) - len(head)
	if omitted <= 0 {
		return output
	}
	if isThinking {
		return fmt.Sprintf("%s… [omitted %d bytes; see message.thinking]", head, omitted)
	}
	return fmt.Sprintf("%s… [omitted %d bytes]", head, omitted)
}

func cloneToolEventsSlice(src []ToolEvent) []ToolEvent {
	if len(src) == 0 {
		return []ToolEvent{}
	}
	out := make([]ToolEvent, len(src))
	for i, ev := range src {
		if ev.ExitCode != nil {
			c := *ev.ExitCode
			ev.ExitCode = &c
		}
		if len(ev.Images) > 0 {
			imgs := make([]ToolImage, len(ev.Images))
			copy(imgs, ev.Images)
			ev.Images = imgs
		}
		out[i] = ev
	}
	return out
}

func isBudgetProtectedEvent(i, n int, ev ToolEvent) bool {
	if ev.Type == "steer" {
		return true
	}
	return i < toolBudgetKeepHeadEvents || i >= n-toolBudgetKeepTailEvents
}

func compactSingleEventForBudget(ev *ToolEvent, payloadCap int, clearAll bool) {
	if ev.Type == "steer" {
		return
	}
	if len(ev.ToolName) > toolBudgetMaxToolNameLen {
		ev.ToolName = truncateToolNameForBudget(ev.ToolName, toolBudgetMaxToolNameLen)
	}
	if clearAll {
		ev.Input = ""
		ev.Output = ""
		return
	}
	switch ev.Type {
	case "thinking":
		if len(ev.Output) > payloadCap {
			ev.Output = compactToolOutputSummary(ev.Output, payloadCap, true)
		}
		if len(ev.Input) > payloadCap {
			ev.Input = ""
		}
	case "tool_use":
		if len(ev.Input) > payloadCap {
			ev.Input = CompactToolInputSummary(ev.Input, payloadCap)
		}
		if len(ev.Output) > payloadCap {
			ev.Output = compactToolOutputSummary(ev.Output, payloadCap, false)
		}
	default:
		if len(ev.Input) > payloadCap {
			ev.Input = CompactToolInputSummary(ev.Input, payloadCap)
		}
		if len(ev.Output) > payloadCap {
			ev.Output = compactToolOutputSummary(ev.Output, payloadCap, false)
		}
	}
}

func marshalToolEventsRaw(events []ToolEvent) []byte {
	if len(events) == 0 {
		return []byte("[]")
	}
	b, err := json.Marshal(events)
	if err != nil {
		return []byte("[]")
	}
	return b
}

func foldMiddleToolEvents(events []ToolEvent, maxBytes int) ([]ToolEvent, []byte) {
	n := len(events)
	if n == 0 {
		return []ToolEvent{}, []byte("[]")
	}
	headEnd := min(toolBudgetKeepHeadEvents, n)
	var steers []ToolEvent
	for i := headEnd; i < n; i++ {
		if events[i].Type == "steer" {
			steers = append(steers, events[i])
		}
	}

	build := func(headN, tailN int, includeSteers bool) ([]ToolEvent, []byte) {
		if headN+tailN >= n {
			raw := marshalToolEventsRaw(events)
			return events, raw
		}
		omitted := n - headN - tailN
		out := make([]ToolEvent, 0, headN+tailN+len(steers)+1)
		out = append(out, events[:headN]...)
		marker := ToolEvent{
			ID:       "compacted-steps",
			Type:     "tool_result",
			ToolName: "compacted_steps",
			Output:   fmt.Sprintf("… [%d earlier tool steps omitted to stay within %d KB limit] …", omitted, max(1, maxBytes/1024)),
			Status:   "ok",
		}
		if headN < n {
			marker.TextOffset = events[headN].TextOffset
			marker.Timestamp = events[headN].Timestamp
		}
		out = append(out, marker)
		if includeSteers {
			tailStart := n - tailN
			for i := headN; i < tailStart; i++ {
				if events[i].Type == "steer" {
					out = append(out, events[i])
				}
			}
		}
		if tailN > 0 {
			out = append(out, events[n-tailN:]...)
		}
		return out, marshalToolEventsRaw(out)
	}

	// Binary search for the largest tail window that fits strictly inside maxBytes.
	lo, hi := 0, max(0, n-headEnd-1)
	var bestEvs []ToolEvent
	var bestRaw []byte
	for lo <= hi {
		mid := (lo + hi) / 2
		cand, raw := build(headEnd, mid, true)
		if len(raw) <= maxBytes {
			bestEvs, bestRaw = cand, raw
			lo = mid + 1
		} else {
			hi = mid - 1
		}
	}
	if bestRaw != nil {
		return bestEvs, bestRaw
	}

	// Extreme fallback (e.g. tiny custom budget or huge steer burst): drop extra steers/head until it fits.
	for _, attempt := range []struct {
		headN int
		tailN int
	}{
		{min(1, n), min(1, max(0, n-1))},
		{0, min(1, n)},
		{0, 0},
	} {
		cand, raw := build(attempt.headN, attempt.tailN, false)
		if len(raw) <= maxBytes {
			return cand, raw
		}
	}
	return []ToolEvent{}, []byte("[]")
}

func compactToolEventsWithBudget(events []ToolEvent, maxBytes int) ([]ToolEvent, []byte) {
	if len(events) == 0 {
		return []ToolEvent{}, []byte("[]")
	}
	if maxBytes <= 0 {
		maxBytes = MaxPersistedToolEventsBytes
	}
	raw := marshalToolEventsRaw(events)
	if len(raw) <= maxBytes {
		return events, raw
	}

	out := cloneToolEventsSlice(events)
	n := len(out)

	// Stage 1: Condense large payloads on older (non-head/non-tail) events while keeping metadata.
	for i := range out {
		if isBudgetProtectedEvent(i, n, out[i]) {
			continue
		}
		compactSingleEventForBudget(&out[i], toolBudgetSummaryBytes, false)
	}
	if raw = marshalToolEventsRaw(out); len(raw) <= maxBytes {
		return out, raw
	}

	// Stage 2a: Strip remaining input/output bodies on older events, preserving all step metadata.
	for i := range out {
		if isBudgetProtectedEvent(i, n, out[i]) {
			continue
		}
		compactSingleEventForBudget(&out[i], 0, true)
	}
	if raw = marshalToolEventsRaw(out); len(raw) <= maxBytes {
		return out, raw
	}

	// Stage 2b: Progressively tighten protected head/tail payloads while preserving steer events.
	for _, capBytes := range []int{4 * 1024, 1024, toolBudgetSummaryBytes, 0} {
		clearAll := capBytes == 0
		for i := range out {
			if !isBudgetProtectedEvent(i, n, out[i]) || out[i].Type == "steer" {
				continue
			}
			compactSingleEventForBudget(&out[i], capBytes, clearAll)
		}
		if raw = marshalToolEventsRaw(out); len(raw) <= maxBytes {
			return out, raw
		}
	}

	// Stage 3: Even pure event skeletons exceed maxBytes (e.g. 600+ tool calls) — fold middle steps.
	return foldMiddleToolEvents(out, maxBytes)
}

// CompactToolEventsForStorage bounds a message's tool event slice so its JSON representation
// never exceeds maxBytes (defaulting to MaxPersistedToolEventsBytes when maxBytes <= 0).
// It leaves small event slices untouched and preserves head/tail diagnostics and steer events.
func CompactToolEventsForStorage(events []ToolEvent, maxBytes int) []ToolEvent {
	out, _ := compactToolEventsWithBudget(events, maxBytes)
	return out
}

func marshalBoundedToolEvents(events []ToolEvent) string {
	_, raw := compactToolEventsWithBudget(events, MaxPersistedToolEventsBytes)
	return string(raw)
}

// CompactOversizedToolEvents scans completed messages whose tool_events_json exceeds maxBytes
// and rewrites only tool_events_json in place using CompactToolEventsForStorage.
// Message content, thinking, and FTS indexes are never touched.
func (s *Store) CompactOversizedToolEvents(ctx context.Context, maxBytes int) (rowsCompacted int, bytesSaved int64, err error) {
	if maxBytes <= 0 {
		maxBytes = MaxPersistedToolEventsBytes
	}
	rows, err := s.db.QueryContext(ctx, `
		SELECT id, tool_events_json
		FROM messages
		WHERE status != ?
		  AND length(CAST(tool_events_json AS BLOB)) > ?
		ORDER BY rowid ASC
	`, string(StatusStreaming), maxBytes)
	if err != nil {
		return 0, 0, fmt.Errorf("query oversized tool_events_json: %w", err)
	}
	type pendingCompact struct {
		id       string
		oldBytes int
		newRaw   string
	}
	var batch []pendingCompact
	for rows.Next() {
		var id, raw string
		if sErr := rows.Scan(&id, &raw); sErr != nil {
			_ = rows.Close()
			return 0, 0, sErr
		}
		var evs []ToolEvent
		if err := json.Unmarshal([]byte(raw), &evs); err != nil {
			continue
		}
		_, compactedRaw := compactToolEventsWithBudget(evs, maxBytes)
		if len(compactedRaw) < len(raw) {
			batch = append(batch, pendingCompact{
				id:       id,
				oldBytes: len(raw),
				newRaw:   string(compactedRaw),
			})
		}
	}
	if rErr := rows.Err(); rErr != nil {
		_ = rows.Close()
		return 0, 0, rErr
	}
	_ = rows.Close()
	if len(batch) == 0 {
		return 0, 0, nil
	}

	const chunkSize = 100
	for start := 0; start < len(batch); start += chunkSize {
		end := min(start+chunkSize, len(batch))
		tx, err := s.db.BeginTx(ctx, nil)
		if err != nil {
			return rowsCompacted, bytesSaved, err
		}
		for _, item := range batch[start:end] {
			res, err := tx.ExecContext(ctx,
				`UPDATE messages SET tool_events_json = ? WHERE id = ? AND status != ?`,
				item.newRaw, item.id, string(StatusStreaming),
			)
			if err != nil {
				_ = tx.Rollback()
				return rowsCompacted, bytesSaved, err
			}
			if n, _ := res.RowsAffected(); n > 0 {
				rowsCompacted++
				bytesSaved += int64(item.oldBytes - len(item.newRaw))
			}
		}
		if err := tx.Commit(); err != nil {
			return rowsCompacted, bytesSaved, err
		}
	}
	return rowsCompacted, bytesSaved, nil
}
