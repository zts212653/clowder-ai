package runtime

import (
	"bufio"
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"strings"
	"time"
)

func parseSessionFile(sf sessionFile, includeTools bool) (parsedSession, error) {
	switch sf.Source {
	case "claude":
		return parseClaudeSessionFile(sf, includeTools)
	case "codex":
		return parseCodexSessionFile(sf, includeTools)
	case "antigravity":
		return parseAntigravitySessionFile(sf, includeTools)
	case "gemini":
		return parseGeminiSessionFile(sf, includeTools)
	default:
		return parsedSession{}, fmt.Errorf("unsupported session source: %s", sf.Source)
	}
}

func forEachJSONLLine(path string, fn func(line []byte)) error {
	f, err := os.Open(path)
	if err != nil {
		return err
	}
	defer f.Close()

	reader := bufio.NewReaderSize(f, 128*1024)
	for {
		line, err := reader.ReadBytes('\n')
		trimmed := bytes.TrimSpace(line)
		if len(trimmed) > 0 && len(trimmed) <= 16*1024*1024 {
			fn(trimmed)
		}
		if err != nil {
			if errors.Is(err, io.EOF) {
				break
			}
			return err
		}
	}
	return nil
}

// --- Claude Code parser ---

func parseClaudeSessionFile(sf sessionFile, includeTools bool) (parsedSession, error) {
	ps := parsedSession{Source: "claude", SessionID: sf.SessionID}

	err := forEachJSONLLine(sf.Path, func(line []byte) {
		var row struct {
			Type      string `json:"type"`
			Cwd       string `json:"cwd"`
			SessionID string `json:"sessionId"`
			Timestamp string `json:"timestamp"`
			Message   struct {
				Role    string          `json:"role"`
				Content json.RawMessage `json:"content"`
			} `json:"message"`
		}
		if json.Unmarshal(line, &row) != nil {
			return
		}
		if row.SessionID != "" {
			ps.SessionID = row.SessionID
		}
		if row.Cwd != "" && ps.Cwd == "" {
			ps.Cwd = row.Cwd
		}
		if row.Type != "user" && row.Type != "assistant" {
			return
		}
		text := extractClaudeContent(row.Message.Content, includeTools)
		text = strings.TrimSpace(text)
		if text == "" {
			return
		}
		role := row.Type
		if row.Message.Role == "user" || row.Message.Role == "assistant" {
			role = row.Message.Role
		}
		ps.Turns = append(ps.Turns, SessionTurn{
			Index:     len(ps.Turns) + 1,
			Role:      role,
			Text:      text,
			Timestamp: parseFlexTime(row.Timestamp),
		})
	})
	return ps, err
}

func extractClaudeContent(raw json.RawMessage, includeTools bool) string {
	if len(raw) == 0 {
		return ""
	}
	var asStr string
	if json.Unmarshal(raw, &asStr) == nil {
		return asStr
	}
	var blocks []struct {
		Type    string          `json:"type"`
		Text    string          `json:"text"`
		Name    string          `json:"name"`
		Content json.RawMessage `json:"content"`
	}
	if json.Unmarshal(raw, &blocks) != nil {
		return ""
	}
	var parts []string
	for _, b := range blocks {
		switch b.Type {
		case "text":
			if s := strings.TrimSpace(b.Text); s != "" {
				parts = append(parts, s)
			}
		case "tool_use":
			if includeTools && b.Name != "" {
				parts = append(parts, "[tool:"+b.Name+"]")
			}
		case "tool_result":
			if includeTools {
				if s := extractNestedText(b.Content); s != "" {
					parts = append(parts, "[tool_result] "+truncateRunes(s, 300))
				}
			}
		}
	}
	return strings.Join(parts, "\n")
}

func extractNestedText(raw json.RawMessage) string {
	if len(raw) == 0 {
		return ""
	}
	var s string
	if json.Unmarshal(raw, &s) == nil {
		return strings.TrimSpace(s)
	}
	var blocks []struct {
		Text string `json:"text"`
	}
	if json.Unmarshal(raw, &blocks) == nil {
		var parts []string
		for _, b := range blocks {
			if t := strings.TrimSpace(b.Text); t != "" {
				parts = append(parts, t)
			}
		}
		return strings.Join(parts, "\n")
	}
	return ""
}

// --- Codex parser ---

func parseCodexSessionFile(sf sessionFile, includeTools bool) (parsedSession, error) {
	ps := parsedSession{Source: "codex", SessionID: sf.SessionID}

	err := forEachJSONLLine(sf.Path, func(line []byte) {
		var row struct {
			Type      string          `json:"type"`
			Timestamp string          `json:"timestamp"`
			Payload   json.RawMessage `json:"payload"`
		}
		if json.Unmarshal(line, &row) != nil || len(row.Payload) == 0 {
			return
		}
		switch row.Type {
		case "session_meta":
			var meta struct {
				ID  string `json:"id"`
				Cwd string `json:"cwd"`
			}
			if json.Unmarshal(row.Payload, &meta) == nil {
				if meta.ID != "" {
					ps.SessionID = meta.ID
				}
				if meta.Cwd != "" && ps.Cwd == "" {
					ps.Cwd = meta.Cwd
				}
			}
		case "turn_context":
			if ps.Cwd == "" {
				var tc struct {
					Cwd string `json:"cwd"`
				}
				if json.Unmarshal(row.Payload, &tc) == nil && tc.Cwd != "" {
					ps.Cwd = tc.Cwd
				}
			}
		case "response_item":
			var item struct {
				Type    string `json:"type"`
				Role    string `json:"role"`
				Name    string `json:"name"`
				Content []struct {
					Type string `json:"type"`
					Text string `json:"text"`
				} `json:"content"`
			}
			if json.Unmarshal(row.Payload, &item) != nil {
				return
			}
			if item.Type == "message" && (item.Role == "user" || item.Role == "assistant") {
				var parts []string
				for _, c := range item.Content {
					if c.Type == "input_text" || c.Type == "output_text" || c.Type == "text" {
						if t := strings.TrimSpace(c.Text); t != "" {
							parts = append(parts, t)
						}
					}
				}
				text := strings.TrimSpace(strings.Join(parts, "\n"))
				if text != "" {
					ps.Turns = append(ps.Turns, SessionTurn{
						Index:     len(ps.Turns) + 1,
						Role:      item.Role,
						Text:      text,
						Timestamp: parseFlexTime(row.Timestamp),
					})
				}
			} else if includeTools && (item.Type == "function_call" || item.Type == "custom_tool_call") && item.Name != "" {
				ps.Turns = append(ps.Turns, SessionTurn{
					Index:     len(ps.Turns) + 1,
					Role:      "assistant",
					Text:      "[tool:" + item.Name + "]",
					Timestamp: parseFlexTime(row.Timestamp),
				})
			}
		}
	})
	return ps, err
}

// --- Antigravity (agy) parser ---

func parseAntigravitySessionFile(sf sessionFile, includeTools bool) (parsedSession, error) {
	ps := parsedSession{Source: "antigravity", SessionID: sf.SessionID}

	err := forEachJSONLLine(sf.Path, func(line []byte) {
		var row struct {
			Type      string `json:"type"`
			Content   string `json:"content"`
			CreatedAt string `json:"created_at"`
			ToolCalls []struct {
				Name string `json:"name"`
			} `json:"tool_calls"`
		}
		if json.Unmarshal(line, &row) != nil {
			return
		}
		switch row.Type {
		case "USER_INPUT":
			text := cleanAntigravityUserInput(row.Content)
			if text == "" {
				return
			}
			ps.Turns = append(ps.Turns, SessionTurn{
				Index:     len(ps.Turns) + 1,
				Role:      "user",
				Text:      text,
				Timestamp: parseFlexTime(row.CreatedAt),
			})
		case "PLANNER_RESPONSE":
			var parts []string
			if text := strings.TrimSpace(row.Content); text != "" {
				parts = append(parts, text)
			}
			if includeTools && len(row.ToolCalls) > 0 {
				var names []string
				for _, tc := range row.ToolCalls {
					if tc.Name != "" {
						names = append(names, tc.Name)
					}
				}
				if len(names) > 0 {
					parts = append(parts, "[tools:"+strings.Join(names, ",")+"]")
				}
			}
			joined := strings.TrimSpace(strings.Join(parts, "\n"))
			if joined == "" {
				return
			}
			ps.Turns = append(ps.Turns, SessionTurn{
				Index:     len(ps.Turns) + 1,
				Role:      "assistant",
				Text:      joined,
				Timestamp: parseFlexTime(row.CreatedAt),
			})
		}
	})
	return ps, err
}

// --- Gemini CLI parser ---

func parseGeminiSessionFile(sf sessionFile, includeTools bool) (parsedSession, error) {
	ps := parsedSession{Source: "gemini", SessionID: sf.SessionID}
	raw, err := os.ReadFile(sf.Path)
	if err != nil {
		return ps, err
	}
	var doc struct {
		SessionID string `json:"sessionId"`
		Cwd       string `json:"cwd"`
		Messages  []struct {
			Type      string          `json:"type"`
			Role      string          `json:"role"`
			Content   json.RawMessage `json:"content"`
			Timestamp string          `json:"timestamp"`
		} `json:"messages"`
	}
	if err := json.Unmarshal(raw, &doc); err != nil {
		return ps, nil
	}
	if doc.SessionID != "" {
		ps.SessionID = doc.SessionID
	}
	if doc.Cwd != "" {
		ps.Cwd = doc.Cwd
	}
	for _, m := range doc.Messages {
		role := strings.ToLower(strings.TrimSpace(m.Role))
		if role == "" {
			role = strings.ToLower(strings.TrimSpace(m.Type))
		}
		switch role {
		case "user":
			role = "user"
		case "gemini", "model", "assistant":
			role = "assistant"
		default:
			continue
		}
		text := strings.TrimSpace(extractClaudeContent(m.Content, includeTools))
		if text == "" {
			continue
		}
		ps.Turns = append(ps.Turns, SessionTurn{
			Index:     len(ps.Turns) + 1,
			Role:      role,
			Text:      text,
			Timestamp: parseFlexTime(m.Timestamp),
		})
	}
	return ps, nil
}

func parseFlexTime(raw string) time.Time {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return time.Time{}
	}
	for _, layout := range []string{time.RFC3339Nano, time.RFC3339, "2006-01-02T15:04:05.999999"} {
		if ts, err := time.Parse(layout, raw); err == nil {
			return ts
		}
	}
	return time.Time{}
}

func truncateRunes(s string, maxRunes int) string {
	r := []rune(s)
	if len(r) <= maxRunes {
		return s
	}
	return string(r[:maxRunes]) + "…"
}

func cleanAntigravityUserInput(raw string) string {
	s := strings.TrimSpace(raw)
	if start := strings.Index(s, "<USER_REQUEST>"); start >= 0 {
		rest := s[start+len("<USER_REQUEST>"):]
		if end := strings.Index(rest, "</USER_REQUEST>"); end >= 0 {
			return strings.TrimSpace(rest[:end])
		}
		return strings.TrimSpace(rest)
	}
	if meta := strings.Index(s, "<ADDITIONAL_METADATA>"); meta >= 0 {
		s = strings.TrimSpace(s[:meta])
	}
	return s
}
