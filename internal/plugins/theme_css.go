package plugins

import (
	"errors"
	"fmt"
	"io"
	"regexp"
	"slices"
	"strings"
	"unicode/utf8"

	"github.com/tdewolff/parse/v2"
	"github.com/tdewolff/parse/v2/css"
)

var (
	errSheet     = errors.New("样式需要限定在本主题的根选择器内，且只引用包内资源")
	assetURL     = regexp.MustCompile(`url\("(assets/[a-zA-Z0-9_-][a-zA-Z0-9._-]*\.(?:woff2|png|webp|svg))"\)`)
	unsafeURL    = regexp.MustCompile(`(?i)(?:url|src|image|image-set|cross-fade|paint|element|expression|\blocal)\s*\(`)
	directAccent = regexp.MustCompile(`(?:^|;)\s*--blue\s*:\s*var\(\s*(--[a-zA-Z][a-zA-Z0-9_-]{0,63})\s*\)\s*(?:;|$)`)
)

type ThemePaletteSwatch struct {
	Paper string `json:"paper,omitempty"`
	Shell string `json:"shell,omitempty"`
	Ink   string `json:"ink,omitempty"`
	Blue  string `json:"blue,omitempty"`
}

type ThemeSwatches struct {
	Light ThemePaletteSwatch `json:"light"`
	Dark  ThemePaletteSwatch `json:"dark"`
}

func applySwatchDecls(dst *ThemePaletteSwatch, body string) {
	for _, decl := range strings.Split(body, ";") {
		colon := strings.IndexByte(decl, ':')
		if colon <= 0 {
			continue
		}
		key := strings.TrimSpace(decl[:colon])
		val := strings.TrimSpace(decl[colon+1:])
		if val == "" || strings.HasPrefix(strings.ToLower(val), "var(") {
			continue
		}
		switch key {
		case "--paper":
			dst.Paper = val
		case "--shell":
			dst.Shell = val
		case "--ink":
			dst.Ink = val
		case "--blue":
			dst.Blue = val
		}
	}
}

type sheetInfo struct {
	Text     string
	Assets   []string
	Aliases  [2]string
	Swatches ThemeSwatches
}

func themeRoot(id string) string { return `:root[data-air-theme="` + id + `"]` }

// Walk CSS tokens rather than splitting selectors on commas in :is() or
// rewriting IDs in asset names, strings or declarations. v1 has no nesting
// inside a style rule. Only conditional groups may contain further rules.
func scopeSheet(source, id, target string) (sheetInfo, error) {
	var result sheetInfo
	if !utf8.ValidString(source) || strings.ContainsAny(source, "\x00\\") || !validPluginIDRe.MatchString(target) {
		return result, errSheet
	}
	// Match the existing loader's removal of comments before examining URLs.
	clean := regexpCSSComments.ReplaceAllString(source, "")
	if strings.Contains(clean, "/*") || unsafeURL.MatchString(assetURL.ReplaceAllString(clean, "")) {
		return result, errSheet
	}
	for _, match := range assetURL.FindAllStringSubmatch(clean, -1) {
		if !slices.Contains(result.Assets, match[1]) {
			result.Assets = append(result.Assets, match[1])
		}
		if len(result.Assets) > 24 {
			return result, ErrThemeSize
		}
	}
	root := themeRoot(id)
	lex := css.NewLexer(parse.NewInputString(clean))
	var out strings.Builder
	var stack []css.TokenType
	var group, start, offset, copied int
	var inRule, found, grouped bool
	var header, at string
	for {
		kind, data := lex.Next()
		pos := offset
		offset += len(data)
		switch kind {
		case css.ErrorToken:
			if lex.Err() != io.EOF || len(stack) != 0 || group != 0 || inRule || !found || strings.TrimSpace(clean[start:]) != "" {
				return result, errSheet
			}
			out.WriteString(clean[copied:])
			result.Text = out.String()
			if len(result.Text) > maxThemeCSS {
				return result, ErrThemeSize
			}
			return result, nil
		case css.BadStringToken, css.BadURLToken, css.CDOToken, css.CDCToken, css.CommentToken:
			return result, errSheet
		case css.URLToken:
			if string(assetURL.Find(data)) != string(data) {
				return result, errSheet
			}
		case css.LeftParenthesisToken, css.FunctionToken:
			stack = append(stack, css.RightParenthesisToken)
		case css.LeftBracketToken:
			stack = append(stack, css.RightBracketToken)
		case css.RightParenthesisToken, css.RightBracketToken:
			if len(stack) == 0 || stack[len(stack)-1] != kind {
				return result, errSheet
			}
			stack = stack[:len(stack)-1]
		case css.AtKeywordToken:
			if inRule || at != "" || strings.TrimSpace(clean[start:pos]) != "" {
				return result, errSheet
			}
			at = string(data)
			switch at {
			case "@media", "@container", "@supports", "@font-face":
			default:
				return result, errSheet
			}
		case css.CommaToken, css.LeftBraceToken:
			if kind == css.CommaToken && (len(stack) > 0 || inRule || at != "") {
				continue
			}
			if inRule || len(stack) != 0 {
				return result, errSheet
			}
			header = strings.TrimSpace(clean[start:pos])
			if at == "" {
				rest, ok := strings.CutPrefix(header, root)
				if !ok || (rest != "" && !strings.ContainsAny(rest[:1], ".:#[ >+~\t\r\n\f")) {
					return result, errSheet
				}
				if id != target {
					i := start + strings.Index(clean[start:pos], root)
					out.WriteString(clean[copied:i])
					out.WriteString(themeRoot(target))
					copied = i + len(root)
				}
			}
			start = offset
			if kind == css.CommaToken {
				grouped = true
				continue
			}
			if at != "" && at != "@font-face" {
				group++
				if group > 32 {
					return result, errSheet
				}
			} else {
				inRule = true
			}
			at = ""
		case css.RightBraceToken:
			if len(stack) != 0 || at != "" {
				return result, errSheet
			}
			if inRule {
				body := strings.TrimSpace(clean[start:pos])
				if !grouped && group == 0 && (header == root || header == root+`[data-theme="dark"]` || header == root+`[data-theme="light"]`) {
					if header == root && strings.Contains(body, ":") {
						found = true
					}
					if header != root+`[data-theme="dark"]` {
						applySwatchDecls(&result.Swatches.Light, body)
					}
					if header != root+`[data-theme="light"]` {
						applySwatchDecls(&result.Swatches.Dark, body)
					}
					if m := directAccent.FindStringSubmatch(body); len(m) > 1 && m[1] != "--blue" {
						if header != root+`[data-theme="dark"]` {
							result.Aliases[0] = m[1]
						}
						if header != root+`[data-theme="light"]` {
							result.Aliases[1] = m[1]
						}
					}
				}
				inRule = false
				grouped = false
			} else if group > 0 && strings.TrimSpace(clean[start:pos]) == "" {
				group--
			} else {
				return result, errSheet
			}
			start = offset
		}
	}
}

var regexpCSSComments = regexp.MustCompile(`(?s)/\*.*?\*/`)

type ThemeValues struct {
	UnlinkAccent bool              `json:"unlinkAccent,omitempty"`
	Light        map[string]string `json:"light"`
	Dark         map[string]string `json:"dark"`
	Font         string            `json:"font"`
	Radius       string            `json:"radius"`
}

var paletteKeys = []string{"shell", "canvas", "paper", "card", "subtle", "elevated", "ink", "ink-strong", "ink-2", "ink-3", "hairline", "blue", "blue-hover", "blue-solid", "blue-solid-hover", "blue-tint", "blue-on-solid"}
var hexThemeColor = regexp.MustCompile(`^#[a-fA-F0-9]{6}([a-fA-F0-9]{2})?$`)

// ThemePaletteKeys returns the ordered list of customizable color tokens (without leading "--").
func ThemePaletteKeys() []string { return slices.Clone(paletteKeys) }

// ThemeFontOptions returns supported preset font keywords.
func ThemeFontOptions() []string { return []string{"system", "serif", "sans"} }

// ThemeRadiusOptions returns supported preset radius keywords.
func ThemeRadiusOptions() []string { return []string{"small", "medium", "large"} }

// BuiltinThemeTemplates returns supported built-in template IDs for theme creation.
func BuiltinThemeTemplates() []string { return []string{"minimal", "catcafe"} }

// Keep the v1 declaration order stable: existing editor metadata verifies the exact suffix.
var themeRadii = map[string]string{
	"":       "",
	"small":  "--r-sm:4px;--r-md:6px;--r-lg:10px;",
	"medium": "--r-sm:6px;--r-md:9px;--r-lg:14px;",
	"large":  "--r-sm:8px;--r-md:13px;--r-lg:20px;",
}
var themeFonts = map[string]string{
	"":       "",
	"system": "--font-body:system-ui,sans-serif;--font-code:ui-monospace,monospace;",
	"serif":  "--font-body:ui-serif,Georgia,serif;",
	"sans":   `--font-body:"Noto Sans SC Variable",sans-serif;`,
}

func compileTheme(id string, values ThemeValues, aliases [2]string) (string, error) {
	radius, validRadius := themeRadii[values.Radius]
	font, validFont := themeFonts[values.Font]
	if !validRadius || !validFont {
		return "", errSheet
	}
	root := themeRoot(id)
	var css strings.Builder
	css.WriteString("\n" + root + "{" + radius + font + "}")
	for i, pal := range []map[string]string{values.Light, values.Dark} {
		if len(pal) == 0 {
			continue
		}
		fmt.Fprintf(&css, `%s[data-theme="%s"]{`, root, []string{"light", "dark"}[i])
		count := 0
		for _, key := range paletteKeys {
			if value, ok := pal[key]; ok {
				if !hexThemeColor.MatchString(value) {
					return "", errSheet
				}
				fmt.Fprintf(&css, "--%s:%s;", key, value)
				if key == "blue" && aliases[i] != "" && !values.UnlinkAccent {
					fmt.Fprintf(&css, "%s:%s;", aliases[i], value)
				}
				count++
			}
		}
		if count != len(pal) {
			return "", errSheet
		}
		css.WriteString("}")
	}
	return css.String(), nil
}
