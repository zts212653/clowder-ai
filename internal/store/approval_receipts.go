package store

import "strings"

// approvalReceiptPrefixes matches the exact markers written by
// engine.formatApprovalReceiptForLocale for settled decision/action receipts.
var approvalReceiptPrefixes = []string{
	"【拍板回执】",
	"【审批回执】",
	"[Decision Receipt]",
	"[Approval Receipt]",
}

// IsApprovalReceiptMessage reports whether m is a settled local approval or
// decision receipt (the only SenderSystem messages allowed as evolution evidence).
func IsApprovalReceiptMessage(m Message) bool {
	if m.SenderType != SenderSystem {
		return false
	}
	trimmed := strings.TrimSpace(m.Content)
	for _, prefix := range approvalReceiptPrefixes {
		if strings.HasPrefix(trimmed, prefix) {
			return true
		}
	}
	return false
}

// IsTrustedLocalCollaborationMessage reports whether m can serve as local public
// collaboration evidence for automatic evolution: complete, non-empty public
// user/agent messages or settled approval/decision receipts, excluding DM,
// incomplete, event, and scheduled trigger messages.
func IsTrustedLocalCollaborationMessage(m Message) bool {
	if m.ID == "" || m.EventMeta != nil || m.ScheduleMeta != nil || m.Status != StatusComplete {
		return false
	}
	if m.Channel != "" && m.Channel != ChannelPublic {
		return false
	}
	if strings.TrimSpace(m.Content) == "" {
		return false
	}
	switch m.SenderType {
	case SenderUser, SenderAgent:
		return true
	case SenderSystem:
		return IsApprovalReceiptMessage(m)
	default:
		return false
	}
}
