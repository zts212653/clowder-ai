package engine

import (
	"fmt"
	"strings"
	"unicode/utf8"

	"github.com/meow-club/clowder-ai-air/internal/i18n"
)

func formatCommonsSchema(ddls []string, maxRunes int) string {
	return formatCommonsSchemaForLocale(ddls, maxRunes, i18n.LocaleZhCN)
}

func formatCommonsSchemaForLocale(ddls []string, maxRunes int, loc i18n.Locale) string {
	var cleaned []string
	for _, ddl := range ddls {
		if s := summarizeCommonsDDL(ddl); s != "" {
			cleaned = append(cleaned, s)
		}
	}
	if len(cleaned) == 0 || maxRunes <= 0 {
		return ""
	}
	var kept []string
	used := 0
	for i, item := range cleaned {
		line := "- " + item
		n := utf8.RuneCountInString(line)
		sep := 0
		if len(kept) > 0 {
			sep = 1
		}
		if used+sep+n > maxRunes {
			if len(kept) == 0 {
				kept = append(kept, truncateRunes(line, maxRunes))
				return wrapCommonsSchemaForLocale(kept, len(cleaned)-1, true, loc)
			}
			return wrapCommonsSchemaForLocale(kept, len(cleaned)-i, false, loc)
		}
		kept = append(kept, line)
		used += sep + n
	}
	return wrapCommonsSchemaForLocale(kept, 0, false, loc)
}

func wrapCommonsSchemaForLocale(kept []string, omitted int, truncatedFirst bool, loc i18n.Locale) string {
	c := systemCopyForLocale(loc)
	var b strings.Builder
	b.WriteString(strings.Join(kept, "\n"))
	if omitted > 0 {
		fmt.Fprintf(&b, c.schemaOmittedFmt, omitted)
	} else if truncatedFirst {
		b.WriteString(c.schemaTruncatedNote)
	}
	return b.String()
}

// summarizeCommonsDDL compacts a SQLite CREATE TABLE/VIEW statement into a readable
// one-line "`table`(col1, col2, ...)" or "view `name`" summary so L0 stays concise
// without losing table or column discoverability. Unrecognized statements fall back
// to a single-line DDL.
func summarizeCommonsDDL(ddl string) string {
	stripped := stripSQLComments(ddl)
	if stripped == "" {
		return ""
	}
	tokens := scanSQLHeadTokens(stripped)
	if len(tokens) < 3 || !strings.EqualFold(tokens[0].text, "CREATE") {
		return collapseWhitespace(stripped)
	}
	idx := 1
	if idx < len(tokens) && (strings.EqualFold(tokens[idx].text, "TEMP") || strings.EqualFold(tokens[idx].text, "TEMPORARY")) {
		idx++
	}
	if idx >= len(tokens) {
		return collapseWhitespace(stripped)
	}
	kind := strings.ToUpper(tokens[idx].text)
	if kind != "TABLE" && kind != "VIEW" {
		return collapseWhitespace(stripped)
	}
	idx++
	if idx+2 < len(tokens) &&
		strings.EqualFold(tokens[idx].text, "IF") &&
		strings.EqualFold(tokens[idx+1].text, "NOT") &&
		strings.EqualFold(tokens[idx+2].text, "EXISTS") {
		idx += 3
	}
	if idx >= len(tokens) {
		return collapseWhitespace(stripped)
	}
	nameTok := tokens[idx]
	name := unquoteSQLIdent(nameTok.text)
	rest := strings.TrimSpace(stripped[nameTok.end:])

	if kind == "VIEW" {
		if cols, ok := parseLeadingSQLColumnList(rest); ok && len(cols) > 0 {
			return fmt.Sprintf("view `%s`(%s)", name, strings.Join(cols, ", "))
		}
		return fmt.Sprintf("view `%s`", name)
	}
	cols, ok := parseCreateTableColumns(rest)
	if !ok || len(cols) == 0 {
		return collapseWhitespace(stripped)
	}
	return fmt.Sprintf("`%s`(%s)", name, strings.Join(cols, ", "))
}

type sqlHeadToken struct {
	text string
	end  int
}

func scanSQLHeadTokens(s string) []sqlHeadToken {
	var out []sqlHeadToken
	i, n := 0, len(s)
	for i < n && len(out) < 10 {
		for i < n && (s[i] == ' ' || s[i] == '\t' || s[i] == '\n' || s[i] == '\r') {
			i++
		}
		if i >= n || s[i] == '(' {
			break
		}
		start := i
		switch s[i] {
		case '"', '`', '\'':
			q := s[i]
			i++
			for i < n {
				if s[i] == q {
					if i+1 < n && s[i+1] == q {
						i += 2
						continue
					}
					i++
					break
				}
				i++
			}
		case '[':
			i++
			for i < n && s[i] != ']' {
				i++
			}
			if i < n {
				i++
			}
		default:
			for i < n && s[i] != ' ' && s[i] != '\t' && s[i] != '\n' && s[i] != '\r' && s[i] != '(' {
				i++
			}
		}
		out = append(out, sqlHeadToken{text: s[start:i], end: i})
	}
	return out
}

func stripSQLComments(s string) string {
	var b strings.Builder
	b.Grow(len(s))
	i, n := 0, len(s)
	for i < n {
		switch s[i] {
		case '\'', '"', '`':
			q := s[i]
			b.WriteByte(q)
			i++
			for i < n {
				b.WriteByte(s[i])
				if s[i] == q {
					if i+1 < n && s[i+1] == q {
						b.WriteByte(s[i+1])
						i += 2
						continue
					}
					i++
					break
				}
				i++
			}
		case '[':
			b.WriteByte('[')
			i++
			for i < n {
				b.WriteByte(s[i])
				if s[i] == ']' {
					i++
					break
				}
				i++
			}
		case '-':
			if i+1 < n && s[i+1] == '-' {
				i += 2
				for i < n && s[i] != '\n' {
					i++
				}
				b.WriteByte(' ')
				continue
			}
			b.WriteByte(s[i])
			i++
		case '/':
			if i+1 < n && s[i+1] == '*' {
				i += 2
				for i+1 < n && !(s[i] == '*' && s[i+1] == '/') {
					i++
				}
				if i+1 < n {
					i += 2
				}
				b.WriteByte(' ')
				continue
			}
			b.WriteByte(s[i])
			i++
		default:
			b.WriteByte(s[i])
			i++
		}
	}
	return strings.TrimSpace(b.String())
}

func extractLeadingParenBody(s string) (string, bool) {
	if !strings.HasPrefix(s, "(") {
		return "", false
	}
	depth := 0
	for i := 0; i < len(s); i++ {
		switch s[i] {
		case '\'', '"', '`':
			q := s[i]
			for i++; i < len(s); i++ {
				if s[i] == q {
					if i+1 < len(s) && s[i+1] == q {
						i++
						continue
					}
					break
				}
			}
		case '[':
			for i++; i < len(s) && s[i] != ']'; i++ {
			}
		case '(':
			depth++
		case ')':
			depth--
			if depth == 0 {
				return s[1:i], true
			}
		}
	}
	return "", false
}

func splitTopLevelSQLComma(body string) []string {
	var parts []string
	depth, start := 0, 0
	for i := 0; i < len(body); i++ {
		switch body[i] {
		case '\'', '"', '`':
			q := body[i]
			for i++; i < len(body); i++ {
				if body[i] == q {
					if i+1 < len(body) && body[i+1] == q {
						i++
						continue
					}
					break
				}
			}
		case '[':
			for i++; i < len(body) && body[i] != ']'; i++ {
			}
		case '(':
			depth++
		case ')':
			if depth > 0 {
				depth--
			}
		case ',':
			if depth == 0 {
				if item := strings.TrimSpace(body[start:i]); item != "" {
					parts = append(parts, item)
				}
				start = i + 1
			}
		}
	}
	if tail := strings.TrimSpace(body[start:]); tail != "" {
		parts = append(parts, tail)
	}
	return parts
}

func parseCreateTableColumns(rest string) ([]string, bool) {
	body, ok := extractLeadingParenBody(rest)
	if !ok {
		return nil, false
	}
	var cols []string
	for _, item := range splitTopLevelSQLComma(body) {
		toks := scanSQLHeadTokens(item)
		if len(toks) == 0 {
			continue
		}
		first := toks[0].text
		if !isQuotedSQLIdent(first) {
			switch strings.ToUpper(first) {
			case "PRIMARY", "UNIQUE", "CHECK", "FOREIGN", "CONSTRAINT":
				continue
			}
		}
		if col := unquoteSQLIdent(first); col != "" {
			cols = append(cols, col)
		}
	}
	return cols, true
}

func parseLeadingSQLColumnList(rest string) ([]string, bool) {
	body, ok := extractLeadingParenBody(rest)
	if !ok {
		return nil, false
	}
	var cols []string
	for _, item := range splitTopLevelSQLComma(body) {
		if col := unquoteSQLIdent(strings.TrimSpace(item)); col != "" {
			cols = append(cols, col)
		}
	}
	return cols, true
}

func isQuotedSQLIdent(tok string) bool {
	if len(tok) < 2 {
		return false
	}
	return (tok[0] == '"' && tok[len(tok)-1] == '"') ||
		(tok[0] == '`' && tok[len(tok)-1] == '`') ||
		(tok[0] == '[' && tok[len(tok)-1] == ']') ||
		(tok[0] == '\'' && tok[len(tok)-1] == '\'')
}

func unquoteSQLIdent(tok string) string {
	tok = strings.TrimSpace(tok)
	if !isQuotedSQLIdent(tok) {
		return tok
	}
	inner := tok[1 : len(tok)-1]
	switch tok[0] {
	case '"':
		return strings.ReplaceAll(inner, `""`, `"`)
	case '`':
		return strings.ReplaceAll(inner, "``", "`")
	case '\'':
		return strings.ReplaceAll(inner, "''", "'")
	default:
		return inner
	}
}

func collapseWhitespace(s string) string {
	return strings.Join(strings.Fields(s), " ")
}
