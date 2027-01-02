package browser

import (
	"strings"
	"unicode/utf8"

	"github.com/meow-club/clowder-ai-air/internal/applog"
)

func (parsed *extToolResult) logStep(tool, original string) {
	textChars := utf8.RuneCountInString(parsed.Text)
	rawChars := utf8.RuneCountInString(original) + textChars
	truncated := strings.Contains(original, "... (truncated")
	var timing [3]int64
	copy(timing[:], parsed.Timing)
	parsed.Timing, parsed.Mode, parsed.Scoped = nil, "", false
	applog.Info("browser", "step", "tool", tool, "tab", parsed.TabID, "ready_ms", timing[0], "action_ms", timing[1], "tree_ms", timing[2],
		"raw_chars", rawChars, "sent_chars", utf8.RuneCountInString(parsed.Snapshot)+textChars, "truncated", truncated)
}

type snapshotBaseline struct{ mode, text string }

func diffNotice(curr string) string {
	const notice = "Action dispatched; outcome unconfirmed. No change detected in the captured content."
	if strings.Contains(curr, "(truncated") {
		return notice + " Snapshot truncated."
	}
	return notice
}

// diffSnapshots compares a previous accessibility snapshot against the current one.
// Returns (output, isDiff). When the page changed dramatically or no previous snapshot
// exists, returns the full current snapshot so the agent never loses context.
func diffSnapshots(prev, curr string) (string, bool) {
	if prev == curr {
		return diffNotice(curr), true
	}
	if strings.TrimSpace(prev) == "" {
		return curr, false
	}

	prevLines := strings.Split(prev, "\n")
	currLines := strings.Split(curr, "\n")

	prevCounts := make(map[string]int, len(prevLines))
	for _, l := range prevLines {
		prevCounts[l]++
	}
	currCounts := make(map[string]int, len(currLines))
	for _, l := range currLines {
		currCounts[l]++
	}

	var removed []string
	remPrev := make(map[string]int, len(currCounts))
	for k, v := range currCounts {
		remPrev[k] = v
	}
	for _, l := range prevLines {
		if remPrev[l] > 0 {
			remPrev[l]--
		} else {
			removed = append(removed, "- "+l)
		}
	}

	var added []string
	remCurr := make(map[string]int, len(prevCounts))
	for k, v := range prevCounts {
		remCurr[k] = v
	}
	for _, l := range currLines {
		if remCurr[l] > 0 {
			remCurr[l]--
		} else {
			added = append(added, "+ "+l)
		}
	}

	totalChanged := len(removed) + len(added)
	if totalChanged == 0 {
		return diffNotice(curr), true
	}
	// If more than 65% of the new page changed (e.g. navigation or major rerender), send full snapshot.
	if len(currLines) > 0 && totalChanged*100 > len(currLines)*130 {
		return curr, false
	}

	var sb strings.Builder
	if strings.Contains(curr, "(truncated") {
		sb.WriteString("Snapshot truncated.\n")
	}
	sb.WriteString("Page changes since last snapshot:\n")
	for _, l := range removed {
		sb.WriteString(l)
		sb.WriteByte('\n')
	}
	for _, l := range added {
		sb.WriteString(l)
		sb.WriteByte('\n')
	}
	return strings.TrimRight(sb.String(), "\n"), true
}
