package main

import (
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/plugins"
	"github.com/meow-club/clowder-ai-air/internal/procutil"
)

const themeZipSuffix = ".clowder-theme.zip"

var themeSlugSanitizeRe = regexp.MustCompile(`[^a-z0-9_-]+`)

func runThemeCLI(args []string, defaultDB string, out io.Writer) error {
	if len(args) == 0 || isHelpFlag(args[0]) || args[0] == "help" {
		printThemeUsage(out)
		return nil
	}
	sub := strings.ToLower(strings.TrimSpace(args[0]))
	rest := args[1:]
	switch sub {
	case "list", "ls":
		return runThemeListCLI(rest, defaultDB, out)
	case "tokens", "spec":
		return runThemeTokensCLI(rest, out)
	case "create", "new":
		return runThemeCreateCLI(rest, defaultDB, out)
	case "pack":
		return runThemePackCLI(rest, defaultDB, out)
	case "inspect", "check", "verify":
		return runThemeInspectCLI(rest, out)
	case "export":
		return runThemeExportCLI(rest, defaultDB, out)
	default:
		printThemeUsage(out)
		return fmt.Errorf("unknown theme subcommand %q (expected: list | tokens | create | pack | inspect | export)", sub)
	}
}

func printThemeUsage(out io.Writer) {
	fmt.Fprint(out, cliT(`创建、校验、打包与发布猫咖外观主题包（*.clowder-theme.zip）

用法:
  clowder theme list    [--json] [--data ...]
  clowder theme tokens  [--json]
  clowder theme create  --name "主题名" [--id <id>] [--base minimal|catcafe]
                        [--light '{"paper":"#faf6ee","blue":"#1f7a6e"}' | @file.json]
                        [--dark  '{"paper":"#1c1a17","blue":"#4db6a8"}' | @file.json]
                        [--font system|serif|sans] [--radius small|medium|large]
                        [--author "..."] [--description "..."] [--version "1.0.0"]
                        [--out <path>] [--publish [--slug <slug>] [--title "..."] [--note "..."] [--open]] [--json]
  clowder theme pack    <dir> [--out <path>] [--publish [--slug <slug>] [--title "..."] [--note "..."] [--open]] [--json]
  clowder theme inspect <zip|dir> [--json]
  clowder theme export  <id> [--out <path>] [--publish [--slug <slug>] [--title "..."] [--note "..."] [--open]] [--json]

说明:
  - 推荐加 --publish 直接交稿为作品卡，用户可在对话内一键试穿、叠版（同 --slug 自动 v1→v2）并分享给好友/群。
  - 若指定 --slug 且未传 --id，自动生成稳定主题 ID（如 theme-<slug>），便于叠版更新时识别为同一主题。
`, `Create, validate, pack, and publish Clowder appearance theme packages (*.clowder-theme.zip)

Usage:
  clowder theme list    [--json] [--data ...]
  clowder theme tokens  [--json]
  clowder theme create  --name "Theme Name" [--id <id>] [--base minimal|catcafe]
                        [--light '{"paper":"#faf6ee","blue":"#1f7a6e"}' | @file.json]
                        [--dark  '{"paper":"#1c1a17","blue":"#4db6a8"}' | @file.json]
                        [--font system|serif|sans] [--radius small|medium|large]
                        [--author "..."] [--description "..."] [--version "1.0.0"]
                        [--out <path>] [--publish [--slug <slug>] [--title "..."] [--note "..."] [--open]] [--json]
  clowder theme pack    <dir> [--out <path>] [--publish [--slug <slug>] [--title "..."] [--note "..."] [--open]] [--json]
  clowder theme inspect <zip|dir> [--json]
  clowder theme export  <id> [--out <path>] [--publish [--slug <slug>] [--title "..."] [--note "..."] [--open]] [--json]

Notes:
  - Use --publish to deliver a theme card directly to Works for real-UI try-on, versioned iteration (same --slug -> v1/v2), and friend/group sharing.
  - When --slug is set without --id, a deterministic theme ID is derived so new versions update cleanly.
`))
}

type themeOutputFlags struct {
	outPath   *string
	publish   *bool
	slug      *string
	title     *string
	note      *string
	openInApp *bool
	apiFlag   *string
	topicID   *string
	agentID   *string
	asJSON    *bool
}

func bindThemeOutputFlags(fs *flag.FlagSet) themeOutputFlags {
	return themeOutputFlags{
		outPath:   fs.String("out", "", "Output .clowder-theme.zip path"),
		publish:   fs.Bool("publish", false, "Publish directly to Works as a try-on theme card"),
		slug:      fs.String("slug", "", "Work slug when --publish is set (same slug creates v2/v3)"),
		title:     fs.String("title", "", "Work title when --publish is set (defaults to theme name)"),
		note:      fs.String("note", "", "Work version note when --publish is set"),
		openInApp: fs.Bool("open", false, "Open the published work in Clowder"),
		apiFlag:   fs.String("api", "", "Clowder API base URL"),
		topicID:   fs.String("topic", os.Getenv("CLOWDER_TOPIC_ID"), "Originating topic ID"),
		agentID:   fs.String("agent", os.Getenv("CLOWDER_AGENT_ID"), "Publishing agent ID"),
		asJSON:    fs.Bool("json", false, "Output JSON"),
	}
}

func themeOutputValueFlags(extra ...string) map[string]bool {
	m := flagPairSet("out", "slug", "title", "note", "api", "topic", "agent")
	for _, k := range extra {
		m["-"+k] = true
		m["--"+k] = true
	}
	return m
}

func themeOutputBoolFlags() map[string]bool {
	return flagPairSet("publish", "open", "json", "h", "help")
}

func writeOrPublishThemeZip(zipBytes []byte, preview plugins.ThemePreview, f themeOutputFlags, verb, defaultDB string, out io.Writer) error {
	targetPath, cleanup, err := ensureThemeOutPath(*f.outPath, preview.Manifest.ID, *f.publish && strings.TrimSpace(*f.outPath) == "")
	if err != nil {
		return err
	}
	defer cleanup()
	if err := os.MkdirAll(filepath.Dir(targetPath), 0o755); err != nil {
		return err
	}
	if err := os.WriteFile(targetPath, zipBytes, 0o644); err != nil {
		return err
	}
	if *f.publish {
		pubTitle := strings.TrimSpace(*f.title)
		if pubTitle == "" {
			pubTitle = preview.Manifest.Name
		}
		pubSlug := strings.TrimSpace(*f.slug)
		if pubSlug == "" {
			pubSlug = preview.Manifest.ID
		}
		pubArgs := []string{targetPath, "--slug", pubSlug, "--title", pubTitle}
		for _, kv := range [][2]string{{"--api", *f.apiFlag}, {"--note", *f.note}, {"--topic", *f.topicID}, {"--agent", *f.agentID}} {
			if v := strings.TrimSpace(kv[1]); v != "" {
				pubArgs = append(pubArgs, kv[0], v)
			}
		}
		if *f.openInApp {
			pubArgs = append(pubArgs, "--open")
		}
		if *f.asJSON {
			pubArgs = append(pubArgs, "--json")
		}
		return runWorkPublishCLI(pubArgs, defaultDB, out)
	}
	if *f.asJSON {
		return encodeIndentedJSON(out, map[string]any{
			"path":     targetPath,
			"id":       preview.Manifest.ID,
			"name":     preview.Manifest.Name,
			"version":  preview.Manifest.Version,
			"revision": preview.Revision,
			"swatches": preview.Swatches,
			"assets":   len(preview.Assets),
			"size":     len(zipBytes),
		})
	}
	fmt.Fprintf(out, "✓ %s：%s（id=%s, v%s, %d bytes）\n  %s\n", verb, preview.Manifest.Name, preview.Manifest.ID, preview.Manifest.Version, len(zipBytes), targetPath)
	return nil
}

func runThemeTokensCLI(args []string, out io.Writer) error {
	fs := flag.NewFlagSet("theme tokens", flag.ContinueOnError)
	fs.SetOutput(out)
	asJSON := fs.Bool("json", false, "output JSON")
	if err := fs.Parse(args); err != nil {
		return err
	}
	spec := map[string]any{
		"templates":   plugins.BuiltinThemeTemplates(),
		"paletteKeys": plugins.ThemePaletteKeys(),
		"fonts":       plugins.ThemeFontOptions(),
		"radii":       plugins.ThemeRadiusOptions(),
		"colorFormat": "#RRGGBB or #RRGGBBAA",
		"zipSuffix":   themeZipSuffix,
		"cssRootRule": `:root[data-air-theme="<id>"] { ... }`,
		"darkRule":    `:root[data-air-theme="<id>"][data-theme="dark"] { ... }`,
	}
	if *asJSON {
		return encodeIndentedJSON(out, spec)
	}
	fmt.Fprintf(out, "底稿模板 (--base): %s\n", strings.Join(plugins.BuiltinThemeTemplates(), ", "))
	fmt.Fprintf(out, "色板键名 (--light / --dark JSON，值须为 #RRGGBB 或 #RRGGBBAA):\n  %s\n", strings.Join(plugins.ThemePaletteKeys(), ", "))
	fmt.Fprintf(out, "字体预设 (--font): %s\n", strings.Join(plugins.ThemeFontOptions(), ", "))
	fmt.Fprintf(out, "圆角预设 (--radius): %s\n", strings.Join(plugins.ThemeRadiusOptions(), ", "))
	fmt.Fprintln(out, "高级包目录规范 (clowder theme pack <dir>):")
	fmt.Fprintln(out, "  - clowder-plugin.json (schemaVersion: 2, kind: \"extension\", theme: { apiVersion: 1 })")
	fmt.Fprintln(out, "  - theme.css (所有选择器必须以 :root[data-air-theme=\"<id>\"] 开头；禁止远程 URL 与 local())")
	fmt.Fprintln(out, "  - assets/*.woff2|png|webp|svg (可选，最多 24 个引用，全包 ≤ 8 MiB)")
	fmt.Fprintln(out, "  - licenses/*.txt (可选，二创时保留原署名与许可)")
	return nil
}

func runThemeListCLI(args []string, defaultDB string, out io.Writer) error {
	fs := flag.NewFlagSet("theme list", flag.ContinueOnError)
	fs.SetOutput(out)
	dataPath := fs.String("data", defaultDB, "SQLite database path")
	asJSON := fs.Bool("json", false, "output JSON")
	if err := fs.Parse(args); err != nil {
		return err
	}
	var all []plugins.PluginInfo
	if base := runningPluginServerBase(*dataPath); base != "" {
		var doc struct {
			Plugins []plugins.PluginInfo `json:"plugins"`
		}
		if err := pluginHTTPJSON(http.MethodGet, base+"/api/v1/plugins", nil, &doc); err != nil {
			return err
		}
		all = doc.Plugins
	} else {
		pm := newOfflinePluginManager(*dataPath)
		pm.Reload()
		all = pm.List()
	}
	installed := make([]plugins.PluginInfo, 0)
	for _, p := range all {
		if p.Theme != nil && p.Theme.APIVersion == 1 {
			installed = append(installed, p)
		}
	}
	if *asJSON {
		return encodeIndentedJSON(out, map[string]any{
			"templates": plugins.BuiltinThemeTemplates(),
			"installed": installed,
		})
	}
	fmt.Fprintf(out, "内置底稿模板: %s\n", strings.Join(plugins.BuiltinThemeTemplates(), ", "))
	if len(installed) == 0 {
		fmt.Fprintln(out, "已安装自定义主题: （暂无）")
		return nil
	}
	fmt.Fprintf(out, "已安装自定义主题 (%d):\n", len(installed))
	for _, p := range installed {
		state := "已启用"
		if !p.Enabled {
			state = "已停用"
		}
		fmt.Fprintf(out, "  %-24s %-20s v%-8s [%s]\n", p.ID, p.Name, p.Version, state)
	}
	return nil
}

func parsePaletteJSONArg(raw string) (map[string]string, error) {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return nil, nil
	}
	data := []byte(raw)
	if strings.HasPrefix(raw, "@") {
		fp := strings.TrimSpace(strings.TrimPrefix(raw, "@"))
		if fp == "" {
			return nil, errors.New("空的色板文件路径")
		}
		b, err := os.ReadFile(fp)
		if err != nil {
			return nil, fmt.Errorf("读取色板文件 %s 失败: %w", fp, err)
		}
		data = b
	}
	var m map[string]string
	if err := json.Unmarshal(data, &m); err != nil {
		return nil, fmt.Errorf("解析色板 JSON 失败: %w", err)
	}
	clean := make(map[string]string, len(m))
	for k, v := range m {
		clean[strings.TrimPrefix(strings.TrimSpace(k), "--")] = strings.TrimSpace(v)
	}
	return clean, nil
}

func deriveThemeIDFromSlug(slug string) string {
	s := strings.ToLower(strings.TrimSpace(slug))
	s = themeSlugSanitizeRe.ReplaceAllString(s, "-")
	s = strings.Trim(s, "-_")
	if s == "" {
		return ""
	}
	const prefix = "theme-"
	if !strings.HasPrefix(s, prefix) {
		s = prefix + s
	}
	if len(s) > 32 {
		s = strings.TrimRight(s[:32], "-_")
	}
	return s
}

func ensureThemeOutPath(outFlag, id string, tempForPublish bool) (path string, cleanup func(), err error) {
	cleanup = func() {}
	outFlag = strings.TrimSpace(outFlag)
	if outFlag != "" {
		abs, err := filepath.Abs(outFlag)
		return abs, cleanup, err
	}
	fileName := id + themeZipSuffix
	if tempForPublish {
		tmpDir, err := os.MkdirTemp("", "clowder-theme-pub-*")
		if err != nil {
			return "", cleanup, err
		}
		return filepath.Join(tmpDir, fileName), func() { _ = procutil.RemoveAll(tmpDir) }, nil
	}
	baseDir := strings.TrimSpace(os.Getenv("CLOWDER_SCRATCH_DIR"))
	if baseDir == "" {
		baseDir = "."
	}
	abs, err := filepath.Abs(filepath.Join(baseDir, fileName))
	return abs, cleanup, err
}

func runThemeCreateCLI(args []string, defaultDB string, out io.Writer) error {
	fs := flag.NewFlagSet("theme create", flag.ContinueOnError)
	fs.SetOutput(out)
	name := fs.String("name", "", "Theme display name (1-64 chars)")
	id := fs.String("id", "", "Theme ID (optional; derived from --slug if omitted)")
	base := fs.String("base", "minimal", "Built-in base template: minimal | catcafe")
	lightRaw := fs.String("light", "", "Light palette JSON or @file.json")
	darkRaw := fs.String("dark", "", "Dark palette JSON or @file.json")
	font := fs.String("font", "", "Font preset: system | serif | sans")
	radius := fs.String("radius", "", "Radius preset: small | medium | large")
	author := fs.String("author", "", "Theme author")
	desc := fs.String("description", "", "Theme description")
	ver := fs.String("version", "1.0.0", "Theme version")
	outFlags := bindThemeOutputFlags(fs)

	reordered := reorderFlagsFirst(args,
		themeOutputValueFlags("name", "id", "base", "light", "dark", "font", "radius", "author", "description", "version"),
		themeOutputBoolFlags(),
	)
	if err := fs.Parse(reordered); err != nil {
		return err
	}
	if strings.TrimSpace(*name) == "" {
		return errors.New("请提供 --name 指定主题名称")
	}
	light, err := parsePaletteJSONArg(*lightRaw)
	if err != nil {
		return fmt.Errorf("--light: %w", err)
	}
	dark, err := parsePaletteJSONArg(*darkRaw)
	if err != nil {
		return fmt.Errorf("--dark: %w", err)
	}
	resolvedID := strings.TrimSpace(*id)
	if resolvedID == "" && strings.TrimSpace(*outFlags.slug) != "" {
		resolvedID = deriveThemeIDFromSlug(*outFlags.slug)
	}
	zipBytes, preview, err := plugins.BuildThemeZip(
		*base, resolvedID, *name, *author, *desc, *ver,
		plugins.ThemeValues{Light: light, Dark: dark, Font: strings.TrimSpace(*font), Radius: strings.TrimSpace(*radius)},
	)
	if err != nil {
		return err
	}
	return writeOrPublishThemeZip(zipBytes, preview, outFlags, "已生成主题包", defaultDB, out)
}

func runThemePackCLI(args []string, defaultDB string, out io.Writer) error {
	fs := flag.NewFlagSet("theme pack", flag.ContinueOnError)
	fs.SetOutput(out)
	outFlags := bindThemeOutputFlags(fs)
	if err := fs.Parse(reorderFlagsFirst(args, themeOutputValueFlags(), themeOutputBoolFlags())); err != nil {
		return err
	}
	if fs.NArg() < 1 {
		return errors.New("usage: clowder theme pack <dir> [--out <path>] [--publish ...]")
	}
	zipBytes, preview, err := plugins.PackThemeDir(fs.Arg(0))
	if err != nil {
		return err
	}
	return writeOrPublishThemeZip(zipBytes, preview, outFlags, "已校验并打包主题", defaultDB, out)
}

func runThemeInspectCLI(args []string, out io.Writer) error {
	fs := flag.NewFlagSet("theme inspect", flag.ContinueOnError)
	fs.SetOutput(out)
	asJSON := fs.Bool("json", false, "Output JSON")
	if err := fs.Parse(reorderFlagsFirst(args, nil, flagPairSet("json", "h", "help"))); err != nil {
		return err
	}
	if fs.NArg() < 1 {
		return errors.New("usage: clowder theme inspect <zip|dir> [--json]")
	}
	target := fs.Arg(0)
	info, err := os.Stat(target)
	if err != nil {
		return err
	}
	var preview plugins.ThemePreview
	if info.IsDir() {
		_, preview, err = plugins.PackThemeDir(target)
	} else {
		data, rerr := os.ReadFile(target)
		if rerr != nil {
			return rerr
		}
		preview, err = plugins.InspectThemeZip(data)
	}
	if err != nil {
		return err
	}
	if *asJSON {
		return encodeIndentedJSON(out, map[string]any{
			"manifest": preview.Manifest,
			"revision": preview.Revision,
			"swatches": preview.Swatches,
			"assets":   len(preview.Assets),
		})
	}
	fmt.Fprintf(out, "✓ 有效 v1 外观主题包：%s（id=%s, v%s）\n", preview.Manifest.Name, preview.Manifest.ID, preview.Manifest.Version)
	if preview.Manifest.Author != "" {
		fmt.Fprintf(out, "  作者: %s\n", preview.Manifest.Author)
	}
	if preview.Swatches != nil {
		fmt.Fprintf(out, "  浅色色板: paper=%s shell=%s ink=%s blue=%s\n",
			preview.Swatches.Light.Paper, preview.Swatches.Light.Shell, preview.Swatches.Light.Ink, preview.Swatches.Light.Blue)
		fmt.Fprintf(out, "  深色色板: paper=%s shell=%s ink=%s blue=%s\n",
			preview.Swatches.Dark.Paper, preview.Swatches.Dark.Shell, preview.Swatches.Dark.Ink, preview.Swatches.Dark.Blue)
	}
	fmt.Fprintf(out, "  静态资源: %d 个 · ETag: %s\n", len(preview.Assets), preview.Revision)
	return nil
}

func runThemeExportCLI(args []string, defaultDB string, out io.Writer) error {
	fs := flag.NewFlagSet("theme export", flag.ContinueOnError)
	fs.SetOutput(out)
	dataPath := fs.String("data", defaultDB, "SQLite database path")
	outFlags := bindThemeOutputFlags(fs)
	if err := fs.Parse(reorderFlagsFirst(args, themeOutputValueFlags("data"), themeOutputBoolFlags())); err != nil {
		return err
	}
	if fs.NArg() < 1 {
		return errors.New("usage: clowder theme export <id> [--out <path>] [--publish ...]")
	}
	id := strings.TrimSpace(fs.Arg(0))
	var zipBytes []byte
	var err error
	if base := strings.TrimSpace(*outFlags.apiFlag); base != "" || runningPluginServerBase(*dataPath) != "" {
		if base == "" {
			base = runningPluginServerBase(*dataPath)
		}
		client := &http.Client{Timeout: 30 * time.Second}
		resp, rerr := client.Get(strings.TrimRight(base, "/") + "/api/v1/themes/" + url.PathEscape(id) + "/export")
		if rerr != nil {
			return rerr
		}
		defer resp.Body.Close()
		raw, _ := io.ReadAll(io.LimitReader(resp.Body, plugins.ThemeUploadLimit+1))
		if resp.StatusCode >= 300 {
			return fmt.Errorf("导出主题失败 (%d): %s", resp.StatusCode, strings.TrimSpace(string(raw)))
		}
		zipBytes = raw
	} else {
		pm := newOfflinePluginManager(*dataPath)
		pm.Reload()
		zipBytes, err = pm.ExportTheme(id)
		if err != nil {
			return err
		}
	}
	preview, err := plugins.InspectThemeZip(zipBytes)
	if err != nil {
		return err
	}
	return writeOrPublishThemeZip(zipBytes, preview, outFlags, "已导出主题", defaultDB, out)
}
