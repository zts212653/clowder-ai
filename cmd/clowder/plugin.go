package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"net/http"
	"strings"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/i18n"
	"github.com/meow-club/clowder-ai-air/internal/library"
	"github.com/meow-club/clowder-ai-air/internal/localserver"
	"github.com/meow-club/clowder-ai-air/internal/netproxy"
	"github.com/meow-club/clowder-ai-air/internal/plugins"
)

func runPluginCLI(args []string, defaultDB string, out io.Writer) error {
	if len(args) == 0 || args[0] == "-h" || args[0] == "--help" || args[0] == "help" {
		printPluginHelp(out)
		return nil
	}
	sub := args[0]
	rest := args[1:]

	switch sub {
	case "list", "ls":
		return runPluginListCLI(rest, defaultDB, out)
	case "discover", "search":
		return runPluginDiscoverCLI(rest, defaultDB, out)
	case "install", "add":
		return runPluginInstallCLI(rest, defaultDB, out)
	case "check", "check-updates":
		return runPluginCheckCLI(rest, defaultDB, out)
	case "update", "upgrade":
		return runPluginUpdateCLI(rest, defaultDB, out)
	case "enable":
		return runPluginToggleCLI(rest, defaultDB, true, out)
	case "disable":
		return runPluginToggleCLI(rest, defaultDB, false, out)
	case "remove", "rm", "uninstall":
		return runPluginRemoveCLI(rest, defaultDB, out)
	case "reload":
		return runPluginReloadCLI(rest, defaultDB, out)
	default:
		return fmt.Errorf("unknown plugin subcommand %q (run `clowder plugin help`)", sub)
	}
}

func printPluginHelp(out io.Writer) {
	fmt.Fprint(out, cliT(`管理猫咖外部 CLI 插件（支持 Git 单插件仓/合集仓、压缩包 URL 与本地目录）

用法:
  clowder plugin list     [--json] [--data ...]
  clowder plugin discover [--refresh] [--direct] [--query 关键词] [--json]  扫描 GitHub topic:clowder-plugin 发现社区插件
  clowder plugin install  <git-url|owner/repo|archive-url|local-dir> [--path <子目录>] [--ref <分支/标签>] [--only id1,id2] [--json]
  clowder plugin check    [--json]                     检查已安装插件是否有远程更新
  clowder plugin update   [id | --all] [--json]        更新指定插件或全部远程插件
  clowder plugin enable   <id>                         启用插件
  clowder plugin disable  <id>                         禁用插件
  clowder plugin remove   <id>                         卸载插件
  clowder plugin reload                                通知运行中的服务从磁盘重载插件
`, `Manage external Clowder CLI plugins (Git repos, collections, archive URLs, or local dirs)

Usage:
  clowder plugin list     [--json] [--data ...]
  clowder plugin discover [--refresh] [--direct] [--query keyword] [--json] Discover community plugins via GitHub topic:clowder-plugin
  clowder plugin install  <git-url|owner/repo|archive-url|local-dir> [--path <subdir>] [--ref <branch/tag>] [--only id1,id2] [--json]
  clowder plugin check    [--json]                     Check installed plugins for remote updates
  clowder plugin update   [id | --all] [--json]        Update a specific plugin or all remote plugins
  clowder plugin enable   <id>                         Enable a plugin
  clowder plugin disable  <id>                         Disable a plugin
  clowder plugin remove   <id>                         Uninstall a plugin
  clowder plugin reload                                Tell running server to reload plugins from disk
`))
}

func runningPluginServerBase(dataPath string) string {
	st, err := localserver.ReadState(dataPath)
	if err != nil || st == nil || strings.TrimSpace(st.Addr) == "" {
		return ""
	}
	base := localserver.NormalizeLoopbackURL(st.Addr)
	client := &http.Client{Timeout: 1200 * time.Millisecond}
	resp, err := client.Get(base + "/api/v1/health")
	if err != nil {
		return ""
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return ""
	}
	return base
}

func pluginHTTPJSON(method, url string, body any, dst any) error {
	var r io.Reader
	if body != nil {
		b, err := json.Marshal(body)
		if err != nil {
			return err
		}
		r = bytes.NewReader(b)
	}
	req, err := http.NewRequest(method, url, r)
	if err != nil {
		return err
	}
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	client := &http.Client{Timeout: 120 * time.Second}
	resp, err := client.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	raw, err := io.ReadAll(resp.Body)
	if err != nil {
		return err
	}
	if resp.StatusCode >= 400 {
		var errDoc struct {
			Error string `json:"error"`
		}
		if json.Unmarshal(raw, &errDoc) == nil && errDoc.Error != "" {
			return errors.New(errDoc.Error)
		}
		return fmt.Errorf("HTTP %d: %s", resp.StatusCode, strings.TrimSpace(string(raw)))
	}
	if dst != nil && len(bytes.TrimSpace(raw)) > 0 {
		return json.Unmarshal(raw, dst)
	}
	return nil
}

func newOfflinePluginManager(dataPath string) *plugins.Manager {
	pm := plugins.NewManager(plugins.DefaultPluginsDir(dataPath), nil)
	pm.SetSystemCASyncer(netproxy.InstallSystemCAEnv)
	lib := library.NewManager(library.DefaultDirForDB(dataPath))
	lib.SetLocaleResolver(i18n.DetectCLILocale)
	pm.SetLibrarySyncer(func(bundled plugins.BundledLibrary) {
		skills := make([]library.PluginBundledSkill, 0, len(bundled.Skills))
		for _, sk := range bundled.Skills {
			skills = append(skills, library.PluginBundledSkill{
				PluginID: sk.PluginID,
				Name:     sk.Name,
				Dir:      sk.Dir,
			})
		}
		mcps := make([]library.PluginBundledMCP, 0, len(bundled.MCPServers))
		for _, srv := range bundled.MCPServers {
			mcps = append(mcps, library.PluginBundledMCP{
				PluginID:       srv.PluginID,
				Name:           srv.Name,
				Transport:      srv.Transport,
				Command:        srv.Command,
				Args:           srv.Args,
				Env:            srv.Env,
				URL:            srv.URL,
				Headers:        srv.Headers,
				StartupTimeout: srv.StartupTimeout,
				CallTimeout:    srv.CallTimeout,
				RouteMode:      srv.RouteMode,
				Note:           srv.Note,
			})
		}
		_, _ = lib.SyncPluginResources(library.PluginBundledResources{
			Skills:     skills,
			MCPServers: mcps,
		})
	})
	return pm
}

func runPluginListCLI(args []string, defaultDB string, out io.Writer) error {
	fs := flag.NewFlagSet("plugin list", flag.ContinueOnError)
	dataPath := fs.String("data", defaultDB, "SQLite database path")
	asJSON := fs.Bool("json", false, "output JSON")
	if err := fs.Parse(args); err != nil {
		return err
	}
	var list []plugins.PluginInfo
	var dir string
	if base := runningPluginServerBase(*dataPath); base != "" {
		var doc struct {
			Plugins []plugins.PluginInfo `json:"plugins"`
			Dir     string               `json:"dir"`
		}
		if err := pluginHTTPJSON(http.MethodGet, base+"/api/v1/plugins", nil, &doc); err == nil {
			list = doc.Plugins
			dir = doc.Dir
		}
	}
	if dir == "" {
		pm := plugins.NewManager(plugins.DefaultPluginsDir(*dataPath), nil)
		list = pm.Reload()
		dir = pm.Dir()
	}
	if *asJSON {
		b, _ := json.MarshalIndent(map[string]any{"dir": dir, "plugins": list}, "", "  ")
		fmt.Fprintln(out, string(b))
		return nil
	}
	if len(list) == 0 {
		fmt.Fprintf(out, "当前尚未安装任何外部插件（插件目录：%s）\n", dir)
		return nil
	}
	for _, p := range list {
		src := p.SourceType
		if p.Source != "" {
			src = p.Source
			if p.Commit != "" {
				src += "@" + p.Commit
			}
		}
		statusLabel := p.Status
		if p.Error != "" {
			statusLabel += " (" + p.Error + ")"
		}
		fmt.Fprintf(out, "%-14s v%-8s [%-8s] %-16s %s\n", p.ID, p.Version, statusLabel, p.Name, src)
	}
	return nil
}

func runPluginInstallCLI(args []string, defaultDB string, out io.Writer) error {
	fs := flag.NewFlagSet("plugin install", flag.ContinueOnError)
	dataPath := fs.String("data", defaultDB, "SQLite database path")
	subpath := fs.String("path", "", "plugin subdirectory inside repository")
	ref := fs.String("ref", "", "git branch, tag, or commit")
	onlyRaw := fs.String("only", "", "comma-separated plugin IDs to install from a collection repo")
	asJSON := fs.Bool("json", false, "output JSON")
	if err := fs.Parse(reorderFlagsFirst(args, flagPairSet("data", "path", "ref", "only"), flagPairSet("json"))); err != nil {
		return err
	}
	if fs.NArg() != 1 {
		return errors.New("用法: clowder plugin install <source> [--path <subdir>] [--ref <ref>] [--only id1,id2]")
	}
	var only []string
	if strings.TrimSpace(*onlyRaw) != "" {
		for _, seg := range strings.Split(*onlyRaw, ",") {
			if s := strings.TrimSpace(seg); s != "" {
				only = append(only, s)
			}
		}
	}
	req := plugins.InstallRequest{
		Source:  fs.Arg(0),
		Subpath: *subpath,
		Ref:     *ref,
		Only:    only,
	}

	var res plugins.InstallResult
	if base := runningPluginServerBase(*dataPath); base != "" {
		if err := pluginHTTPJSON(http.MethodPost, base+"/api/v1/plugins/install", req, &res); err != nil {
			return err
		}
	} else {
		pm := newOfflinePluginManager(*dataPath)
		pm.Reload()
		var err error
		res, err = pm.Install(context.Background(), req)
		if err != nil {
			return err
		}
	}
	if *asJSON {
		b, _ := json.MarshalIndent(res, "", "  ")
		fmt.Fprintln(out, string(b))
		return nil
	}
	for _, p := range res.Installed {
		fmt.Fprintf(out, "✓ 已安装插件 %s (%s v%s)\n", p.ID, p.Name, p.Version)
	}
	for _, s := range res.Skipped {
		fmt.Fprintf(out, "- 已跳过：%s\n", s)
	}
	return nil
}

func runPluginCheckCLI(args []string, defaultDB string, out io.Writer) error {
	fs := flag.NewFlagSet("plugin check", flag.ContinueOnError)
	dataPath := fs.String("data", defaultDB, "SQLite database path")
	asJSON := fs.Bool("json", false, "output JSON")
	if err := fs.Parse(args); err != nil {
		return err
	}
	var items []plugins.UpdateCheckItem
	if base := runningPluginServerBase(*dataPath); base != "" {
		var doc struct {
			Updates []plugins.UpdateCheckItem `json:"updates"`
		}
		if err := pluginHTTPJSON(http.MethodPost, base+"/api/v1/plugins/check-updates", nil, &doc); err != nil {
			return err
		}
		items = doc.Updates
	} else {
		pm := plugins.NewManager(plugins.DefaultPluginsDir(*dataPath), nil)
		pm.Reload()
		items = pm.CheckUpdates(context.Background(), "")
	}
	if *asJSON {
		b, _ := json.MarshalIndent(items, "", "  ")
		fmt.Fprintln(out, string(b))
		return nil
	}
	if len(items) == 0 {
		fmt.Fprintln(out, "没有已登记来源的插件")
		return nil
	}
	for _, it := range items {
		state := "已是最新"
		if it.Error != "" {
			state = "检查失败: " + it.Error
		} else if !it.Checkable {
			state = "无法自动检查，请重新安装"
		} else if it.ChangeType == "content" {
			state = "有内容更新"
		} else if it.UpdateAvailable {
			state = fmt.Sprintf("可更新 (%s → %s)", it.CurrentCommit, it.LatestCommit)
			if it.LatestVersion != "" {
				state = fmt.Sprintf("可更新 (v%s → v%s)", it.CurrentVersion, it.LatestVersion)
			}
		}
		fmt.Fprintf(out, "%-14s v%-8s %s\n", it.ID, it.CurrentVersion, state)
	}
	return nil
}

func printPluginResult(out io.Writer, r plugins.PluginUpdateResult) {
	switch {
	case r.Status == "failed":
		fmt.Fprintf(out, "✗ %s 更新失败：%s\n", r.ID, r.Error)
	case r.Status == "unchanged":
		fmt.Fprintf(out, "%s 已是最新\n", r.ID)
	case r.ChangeType == "content":
		fmt.Fprintf(out, "✓ %s 内容已更新 (v%s)\n", r.ID, r.CurrentVersion)
	default:
		fmt.Fprintf(out, "✓ 已更新 %s (v%s → v%s)\n", r.ID, r.CurrentVersion, r.LatestVersion)
	}
}

func runPluginUpdateCLI(args []string, defaultDB string, out io.Writer) error {
	fs := flag.NewFlagSet("plugin update", flag.ContinueOnError)
	dataPath := fs.String("data", defaultDB, "SQLite database path")
	all := fs.Bool("all", false, "update all installed plugins")
	asJSON := fs.Bool("json", false, "output JSON")
	if err := fs.Parse(reorderFlagsFirst(args, flagPairSet("data"), flagPairSet("all", "json"))); err != nil {
		return err
	}
	if !*all && fs.NArg() == 0 {
		*all = true
	}

	if *all {
		var doc struct {
			Results []plugins.PluginUpdateResult `json:"results"`
			Updated []plugins.PluginInfo         `json:"updated"`
			Errors  []string                     `json:"errors"`
		}
		if base := runningPluginServerBase(*dataPath); base != "" {
			if err := pluginHTTPJSON(http.MethodPost, base+"/api/v1/plugins/update-all", nil, &doc); err != nil {
				return err
			}
		} else {
			pm := newOfflinePluginManager(*dataPath)
			pm.Reload()
			doc.Updated, doc.Errors, doc.Results = pm.UpdateAll(context.Background())
		}
		if *asJSON {
			b, _ := json.MarshalIndent(doc, "", "  ")
			fmt.Fprintln(out, string(b))
			return nil
		}
		for _, r := range doc.Results {
			printPluginResult(out, r)
		}
		if len(doc.Results) == 0 {
			fmt.Fprintln(out, "没有可更新的插件")
		}
		return nil
	}

	id := fs.Arg(0)
	var info struct {
		plugins.PluginInfo
		Result plugins.PluginUpdateResult `json:"result"`
	}
	if base := runningPluginServerBase(*dataPath); base != "" {
		var doc struct {
			Result plugins.PluginUpdateResult `json:"result"`
			Plugin plugins.PluginInfo         `json:"plugin"`
		}
		if err := pluginHTTPJSON(http.MethodPost, base+"/api/v1/plugins/"+id+"/update", nil, &doc); err != nil {
			return err
		}
		info.PluginInfo, info.Result = doc.Plugin, doc.Result
	} else {
		pm := newOfflinePluginManager(*dataPath)
		pm.Reload()
		var err error
		info.PluginInfo, info.Result, err = pm.Update(context.Background(), id)
		if err != nil {
			return err
		}
	}
	if *asJSON {
		b, _ := json.MarshalIndent(info, "", "  ")
		fmt.Fprintln(out, string(b))
		return nil
	}
	printPluginResult(out, info.Result)
	return nil
}

func runPluginToggleCLI(args []string, defaultDB string, enabled bool, out io.Writer) error {
	fs := flag.NewFlagSet("plugin toggle", flag.ContinueOnError)
	dataPath := fs.String("data", defaultDB, "SQLite database path")
	if err := fs.Parse(reorderFlagsFirst(args, flagPairSet("data"), nil)); err != nil {
		return err
	}
	if fs.NArg() != 1 {
		return errors.New("请指定插件 ID")
	}
	id := fs.Arg(0)
	if base := runningPluginServerBase(*dataPath); base != "" {
		if err := pluginHTTPJSON(http.MethodPatch, base+"/api/v1/plugins/"+id, map[string]bool{"enabled": enabled}, nil); err != nil {
			return err
		}
	} else {
		pm := newOfflinePluginManager(*dataPath)
		pm.Reload()
		if _, err := pm.SetEnabled(id, enabled); err != nil {
			return err
		}
	}
	if enabled {
		fmt.Fprintf(out, "✓ 已启用插件 %s\n", id)
	} else {
		fmt.Fprintf(out, "✓ 已禁用插件 %s\n", id)
	}
	return nil
}

func runPluginRemoveCLI(args []string, defaultDB string, out io.Writer) error {
	fs := flag.NewFlagSet("plugin remove", flag.ContinueOnError)
	dataPath := fs.String("data", defaultDB, "SQLite database path")
	if err := fs.Parse(reorderFlagsFirst(args, flagPairSet("data"), nil)); err != nil {
		return err
	}
	if fs.NArg() != 1 {
		return errors.New("用法: clowder plugin remove <id>")
	}
	id := fs.Arg(0)
	if base := runningPluginServerBase(*dataPath); base != "" {
		if err := pluginHTTPJSON(http.MethodDelete, base+"/api/v1/plugins/"+id, nil, nil); err != nil {
			return err
		}
	} else {
		pm := newOfflinePluginManager(*dataPath)
		pm.Reload()
		if err := pm.RemoveContext(context.Background(), id); err != nil {
			return err
		}
	}
	fmt.Fprintf(out, "✓ 已卸载插件 %s\n", id)
	return nil
}

func runPluginReloadCLI(args []string, defaultDB string, out io.Writer) error {
	fs := flag.NewFlagSet("plugin reload", flag.ContinueOnError)
	dataPath := fs.String("data", defaultDB, "SQLite database path")
	if err := fs.Parse(args); err != nil {
		return err
	}
	if base := runningPluginServerBase(*dataPath); base != "" {
		var doc struct {
			Plugins []plugins.PluginInfo `json:"plugins"`
		}
		if err := pluginHTTPJSON(http.MethodPost, base+"/api/v1/plugins/reload", nil, &doc); err != nil {
			return err
		}
		fmt.Fprintf(out, "✓ 已热重载 %d 个插件\n", len(doc.Plugins))
		return nil
	}
	pm := newOfflinePluginManager(*dataPath)
	list := pm.Reload()
	fmt.Fprintf(out, "✓ 已校验 %d 个本地插件（服务当前未运行）\n", len(list))
	return nil
}

func runPluginDiscoverCLI(args []string, defaultDB string, out io.Writer) error {
	fs := flag.NewFlagSet("plugin discover", flag.ContinueOnError)
	dataPath := fs.String("data", defaultDB, "SQLite database path")
	refresh := fs.Bool("refresh", false, "bypass local 10m cache")
	direct := fs.Bool("direct", false, "query GitHub Search API directly")
	query := fs.String("query", "", "filter by keyword")
	asJSON := fs.Bool("json", false, "output JSON")
	if err := fs.Parse(args); err != nil {
		return err
	}
	var resp plugins.DiscoverResponse
	if base := runningPluginServerBase(*dataPath); base != "" {
		u := base + "/api/v1/plugins/discover"
		var qs []string
		if *refresh {
			qs = append(qs, "refresh=1")
		}
		if *direct {
			qs = append(qs, "direct=1")
		}
		if len(qs) > 0 {
			u += "?" + strings.Join(qs, "&")
		}
		if err := pluginHTTPJSON(http.MethodGet, u, nil, &resp); err != nil {
			return err
		}
	} else {
		pm := plugins.NewManager(plugins.DefaultPluginsDir(*dataPath), nil)
		pm.Reload()
		resp = pm.Discover(context.Background(), plugins.DiscoverOptions{
			Refresh: *refresh,
			Direct:  *direct,
		})
	}
	needle := strings.ToLower(strings.TrimSpace(*query))
	if needle != "" {
		filtered := make([]plugins.DiscoveredPlugin, 0, len(resp.Plugins))
		for _, p := range resp.Plugins {
			hay := strings.ToLower(p.ID + " " + p.Name + " " + p.Description + " " + p.Repo + " " + p.Author)
			if strings.Contains(hay, needle) {
				filtered = append(filtered, p)
			}
		}
		resp.Plugins = filtered
	}
	if *asJSON {
		b, _ := json.MarshalIndent(resp, "", "  ")
		fmt.Fprintln(out, string(b))
		return nil
	}
	if resp.Error != "" {
		fmt.Fprintf(out, "! 警告：%s\n", resp.Error)
	}
	if len(resp.Plugins) == 0 {
		fmt.Fprintf(out, "未发现带有 GitHub Topic `%s` 的插件\n", resp.Topic)
		return nil
	}
	fmt.Fprintf(out, "来源：%s（topic:%s，共 %d 个插件）\n", resp.Source, resp.Topic, len(resp.Plugins))
	for _, p := range resp.Plugins {
		badge := "社区"
		if p.Official {
			badge = "官方"
		}
		installedVer := strings.TrimPrefix(strings.TrimPrefix(strings.TrimSpace(p.InstalledVersion), "v"), "V")
		catalogVer := strings.TrimPrefix(strings.TrimPrefix(strings.TrimSpace(p.Version), "v"), "V")
		state := ""
		switch {
		case p.UpdateAvailable():
			state = fmt.Sprintf(" [可更新 v%s → v%s]", installedVer, catalogVer)
		case p.Installed && installedVer != "":
			state = fmt.Sprintf(" [已安装 v%s]", installedVer)
		case p.Installed:
			state = " [已安装]"
		}
		fmt.Fprintf(out, "%-14s v%-8s [%-2s ★%-4d] %-16s %s%s\n", p.ID, catalogVer, badge, p.Stars, p.Name, p.Repo, state)
	}
	return nil
}
