package main

import (
	"embed"
	"flag"
	"fmt"
	"io"
	"strings"

	"github.com/meow-club/clowder-ai-air/internal/i18n"
)

//go:embed docs/zh.md docs/en.md
var embeddedDocsFS embed.FS

type docSection struct {
	Slug  string
	Title string
	Body  string
}

type parsedDoc struct {
	Full     string
	Sections []docSection
}

func loadEmbeddedDoc(loc i18n.Locale) (parsedDoc, error) {
	name := "docs/zh.md"
	if i18n.IsEnglish(loc) {
		name = "docs/en.md"
	}
	raw, err := embeddedDocsFS.ReadFile(name)
	if err != nil {
		return parsedDoc{}, fmt.Errorf("read embedded doc %s: %w", name, err)
	}
	return parseDocMarkdown(string(raw)), nil
}

// parseDocMarkdown splits an embedded markdown guide into topic sections delimited by
// `<!-- topic: <slug> -->` markers while stripping marker lines from Full output.
func parseDocMarkdown(raw string) parsedDoc {
	lines := strings.Split(strings.ReplaceAll(raw, "\r\n", "\n"), "\n")
	var fullLines []string
	var sections []docSection

	curSlug := ""
	curTitle := ""
	var curLines []string
	flush := func() {
		if curSlug == "" {
			return
		}
		sections = append(sections, docSection{
			Slug:  curSlug,
			Title: curTitle,
			Body:  strings.TrimSpace(strings.Join(curLines, "\n")),
		})
		curSlug = ""
		curTitle = ""
		curLines = nil
	}

	for _, line := range lines {
		if slug, ok := parseDocTopicMarker(line); ok {
			flush()
			curSlug = slug
			continue
		}
		fullLines = append(fullLines, line)
		if curSlug != "" {
			if curTitle == "" && strings.HasPrefix(line, "## ") {
				curTitle = strings.TrimSpace(strings.TrimPrefix(line, "## "))
			}
			curLines = append(curLines, line)
		}
	}
	flush()

	return parsedDoc{
		Full:     strings.TrimSpace(strings.Join(fullLines, "\n")),
		Sections: sections,
	}
}

func parseDocTopicMarker(line string) (string, bool) {
	t := strings.TrimSpace(line)
	if !strings.HasPrefix(t, "<!--") || !strings.HasSuffix(t, "-->") {
		return "", false
	}
	inner := strings.TrimSpace(strings.TrimSuffix(strings.TrimPrefix(t, "<!--"), "-->"))
	const prefix = "topic:"
	if !strings.HasPrefix(strings.ToLower(inner), prefix) {
		return "", false
	}
	slug := strings.ToLower(strings.TrimSpace(inner[len(prefix):]))
	if slug == "" {
		return "", false
	}
	return slug, true
}

func findDocSection(sections []docSection, query string) (docSection, bool) {
	q := strings.ToLower(strings.TrimSpace(query))
	if q == "" {
		return docSection{}, false
	}
	for _, s := range sections {
		if s.Slug == q {
			return s, true
		}
	}
	var matched []docSection
	for _, s := range sections {
		if strings.Contains(s.Slug, q) || strings.Contains(strings.ToLower(s.Title), q) {
			matched = append(matched, s)
		}
	}
	if len(matched) == 1 {
		return matched[0], true
	}
	return docSection{}, false
}

func resolveDocsLocale(langFlag string) (i18n.Locale, error) {
	raw := strings.TrimSpace(langFlag)
	if raw == "" {
		return i18n.DetectCLILocale(), nil
	}
	low := strings.ToLower(strings.ReplaceAll(raw, "_", "-"))
	switch {
	case low == "zh" || strings.HasPrefix(low, "zh-"):
		return i18n.LocaleZhCN, nil
	case low == "en" || strings.HasPrefix(low, "en-"):
		return i18n.LocaleEn, nil
	default:
		return "", fmt.Errorf(cliT("不支持的语言参数 %q（支持 zh 或 en）", "unsupported --lang %q (expected zh or en)"), raw)
	}
}

func printDocsHelp(out io.Writer) {
	fmt.Fprint(out, cliT(`用法:
  clowder docs                         查看完整的猫咖产品能力与新手上手指南
  clowder docs --list                  列出所有可用主题章节
  clowder docs <主题>                  查看指定主题章节（如 guide / collab / works）
  clowder docs --lang zh|en [主题]     指定输出语言（默认跟随 CLOWDER_LOCALE 或系统语言）
`, `Usage:
  clowder docs                         Show the full Clowder product & onboarding guide
  clowder docs --list                  List available guide topics
  clowder docs <topic>                 Show a specific guide section (e.g. guide, collab, works)
  clowder docs --lang zh|en [topic]    Override output language (defaults to CLOWDER_LOCALE or OS locale)
`))
}

func runDocsCLI(args []string, out io.Writer) error {
	fs := flag.NewFlagSet("docs", flag.ContinueOnError)
	fs.SetOutput(io.Discard)
	listOnly := fs.Bool("list", false, "list available topics")
	langFlag := fs.String("lang", "", "override language (zh or en)")
	helpFlag := fs.Bool("help", false, "show help")
	helpShort := fs.Bool("h", false, "show help")
	if err := parseFlags(fs, args); err != nil {
		return err
	}
	if *helpFlag || *helpShort {
		printDocsHelp(out)
		return nil
	}
	loc, err := resolveDocsLocale(*langFlag)
	if err != nil {
		return err
	}
	doc, err := loadEmbeddedDoc(loc)
	if err != nil {
		return err
	}

	rest := fs.Args()
	if len(rest) == 1 && (strings.EqualFold(rest[0], "help") || rest[0] == "-h" || rest[0] == "--help") {
		printDocsHelp(out)
		return nil
	}
	if *listOnly || (len(rest) == 1 && strings.EqualFold(rest[0], "list")) {
		fmt.Fprintln(out, i18n.Pick(loc, "可用主题（运行 `clowder docs <主题>` 查看单节，`clowder docs` 查看全文）：", "Available topics (run `clowder docs <topic>` for one section, or `clowder docs` for the full guide):"))
		for _, s := range doc.Sections {
			fmt.Fprintf(out, "  %-12s %s\n", s.Slug, s.Title)
		}
		return nil
	}
	if len(rest) == 0 {
		_, err := fmt.Fprintln(out, doc.Full)
		return err
	}

	query := strings.Join(rest, " ")
	sec, ok := findDocSection(doc.Sections, query)
	if !ok {
		var slugs []string
		for _, s := range doc.Sections {
			slugs = append(slugs, s.Slug)
		}
		return fmt.Errorf(
			i18n.Pick(loc, "未找到主题 %q；可用主题：%s（或运行 `clowder docs` 查看全文）", "unknown docs topic %q; available topics: %s (or run `clowder docs` for the full guide)"),
			query,
			strings.Join(slugs, ", "),
		)
	}
	_, err = fmt.Fprintln(out, sec.Body)
	return err
}
