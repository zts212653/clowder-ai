package store

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
)

const (
	topicPreviewContentMaxRunes      = 100
	topicPreviewSenderMaxRunes       = 32
	settingTopicPreviewsBackfilledV1 = "maintenance_topic_previews_v1"
)

var previewMarkdownReplacer = strings.NewReplacer("**", "", "__", "", "~~", "", "`", "")

type sqlQueryExec interface {
	QueryRowContext(ctx context.Context, query string, args ...any) *sql.Row
	ExecContext(ctx context.Context, query string, args ...any) (sql.Result, error)
}

func isPreviewablePublicMessage(channel, senderType, status string) bool {
	if channel != "" && channel != string(ChannelPublic) {
		return false
	}
	if status != string(StatusComplete) {
		return false
	}
	switch SenderType(senderType) {
	case SenderUser, SenderAgent, SenderEvent, SenderSystem:
		return true
	default:
		return false
	}
}

// stripMarkdownForPreview removes lightweight inline Markdown punctuation so
// single-line chat list previews read like clean plain text.
func stripMarkdownForPreview(raw string) string {
	// Bound prefix work on very long messages while keeping enough headroom for
	// leading code fences or markdown punctuation before the first 100 runes.
	if len(raw) > 1024 {
		raw, _ = ClipRunes(raw, 360)
	}
	if !strings.ContainsAny(raw, "*_`#>[~\n\r\t") {
		s := strings.TrimSpace(raw)
		if !strings.Contains(s, "  ") {
			return s
		}
		return strings.Join(strings.Fields(s), " ")
	}
	lines := strings.Split(raw, "\n")
	parts := make([]string, 0, min(len(lines), 8))
	collected := 0
	for _, line := range lines {
		s := strings.TrimSpace(line)
		if s == "" || strings.HasPrefix(s, "```") {
			continue
		}
		for strings.HasPrefix(s, "#") || strings.HasPrefix(s, ">") {
			s = strings.TrimSpace(s[1:])
		}
		if len(s) >= 2 && (s[0] == '-' || s[0] == '*') && s[1] == ' ' {
			s = strings.TrimSpace(s[2:])
		}
		// Collapse inline markdown links [label](url) -> label.
		for {
			lbr := strings.IndexByte(s, '[')
			if lbr < 0 {
				break
			}
			mid := strings.Index(s[lbr+1:], "](")
			if mid < 0 {
				break
			}
			mid += lbr + 1
			rpar := strings.IndexByte(s[mid+2:], ')')
			if rpar < 0 {
				break
			}
			rpar += mid + 2
			s = s[:lbr] + s[lbr+1:mid] + s[rpar+1:]
		}
		s = previewMarkdownReplacer.Replace(s)
		if s = strings.TrimSpace(s); s != "" {
			parts = append(parts, s)
			collected += len(s)
			if collected >= topicPreviewContentMaxRunes*4 {
				break
			}
		}
	}
	return strings.Join(strings.Fields(strings.Join(parts, " ")), " ")
}

func formatPreviewSender(senderTypeRaw, senderName, agentID string) string {
	switch SenderType(senderTypeRaw) {
	case SenderEvent, SenderAgent:
		who := strings.TrimSpace(senderName)
		if who == "" {
			who = strings.TrimSpace(agentID)
		}
		if who != "" {
			clipped, _ := ClipRunes(who, topicPreviewSenderMaxRunes)
			return clipped
		}
	}
	return ""
}

func formatAttachmentPreviewName(firstName string) string {
	if name := strings.TrimSpace(firstName); name != "" {
		clippedName, _ := ClipRunes(name, 48)
		return "📎 " + clippedName
	}
	return "📎"
}

func formatMessageTopicPreview(senderTypeRaw, senderName, agentID, content string, attachments []Attachment) (sender, preview string) {
	if text := stripMarkdownForPreview(content); text != "" {
		preview, _ = ClipRunes(text, topicPreviewContentMaxRunes)
	} else if len(attachments) > 0 {
		preview = formatAttachmentPreviewName(attachments[0].Name)
	}
	if preview == "" {
		return "", ""
	}
	return formatPreviewSender(senderTypeRaw, senderName, agentID), preview
}

func formatTopicPreview(senderTypeRaw, senderName, agentID, contentHead, attachmentsJSON string) (sender, preview string) {
	if text := stripMarkdownForPreview(contentHead); text != "" {
		preview, _ = ClipRunes(text, topicPreviewContentMaxRunes)
	} else if trimmedAtt := strings.TrimSpace(attachmentsJSON); trimmedAtt != "" && trimmedAtt != "[]" {
		var atts []struct {
			Name string `json:"name"`
		}
		if err := json.Unmarshal([]byte(trimmedAtt), &atts); err == nil && len(atts) > 0 {
			preview = formatAttachmentPreviewName(atts[0].Name)
		}
	}
	if preview == "" {
		return "", ""
	}
	return formatPreviewSender(senderTypeRaw, senderName, agentID), preview
}

func refreshTopicPreviewExec(ctx context.Context, q sqlQueryExec, topicID string) error {
	if topicID == "" {
		return nil
	}
	var senderType, senderName, agentID, contentHead, attachmentsJSON string
	err := q.QueryRowContext(ctx, `
		SELECT sender_type, sender_name, agent_id, SUBSTR(content, 1, 512), attachments_json
		FROM messages
		WHERE topic_id = ?
		  AND (channel = '' OR channel = 'public')
		  AND status = 'complete'
		  AND sender_type IN ('user', 'agent', 'event', 'system')
		  AND (TRIM(SUBSTR(content, 1, 64)) != '' OR (attachments_json != '' AND attachments_json != '[]'))
		ORDER BY seq DESC
		LIMIT 1`, topicID,
	).Scan(&senderType, &senderName, &agentID, &contentHead, &attachmentsJSON)
	var sender, preview string
	if err == nil {
		sender, preview = formatTopicPreview(senderType, senderName, agentID, contentHead, attachmentsJSON)
	} else if !errors.Is(err, sql.ErrNoRows) {
		return err
	}
	_, err = q.ExecContext(ctx,
		`UPDATE topics SET last_message_preview = ?, last_message_sender = ? WHERE id = ?`,
		preview, sender, topicID,
	)
	return err
}

func (s *Store) refreshTopicPreviewByMessageID(ctx context.Context, messageID string) error {
	if messageID == "" {
		return nil
	}
	var topicID string
	err := s.db.QueryRowContext(ctx, `SELECT topic_id FROM messages WHERE id = ?`, messageID).Scan(&topicID)
	if errors.Is(err, sql.ErrNoRows) {
		return nil
	}
	if err != nil {
		return err
	}
	return refreshTopicPreviewExec(ctx, s.db, topicID)
}

// migrateTopicLastMessagePreviews performs a one-time idempotent backfill of
// topics.last_message_preview / last_message_sender for pre-existing databases.
func (s *Store) migrateTopicLastMessagePreviews(ctx context.Context) error {
	val, err := s.GetSetting(ctx, settingTopicPreviewsBackfilledV1)
	if err != nil || val == "1" {
		return err
	}
	var anyPending int
	if err := s.db.QueryRowContext(ctx, `SELECT EXISTS(SELECT 1 FROM topics WHERE last_message_preview = '')`).Scan(&anyPending); err != nil {
		return err
	}
	if anyPending == 0 {
		return s.SetSetting(ctx, settingTopicPreviewsBackfilledV1, "1")
	}
	rows, err := s.db.QueryContext(ctx, `
		SELECT t.id, m.sender_type, m.sender_name, m.agent_id,
		       SUBSTR(m.content, 1, 512), m.attachments_json
		FROM topics t
		JOIN messages m
		  ON m.topic_id = t.id
		 AND m.seq = (
		     SELECT m2.seq FROM messages m2
		     WHERE m2.topic_id = t.id
		       AND (m2.channel = '' OR m2.channel = 'public')
		       AND m2.status = 'complete'
		       AND m2.sender_type IN ('user', 'agent', 'event', 'system')
		       AND (TRIM(SUBSTR(m2.content, 1, 64)) != '' OR (m2.attachments_json != '' AND m2.attachments_json != '[]'))
		     ORDER BY m2.seq DESC
		     LIMIT 1
		 )
		WHERE t.last_message_preview = ''`)
	if err != nil {
		return fmt.Errorf("query topic previews backfill: %w", err)
	}
	type previewRow struct{ id, preview, sender string }
	var batch []previewRow
	for rows.Next() {
		var id, senderType, senderName, agentID, contentHead, attachmentsJSON string
		if err := rows.Scan(&id, &senderType, &senderName, &agentID, &contentHead, &attachmentsJSON); err != nil {
			_ = rows.Close()
			return err
		}
		sender, preview := formatTopicPreview(senderType, senderName, agentID, contentHead, attachmentsJSON)
		if preview != "" {
			batch = append(batch, previewRow{id: id, preview: preview, sender: sender})
		}
	}
	if err := rows.Err(); err != nil {
		_ = rows.Close()
		return err
	}
	_ = rows.Close()

	if len(batch) > 0 {
		tx, err := s.db.BeginTx(ctx, nil)
		if err != nil {
			return err
		}
		defer func() { _ = tx.Rollback() }()
		for _, it := range batch {
			if _, err := tx.ExecContext(ctx,
				`UPDATE topics SET last_message_preview = ?, last_message_sender = ? WHERE id = ? AND last_message_preview = ''`,
				it.preview, it.sender, it.id,
			); err != nil {
				return fmt.Errorf("backfill topic preview %s: %w", it.id, err)
			}
		}
		if err := tx.Commit(); err != nil {
			return err
		}
	}
	return s.SetSetting(ctx, settingTopicPreviewsBackfilledV1, "1")
}
