package browser

import "strings"

// diffSnapshots compares a previous accessibility snapshot against the current one.
// Returns (output, isDiff). When the page changed dramatically or no previous snapshot
// exists, returns the full current snapshot so the agent never loses context.
func diffSnapshots(prev, curr string) (string, bool) {
	if strings.TrimSpace(prev) == "" {
		return curr, false
	}
	if prev == curr {
		return "(no page changes)", true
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
		return "(no page changes)", true
	}
	// If more than 65% of the new page changed (e.g. navigation or major rerender), send full snapshot.
	if len(currLines) > 0 && totalChanged*100 > len(currLines)*130 {
		return curr, false
	}

	var sb strings.Builder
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
