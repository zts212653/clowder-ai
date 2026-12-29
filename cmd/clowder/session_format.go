package main

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/meow-club/clowder-ai-air/internal/friends"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func normalizeSessionAttachments(dataPath, topicID, topicGroupID string, atts []store.Attachment) []runtime.SessionAttachment {
	if len(atts) == 0 {
		return nil
	}
	out := make([]runtime.SessionAttachment, 0, len(atts))
	for _, att := range atts {
		gid, fid := friends.ParseGroupFileURL(att.URL)
		if fid == "" && strings.TrimSpace(att.URL) == "" && strings.TrimSpace(att.Path) == "" && strings.TrimSpace(topicGroupID) != "" && friends.IsSafeGroupIdentifier(att.ID) {
			gid, fid = strings.TrimSpace(topicGroupID), strings.TrimSpace(att.ID)
		}
		localPath := strings.TrimSpace(att.Path)
		if gid != "" && fid != "" {
			// Verify group file cache exists on disk so cleared cache never reports downloaded.
			if localPath != "" {
				if info, err := os.Stat(localPath); err != nil || info.IsDir() {
					localPath = ""
				}
			}
			if localPath == "" && strings.TrimSpace(dataPath) != "" && strings.TrimSpace(topicID) != "" {
				if p, err := friends.GroupFileLocalPath(dataPath+".attachments", topicID, fid, att.Name); err == nil {
					if info, serr := os.Stat(p); serr == nil && !info.IsDir() {
						localPath = p
					}
				}
			}
		}
		out = append(out, runtime.SessionAttachment{
			ID:         strings.TrimSpace(att.ID),
			Name:       att.Name,
			MimeType:   strings.TrimSpace(att.MimeType),
			Size:       att.Size,
			Lines:      att.Lines,
			Path:       localPath,
			Downloaded: localPath != "",
			GroupID:    gid,
			FileID:     fid,
		})
	}
	return out
}

func formatBytesCompact(n int64) string {
	switch {
	case n < 1024:
		return fmt.Sprintf("%dB", n)
	case n < 1024*1024:
		return fmt.Sprintf("%.1fKB", float64(n)/1024)
	default:
		return fmt.Sprintf("%.1fMB", float64(n)/(1024*1024))
	}
}

func formatAttachmentMeta(mimeType string, size int64, lines int) string {
	parts := []string{firstNonEmpty(mimeType, "file")}
	if lines > 0 {
		parts = append(parts, fmt.Sprintf("%d行", lines))
	}
	if size > 0 {
		parts = append(parts, formatBytesCompact(size))
	}
	return strings.Join(parts, ", ")
}

func formatSessionAttachmentLine(a runtime.SessionAttachment) string {
	meta := formatAttachmentMeta(a.MimeType, a.Size, a.Lines)
	if a.Downloaded && a.Path != "" {
		return fmt.Sprintf("[附件] %s (%s) -> %s", a.Name, meta, a.Path)
	}
	if a.GroupID != "" && a.FileID != "" {
		return fmt.Sprintf("[附件] %s (%s, 未下载, fileId=%s; 拉取: clowder group pull %s %s)", a.Name, meta, a.FileID, a.GroupID, a.FileID)
	}
	if a.FileID != "" {
		return fmt.Sprintf("[附件] %s (%s, 未下载, fileId=%s)", a.Name, meta, a.FileID)
	}
	return fmt.Sprintf("[附件] %s (%s, 未下载)", a.Name, meta)
}

func writeSessionReadOutput(result runtime.SessionReadResult, meta sessionReadMeta, maxChars int, asJSON bool, out io.Writer) error {
	if asJSON {
		payload := map[string]any{
			"ref": result.Ref, "source": result.Source, "sessionId": result.SessionID,
			"title": meta.Title, "cwd": result.Cwd, "totalTurns": result.TotalTurns,
			"fromTurn": result.FromTurn, "toTurn": result.ToTurn, "turns": result.Turns,
		}
		if meta.Kind != "" {
			payload["kind"] = meta.Kind
			payload["kindLabel"] = meta.KindLabel
		}
		if meta.GroupID != "" {
			payload["groupId"] = meta.GroupID
		}
		if len(meta.Related) > 0 {
			payload["related"] = meta.Related
		}
		enc := json.NewEncoder(out)
		enc.SetIndent("", "  ")
		return enc.Encode(payload)
	}

	header := fmt.Sprintf("# %s (turns %d-%d of %d)", result.Ref, result.FromTurn, result.ToTurn, result.TotalTurns)
	if meta.KindLabel != "" {
		header += " [" + meta.KindLabel + "]"
	}
	if meta.Title != "" {
		header += " | " + meta.Title
	}
	if meta.GroupID != "" {
		header += " | groupId: " + meta.GroupID
	}
	if result.Cwd != "" {
		header += " | cwd: " + result.Cwd
	}
	fmt.Fprintln(out, header)
	if len(meta.Related) > 0 {
		fmt.Fprintln(out, "关联会话：")
		for _, rel := range meta.Related {
			if rel.Title != "" {
				fmt.Fprintf(out, "  - [%s] %s | %s\n", rel.KindLabel, rel.Ref, rel.Title)
			} else {
				fmt.Fprintf(out, "  - [%s] %s\n", rel.KindLabel, rel.Ref)
			}
		}
	}
	if len(result.Turns) == 0 {
		fmt.Fprintln(out, "(empty)")
		return nil
	}

	remaining := maxChars
	for _, t := range result.Turns {
		if remaining <= 0 {
			fmt.Fprintln(out, "...(truncated by --max-chars; narrow with --turns)")
			break
		}
		ts := ""
		if !t.Timestamp.IsZero() {
			ts = " " + t.Timestamp.Local().Format("2006-01-02 15:04")
		}
		text := formatTurnDisplayBody(t)
		runeLen := utf8.RuneCountInString(text)
		if runeLen > remaining {
			r := []rune(text)
			text = string(r[:remaining]) + "…(truncated)"
			remaining = 0
		} else {
			remaining -= runeLen
		}
		fmt.Fprintf(out, "\n[turn #%d | %s%s]\n%s\n", t.Index, t.Role, ts, text)
	}
	return nil
}

func formatTurnDisplayBody(t runtime.SessionTurn) string {
	text := t.Text
	if len(t.Tools) > 0 {
		var lines strings.Builder
		for _, tool := range t.Tools {
			fmt.Fprintf(&lines, "%s [%s]", tool.Name, tool.Status)
			if tool.ExitCode != nil {
				fmt.Fprintf(&lines, " exit=%d", *tool.ExitCode)
			}
			if tool.DurationMS > 0 {
				fmt.Fprintf(&lines, " %dms", tool.DurationMS)
			}
			if tool.Error != "" {
				fmt.Fprintf(&lines, " %s", tool.Error)
			}
			lines.WriteByte('\n')
		}
		text = lines.String() + text
	}
	if len(t.Attachments) > 0 {
		var attLines strings.Builder
		for i, att := range t.Attachments {
			if i > 0 {
				attLines.WriteByte('\n')
			}
			attLines.WriteString(formatSessionAttachmentLine(att))
		}
		if text != "" {
			text = text + "\n" + attLines.String()
		} else {
			text = attLines.String()
		}
	}
	return text
}

func (c *sessionCatalog) appendDisplayNameMatches(
	ctx context.Context,
	ro *store.Store,
	query, kind, projectPath string,
	since time.Time,
	seenTopics map[string]bool,
	out []unifiedSessionHit,
) []unifiedSessionHit {
	if projectPath != "" || (len(c.friendByID) == 0 && len(c.nodeByID) == 0 && len(c.directGroupKeys) == 0) {
		return out
	}
	terms := strings.Fields(strings.ToLower(query))
	if len(terms) == 0 {
		return out
	}
	topics, err := ro.ListKeyedTopics(ctx, "")
	if err != nil {
		return out
	}
	for _, t := range topics {
		if seenTopics[t.ID] || (!since.IsZero() && t.UpdatedAt.Before(since)) {
			continue
		}
		hitKind, _ := c.classifyExternalKey(t.ExternalKey)
		if !sessionKindMatchesFilter(hitKind, kind) {
			continue
		}
		display := c.displayTitle(t.ExternalKey, t.Title)
		if display == t.Title {
			continue
		}
		low := strings.ToLower(display)
		matched := true
		for _, term := range terms {
			if !strings.Contains(low, term) {
				matched = false
				break
			}
		}
		if !matched {
			continue
		}
		seenTopics[t.ID] = true
		out = append(out, unifiedSessionHit{
			Source: "clowder", Kind: hitKind, KindLabel: sessionKindLabel(hitKind),
			Ref: "clowder:" + t.ID, Title: display, TurnIndex: 0, Role: "topic",
			Snippet: "[标题命中] " + display, Archived: t.Archived, Timestamp: t.UpdatedAt,
		})
	}
	return out
}
