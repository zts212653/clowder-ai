package main

import "fmt"

const (
	trayPopoverWidthDIP       = 312
	trayPopoverPadDIP         = 6
	trayPopoverHeaderHeightDP = 38
	trayPopoverRowHeightDIP   = 56
	trayPopoverMaxVisibleRows = 5
	trayPopoverGapDIP         = 6
)

type trayRect struct {
	Left, Top, Right, Bottom int
}

func (r trayRect) Width() int  { return r.Right - r.Left }
func (r trayRect) Height() int { return r.Bottom - r.Top }

func (r trayRect) Contains(x, y int) bool {
	return x >= r.Left && x < r.Right && y >= r.Top && y < r.Bottom
}

func intersectTrayRect(a, b trayRect) (trayRect, bool) {
	out := trayRect{
		Left:   max(a.Left, b.Left),
		Top:    max(a.Top, b.Top),
		Right:  min(a.Right, b.Right),
		Bottom: min(a.Bottom, b.Bottom),
	}
	return out, out.Right > out.Left && out.Bottom > out.Top
}

// trayPopoverContentHeightDIP returns the logical height of the popover for n rows.
func trayPopoverContentHeightDIP(itemCount int) int {
	if itemCount <= 0 {
		return 0
	}
	visible := min(itemCount, trayPopoverMaxVisibleRows)
	extraPeek := 0
	if itemCount > trayPopoverMaxVisibleRows {
		// Half-row peek hints that the list is scrollable.
		extraPeek = trayPopoverRowHeightDIP / 2
	}
	return trayPopoverPadDIP*2 + trayPopoverHeaderHeightDP + visible*trayPopoverRowHeightDIP + extraPeek
}

// computeTrayPopoverPositionTopDown computes the top-left origin of a tray
// popover in top-down screen coordinates (used on Windows; macOS converts Y
// from Cocoa's bottom-up coordinates). taskbarEdge: 0=left, 1=top, 2=right, 3=bottom.
func computeTrayPopoverPositionTopDown(
	anchor trayRect,
	workArea trayRect,
	taskbarEdge int,
	popW, popH, gap int,
) (x, y int) {
	anchorMidX := (anchor.Left + anchor.Right) / 2
	anchorMidY := (anchor.Top + anchor.Bottom) / 2

	switch taskbarEdge {
	case 0: // left
		x = max(anchor.Right+gap, workArea.Left+gap)
		y = anchorMidY - popH/2
	case 1: // top
		x = anchorMidX - popW/2
		y = max(anchor.Bottom+gap, workArea.Top+gap)
	case 2: // right
		x = min(anchor.Left-gap-popW, workArea.Right-gap-popW)
		y = anchorMidY - popH/2
	default: // bottom (standard)
		x = anchorMidX - popW/2
		y = min(anchor.Top-gap-popH, workArea.Bottom-gap-popH)
	}

	minX := workArea.Left + gap
	maxX := workArea.Right - gap - popW
	if maxX < minX {
		x = workArea.Left
	} else {
		x = clampInt(x, minX, maxX)
	}

	minY := workArea.Top + gap
	maxY := workArea.Bottom - gap - popH
	if maxY < minY {
		y = workArea.Top
	} else {
		y = clampInt(y, minY, maxY)
	}
	return x, y
}

// pointInTrayHoverZone reports whether screen point (px, py) lies inside the
// popover, inside the tray icon anchor, or inside the bridge corridor connecting
// the two so moving the cursor from icon to list never prematurely dismisses it.
func pointInTrayHoverZone(px, py int, popup, anchor trayRect, bridgePad int) bool {
	if popup.Contains(px, py) || anchor.Contains(px, py) {
		return true
	}
	if bridgePad < 0 {
		bridgePad = 0
	}
	// Vertical bridge between anchor and popup (bottom or top taskbar/menubar).
	overlapLeft := max(popup.Left, anchor.Left-bridgePad)
	overlapRight := min(popup.Right, anchor.Right+bridgePad)
	if overlapRight > overlapLeft {
		if anchor.Bottom <= popup.Top {
			corridor := trayRect{Left: overlapLeft, Top: anchor.Bottom, Right: overlapRight, Bottom: popup.Top}
			if corridor.Contains(px, py) {
				return true
			}
		} else if popup.Bottom <= anchor.Top {
			corridor := trayRect{Left: overlapLeft, Top: popup.Bottom, Right: overlapRight, Bottom: anchor.Top}
			if corridor.Contains(px, py) {
				return true
			}
		}
	}
	// Horizontal bridge (left or right taskbar).
	overlapTop := max(popup.Top, anchor.Top-bridgePad)
	overlapBottom := min(popup.Bottom, anchor.Bottom+bridgePad)
	if overlapBottom > overlapTop {
		if anchor.Right <= popup.Left {
			corridor := trayRect{Left: anchor.Right, Top: overlapTop, Right: popup.Left, Bottom: overlapBottom}
			if corridor.Contains(px, py) {
				return true
			}
		} else if popup.Right <= anchor.Left {
			corridor := trayRect{Left: popup.Right, Top: overlapTop, Right: anchor.Left, Bottom: overlapBottom}
			if corridor.Contains(px, py) {
				return true
			}
		}
	}
	return false
}

func clampInt(v, lo, hi int) int {
	if v < lo {
		return lo
	}
	if v > hi {
		return hi
	}
	return v
}

func formatTrayPopoverCopy(state trayPopoverState) (title, totalLabel, privacyLabel string) {
	if state.Locale == "en" {
		title = "Unread"
		if state.TotalUnread == 1 {
			totalLabel = "1 message"
		} else {
			totalLabel = fmt.Sprintf("%d messages", state.TotalUnread)
		}
		if state.HidePreview {
			privacyLabel = "Show preview"
		} else {
			privacyLabel = "Hide preview"
		}
		return title, totalLabel, privacyLabel
	}
	title = "未读消息"
	totalLabel = fmt.Sprintf("%d 条", state.TotalUnread)
	if state.HidePreview {
		privacyLabel = "显示内容"
	} else {
		privacyLabel = "隐藏内容"
	}
	return title, totalLabel, privacyLabel
}

func formatTrayPopoverItemPreview(item trayPopoverItem, hidePreview bool, locale string) string {
	if hidePreview {
		if locale == "en" {
			if item.Unread == 1 {
				return "1 new message"
			}
			return fmt.Sprintf("%d new messages", item.Unread)
		}
		return fmt.Sprintf("有 %d 条新消息", item.Unread)
	}
	if item.Preview != "" {
		return item.Preview
	}
	if locale == "en" {
		return "New message"
	}
	return "有新消息"
}
