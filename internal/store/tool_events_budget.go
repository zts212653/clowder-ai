package store

import "encoding/json"

// MaxPersistedToolEventsBytes is the hard per-message ceiling for messages.tool_events_json.
const MaxPersistedToolEventsBytes = 96 * 1024

func marshalToolEventsJSON(events []ToolEvent) []byte {
	if len(events) == 0 {
		return []byte("[]")
	}
	b, err := json.Marshal(events)
	if err != nil {
		return []byte("[]")
	}
	return b
}

// CompactToolEventsForStorage bounds a message's tool events so their JSON encoding
// never exceeds maxBytes (defaulting to MaxPersistedToolEventsBytes).
// Non-steer input/output payloads are cleared oldest-first; extreme event counts drop
// oldest middle non-steer events while preserving head, tail, and steer events.
func CompactToolEventsForStorage(events []ToolEvent, maxBytes int) []ToolEvent {
	out, _ := compactToolEventsWithBudget(events, maxBytes)
	return out
}

func marshalBoundedToolEvents(events []ToolEvent) string {
	_, raw := compactToolEventsWithBudget(events, MaxPersistedToolEventsBytes)
	return string(raw)
}

func compactToolEventsWithBudget(events []ToolEvent, maxBytes int) ([]ToolEvent, []byte) {
	if len(events) == 0 {
		return []ToolEvent{}, []byte("[]")
	}
	if maxBytes <= 0 {
		maxBytes = MaxPersistedToolEventsBytes
	}
	// Strict lower bound on marshaled JSON size (68B fixed fields per event + raw string lengths)
	// so oversized streaming slices skip an O(totalBytes) throwaway json.Marshal on every flush.
	est := 2
	for _, ev := range events {
		est += 68 + len(ev.ID) + len(ev.Type) + len(ev.ToolName) + len(ev.Input) + len(ev.Output)
	}
	var raw []byte
	if est <= maxBytes {
		if raw = marshalToolEventsJSON(events); len(raw) <= maxBytes {
			return events, raw
		}
		est = len(raw)
	}

	out := append([]ToolEvent(nil), events...)
	// 1. Clear input/output on non-steer events from oldest to newest until within budget.
	for i := range out {
		if out[i].Type == "steer" || (out[i].Input == "" && out[i].Output == "") {
			continue
		}
		est -= len(out[i].Input) + len(out[i].Output)
		out[i].Input = ""
		out[i].Output = ""
		if est <= maxBytes {
			if raw = marshalToolEventsJSON(out); len(raw) <= maxBytes {
				return out, raw
			}
			est = len(raw)
		}
	}
	if raw = marshalToolEventsJSON(out); len(raw) <= maxBytes {
		return out, raw
	}

	// 2. Extreme event count: drop oldest middle non-steer events, keeping head, steers, and tail.
	head := min(2, len(out))
	tailCap := min(len(out)-head, maxBytes/128)
	for {
		tailStart := len(out) - tailCap
		cand := make([]ToolEvent, 0, head+tailCap+4)
		cand = append(cand, out[:head]...)
		for i := head; i < len(out); i++ {
			if out[i].Type == "steer" || i >= tailStart {
				cand = append(cand, out[i])
			}
		}
		if raw = marshalToolEventsJSON(cand); len(raw) <= maxBytes {
			return cand, raw
		}
		if tailCap == 0 {
			break
		}
		tailCap /= 2
	}

	// 3. Final fallback for tiny budgets or huge steer bursts: keep latest event if it fits.
	if raw = marshalToolEventsJSON(out[len(out)-1:]); len(raw) <= maxBytes {
		return out[len(out)-1:], raw
	}
	return []ToolEvent{}, []byte("[]")
}
