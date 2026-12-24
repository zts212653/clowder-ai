package server

import (
	"bytes"
	"path/filepath"
	"regexp"
	"strings"
	"unicode/utf8"
)

const excerptBytes = 4096

func isTextExcerptCandidate(fileName, mimeType string) (ok, isMarkdown bool) {
	ext, media := strings.ToLower(filepath.Ext(fileName)), workMediaType(mimeType)
	switch ext {
	case ".html", ".htm", ".pdf", ".doc", ".docx", ".ppt", ".pptx", ".xls", ".xlsx", ".zip", ".gz", ".rar", ".7z", ".tar", ".bin", ".rtf", ".odt", ".ods", ".odp":
		return false, false
	}
	if safeMediaMIMEs[ext] != "" || workAudioVideoMIMEs[ext] != "" || media == "text/html" || (media != "" && media != "application/octet-stream" && media != "application/json" && !strings.HasPrefix(media, "text/")) {
		return false, false
	}
	switch ext {
	case ".md", ".markdown":
		return true, true
	case ".txt", ".log", ".csv", ".json":
		ok = true
	}
	_, code := extToLang[ext]
	return ok || code || strings.HasPrefix(media, "text/") || media == "application/json", media == "text/markdown"
}

var (
	excerptPrefix = regexp.MustCompile(`^(?:(?:#{1,6}|[-*+]|\d+[.)]|\[[ xX]\])\s+|>\s*)+`)
	excerptLink   = regexp.MustCompile(`!?\[([^]]*)\]\([^)]*\)`)
	excerptCode   = regexp.MustCompile("`([^`]+)`")
	excerptMarkup = regexp.MustCompile("\\*\\*([^*]+)\\*\\*|__([^_]+)__|~~([^~]+)~~|\\*([^*]+)\\*")
)

func cleanExcerptLine(line string) string {
	line = excerptPrefix.ReplaceAllString(line, "")
	if strings.Trim(line, "|-: \t") == "" || strings.Trim(line, "* \t") == "" || strings.Trim(line, "_ \t") == "" {
		return ""
	}
	line = excerptLink.ReplaceAllString(line, "$1")
	line = excerptCode.ReplaceAllString(line, "$1")
	line = excerptMarkup.ReplaceAllString(line, "$1$2$3$4")
	if strings.Contains(line, "|") {
		cells := strings.Split(line, "|")
		nonempty := cells[:0]
		for _, cell := range cells {
			if cell = strings.TrimSpace(cell); cell != "" {
				nonempty = append(nonempty, cell)
			}
		}
		line = strings.Join(nonempty, " · ")
	}
	return strings.Join(strings.Fields(line), " ")
}

func extractDocExcerpt(data []byte, truncated, isMarkdown bool) string {
	if truncated {
		// Only a valid but incomplete final rune can be caused by the read limit.
		for i := len(data) - 1; i >= 0 && len(data)-i < utf8.UTFMax; i-- {
			if utf8.RuneStart(data[i]) {
				if !utf8.FullRune(data[i:]) {
					data = data[:i]
				}
				break
			}
		}
	}
	if len(data) == 0 || bytes.IndexByte(data, 0) >= 0 || !utf8.Valid(data) {
		return ""
	}
	raw := strings.TrimPrefix(string(data), "\uFEFF")
	lines := strings.Split(strings.ReplaceAll(strings.ReplaceAll(raw, "\r\n", "\n"), "\r", "\n"), "\n")
	if isMarkdown && strings.TrimSpace(lines[0]) == "---" {
		lines = lines[1:]
		for i, line := range lines {
			if t := strings.TrimSpace(line); t == "---" || t == "..." {
				lines = lines[i+1:]
				break
			}
		}
	}
	var body, code []string
	var fence string
	for _, line := range lines {
		t := strings.TrimSpace(line)
		if t == "" {
			continue
		}
		if isMarkdown {
			if fence != "" {
				if strings.HasPrefix(t, fence) && strings.Trim(t, fence[:1]) == "" {
					fence = ""
				} else if len(code) < 4 {
					code = append(code, t)
				}
				continue
			}
			if strings.HasPrefix(t, "```") || strings.HasPrefix(t, "~~~") {
				fence = t[:len(t)-len(strings.TrimLeft(t, t[:1]))]
				continue
			}
			t = cleanExcerptLine(t)
		}
		if t != "" {
			body = append(body, t)
		}
		if len(body) == 4 {
			break
		}
	}
	if len(body) == 0 {
		body = code
	}
	joined := strings.Join(body, "\n")
	runes := []rune(joined)
	if len(runes) > 220 {
		return strings.TrimSpace(string(runes[:220])) + "…"
	}
	return joined
}
