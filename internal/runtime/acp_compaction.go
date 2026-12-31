package runtime

import (
	"bytes"
	"encoding/json"
	"strings"
)

func extractACPCompactionText(raw json.RawMessage) string {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || bytes.Equal(trimmed, []byte("null")) {
		return ""
	}
	if text, _ := extractToolResultTextAndImages(trimmed); strings.TrimSpace(text) != "" {
		return strings.TrimSpace(text)
	}
	var obj struct {
		Message string `json:"message"`
		Error   string `json:"error"`
	}
	if json.Unmarshal(trimmed, &obj) == nil {
		if msg := firstNonEmptyStr(obj.Message, obj.Error); msg != "" {
			return msg
		}
	}
	return strings.TrimSpace(compactJSONOrEmpty(trimmed))
}

func emitACPCompactionStatus(
	status, trigger string,
	tokensBefore, tokensAfter int,
	summary, errMsg string,
	durMS int64,
	emit func(Event),
) {
	switch strings.ToLower(strings.TrimSpace(status)) {
	case "in_progress", "started", "running":
		emit(Event{
			Kind:                   EventCompaction,
			CompactionPhase:        "start",
			CompactionTrigger:      trigger,
			CompactionTokensBefore: tokensBefore,
		})
	case "completed", "done":
		emit(Event{
			Kind:                   EventCompaction,
			CompactionPhase:        "end",
			CompactionTrigger:      trigger,
			CompactionTokensBefore: tokensBefore,
			CompactionTokensAfter:  tokensAfter,
			CompactionSuccess:      true,
			Text:                   strings.TrimSpace(summary),
			DurationMS:             durMS,
		})
	case "cancelled", "canceled", "aborted":
		emit(Event{
			Kind:              EventCompaction,
			CompactionPhase:   "end",
			CompactionTrigger: trigger,
			CompactionSuccess: false,
			Err:               firstNonEmptyStr(errMsg, "压缩已取消"),
			DurationMS:        durMS,
		})
	case "failed", "error":
		emit(Event{
			Kind:              EventCompaction,
			CompactionPhase:   "end",
			CompactionTrigger: trigger,
			CompactionSuccess: false,
			Err:               firstNonEmptyStr(errMsg, "上下文压缩失败"),
			DurationMS:        durMS,
		})
	}
}

type acpCompactionUpdate struct {
	Status         string          `json:"status"`
	DurationMS     int64           `json:"durationMs"`
	CompactionID   string          `json:"compactionId"`
	Summary        json.RawMessage `json:"summary"`
	SummaryPreview string          `json:"summary_preview"`
	Error          json.RawMessage `json:"error"`
	Reason         string          `json:"reason"`
	TokensUsed     int             `json:"tokens_used"`
	TokensBefore   int             `json:"tokens_before"`
	TokensAfter    int             `json:"tokens_after"`
	ElapsedMS      int64           `json:"elapsed_ms"`
	Meta           map[string]any  `json:"_meta"`
}

func (p *acpEventParser) handleCompactionUpdate(u *acpCompactionUpdate, emit func(Event)) {
	trigger := strings.TrimSpace(u.Reason)
	tokensBefore := u.TokensBefore
	tokensAfter := u.TokensAfter
	if u.Meta != nil {
		if trigger == "" {
			if s, ok := u.Meta["reason"].(string); ok {
				trigger = strings.TrimSpace(s)
			}
		}
		tokensBefore = firstPositiveInt(tokensBefore, acpMetaInt(u.Meta, "tokensBefore", "tokens_before", "preTokens", "pre_tokens"))
		tokensAfter = firstPositiveInt(tokensAfter, acpMetaInt(u.Meta, "tokensAfter", "tokens_after", "postTokens", "post_tokens"))
	}
	emitACPCompactionStatus(
		u.Status,
		trigger,
		tokensBefore,
		tokensAfter,
		extractACPCompactionText(u.Summary),
		extractACPCompactionText(u.Error),
		firstPositiveInt64(u.DurationMS, u.ElapsedMS),
		emit,
	)
}

func (p *acpEventParser) handleCompactionSummaryChunk(u *acpSessionUpdate, emit func(Event)) {
	text, _ := u.Content.extractTextAndImages()
	if text == "" {
		return
	}
	emit(Event{
		Kind:              EventCompaction,
		CompactionPhase:   "progress",
		Text:              text,
		ToolOutputReplace: false,
	})
}

func (p *acpEventParser) handleOpenCodeMetaCompaction(raw any, emit func(Event)) {
	m, ok := raw.(map[string]any)
	if !ok {
		return
	}
	status, _ := m["status"].(string)
	reason, _ := m["reason"].(string)
	errMsg := ""
	switch e := m["error"].(type) {
	case string:
		errMsg = strings.TrimSpace(e)
	case map[string]any:
		errType, _ := e["type"].(string)
		if errType == "aborted" || errType == "compaction.interrupted" {
			status = "cancelled"
		} else if msg, _ := e["message"].(string); strings.TrimSpace(msg) != "" {
			errMsg = strings.TrimSpace(msg)
		}
	}
	emitACPCompactionStatus(status, strings.TrimSpace(reason), 0, 0, "", errMsg, 0, emit)
}

func (p *acpEventParser) handleGrokAutoCompact(kind string, u *acpCompactionUpdate, emit func(Event)) {
	switch kind {
	case "auto_compact_started":
		emitACPCompactionStatus("started", firstNonEmptyStr(u.Reason, "auto"), firstPositiveInt(u.TokensUsed, u.TokensBefore), 0, "", "", 0, emit)
	case "auto_compact_completed":
		emitACPCompactionStatus("completed", "auto", u.TokensBefore, u.TokensAfter, u.SummaryPreview, "", u.ElapsedMS, emit)
	case "auto_compact_failed":
		emitACPCompactionStatus("failed", "auto", 0, 0, "", extractACPCompactionText(u.Error), 0, emit)
	case "auto_compact_cancelled":
		emitACPCompactionStatus("cancelled", "auto", 0, 0, "", u.Reason, 0, emit)
	}
}
