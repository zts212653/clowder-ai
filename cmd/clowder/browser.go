package main

import (
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/browser"
	"github.com/meow-club/clowder-ai-air/internal/mcprouter"
	"github.com/meow-club/clowder-ai-air/internal/mcpstdio"
	"github.com/meow-club/clowder-ai-air/internal/memory"
	"github.com/meow-club/clowder-ai-air/internal/netproxy"
	"github.com/meow-club/clowder-ai-air/internal/websearch"
)

func resolveBrowserAPIURL(explicit, defaultDB string) string {
	if u := strings.TrimSpace(explicit); u != "" {
		return normalizeLoopbackURL(u)
	}
	if u := strings.TrimSpace(os.Getenv("CLOWDER_API_URL")); u != "" {
		return normalizeLoopbackURL(u)
	}
	absData, err := filepath.Abs(defaultDB)
	if err == nil {
		if st, err := readServerState(absData); err == nil && st.Addr != "" && isProcessAlive(st.PID) {
			return normalizeLoopbackURL(st.Addr)
		}
	}
	return normalizeLoopbackURL(defaultListenAddr)
}

func runMCPCLI(args []string, defaultDB string, in io.Reader, out io.Writer) error {
	if len(args) == 0 || args[0] == "-h" || args[0] == "--help" || args[0] == "help" {
		fmt.Fprintln(out, cliT(
			"用法:\n  clowder mcp browser    [--api http://127.0.0.1:3030]\n  clowder mcp web-search [--api http://127.0.0.1:3030]\n  clowder mcp memory     [--api http://127.0.0.1:3030]\n  clowder mcp artifacts  [--api http://127.0.0.1:3030]\n  clowder mcp router     [--agent <id>] [--api http://127.0.0.1:3030]",
			"Usage:\n  clowder mcp browser    [--api http://127.0.0.1:3030]\n  clowder mcp web-search [--api http://127.0.0.1:3030]\n  clowder mcp memory     [--api http://127.0.0.1:3030]\n  clowder mcp artifacts  [--api http://127.0.0.1:3030]\n  clowder mcp router     [--agent <id>] [--api http://127.0.0.1:3030]",
		))
		return nil
	}
	switch args[0] {
	case "browser":
		fs := flag.NewFlagSet("mcp browser", flag.ContinueOnError)
		apiURL := fs.String("api", "", "Clowder server base URL")
		dataPath := fs.String("data", defaultDB, "SQLite database path")
		if err := fs.Parse(args[1:]); err != nil {
			return err
		}
		return browser.ServeStdio(in, out, resolveBrowserAPIURL(*apiURL, *dataPath))
	case "web-search", "search":
		fs := flag.NewFlagSet("mcp web-search", flag.ContinueOnError)
		apiURL := fs.String("api", "", "Clowder server base URL")
		dataPath := fs.String("data", defaultDB, "SQLite database path")
		if err := fs.Parse(args[1:]); err != nil {
			return err
		}
		return websearch.ServeStdio(in, out, resolveBrowserAPIURL(*apiURL, *dataPath))
	case "artifacts", "memory":
		fs := flag.NewFlagSet("mcp "+args[0], flag.ContinueOnError)
		apiURL := fs.String("api", "", "Clowder server base URL")
		dataPath := fs.String("data", defaultDB, "SQLite database path")
		if err := fs.Parse(args[1:]); err != nil {
			return err
		}
		base := strings.TrimRight(resolveBrowserAPIURL(*apiURL, *dataPath), "/")
		if args[0] == "memory" {
			return memory.ServeStdio(in, out, base)
		}
		u, err := url.Parse(base)
		if err != nil || !netproxy.IsLoopbackTarget(u) {
			return fmt.Errorf("artifacts MCP requires a loopback API URL")
		}
		return mcpstdio.Serve(in, out, base+"/api/v1/artifacts/mcp", mcpstdio.ContextHeadersFromEnv())
	case "router":
		fs := flag.NewFlagSet("mcp router", flag.ContinueOnError)
		agentID := fs.String("agent", "", "Target CLI agent ID")
		apiURL := fs.String("api", "", "Clowder server base URL")
		dataPath := fs.String("data", defaultDB, "SQLite database path")
		if err := fs.Parse(args[1:]); err != nil {
			return err
		}
		return mcprouter.ServeStdio(in, out, resolveBrowserAPIURL(*apiURL, *dataPath), *agentID)
	default:
		return fmt.Errorf(cliT("未知 MCP 服务 %q（支持 browser, web-search, memory, artifacts, router）", "unknown mcp server %q (supported: browser, web-search, memory, artifacts, router)"), args[0])
	}
}

func runSearchCLI(args []string, defaultDB string, out io.Writer) error {
	fs := flag.NewFlagSet("search", flag.ContinueOnError)
	count := fs.Int("n", websearch.DefaultCount, "Number of results (1-20)")
	asJSON := fs.Bool("json", false, "Print raw JSON")
	apiURL := fs.String("api", "", "Clowder server base URL")
	dataPath := fs.String("data", defaultDB, "SQLite database path")
	if err := fs.Parse(args); err != nil {
		return err
	}
	query := strings.TrimSpace(strings.Join(fs.Args(), " "))
	if query == "" {
		fmt.Fprintln(out, cliT("用法: clowder search [-n 5] [--json] <查询关键词>", "Usage: clowder search [-n 5] [--json] <query>"))
		return nil
	}
	base := resolveBrowserAPIURL(*apiURL, *dataPath)
	payload, _ := json.Marshal(websearch.SearchRequest{Query: query, Count: *count})
	client := &http.Client{Timeout: 30 * time.Second}
	resp, err := client.Post(base+"/api/v1/web-search/search", "application/json", strings.NewReader(string(payload)))
	if err != nil {
		return fmt.Errorf("无法连接本机猫咖服务 (%s): %w", base, err)
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(resp.Body)
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return fmt.Errorf("搜索失败 (%d): %s", resp.StatusCode, strings.TrimSpace(string(raw)))
	}
	if *asJSON {
		fmt.Fprintf(out, "%s\n", strings.TrimSpace(string(raw)))
		return nil
	}
	var res websearch.SearchResponse
	if err := json.Unmarshal(raw, &res); err != nil {
		return err
	}
	fmt.Fprintln(out, websearch.FormatSearchText(res))
	return nil
}

func runBrowserCLI(args []string, defaultDB string, out io.Writer) error {
	if len(args) == 0 || args[0] == "-h" || args[0] == "--help" || args[0] == "help" {
		fmt.Fprint(out, cliT(`用法:
  clowder browser install   [--dir ~/Clowder Browser Extension] [--open]  释放扩展文件夹（可自动弹出 Chrome）
  clowder browser uninstall [--remove-folder] [--open]                    卸载 MCP 并清空标签（默认保留扩展目录）
  clowder browser status    [--json]                                      查看扩展连接与托管标签数
  clowder browser clean                                                   一键关闭全部 Agent 托管标签页
`, `Usage:
  clowder browser install   [--dir ~/Clowder Browser Extension] [--open]  Extract extension folder (optionally open Chrome)
  clowder browser uninstall [--remove-folder] [--open]                    Uninstall MCP and close tabs (keeps extension folder by default)
  clowder browser status    [--json]                                      Show extension connection and managed tab count
  clowder browser clean                                                   Close all agent-managed browser tabs
`))
		return nil
	}

	sub, rest := args[0], args[1:]
	switch sub {
	case "install":
		return runBrowserInstallCLI(rest, defaultDB, out)
	case "uninstall":
		return runBrowserUninstallCLI(rest, defaultDB, out)
	case "status":
		return runBrowserStatusCLI(rest, defaultDB, out)
	case "clean":
		return runBrowserCleanCLI(rest, defaultDB, out)
	default:
		return fmt.Errorf("unknown browser subcommand %q (supported: install, uninstall, status, clean)", sub)
	}
}

func runBrowserInstallCLI(rest []string, defaultDB string, out io.Writer) error {
	fs := flag.NewFlagSet("browser install", flag.ContinueOnError)
	dir := fs.String("dir", browser.DefaultDir(), "Target folder for the Chrome extension")
	apiURL := fs.String("api", "", "Clowder server base URL")
	dataPath := fs.String("data", defaultDB, "SQLite database path")
	openUI := fs.Bool("open", false, "Open Chrome extensions page and reveal extension folder")
	if err := fs.Parse(rest); err != nil {
		return err
	}
	base := resolveBrowserAPIURL(*apiURL, *dataPath)
	if err := browser.Write(*dir, base); err != nil {
		return err
	}
	var openNote string
	if *openUI {
		res, oerr := browser.OpenExtensions(browser.OpenOptions{ActivateOnFallback: true})
		_ = browser.RevealExtensionDir(*dir)
		if oerr == nil && res.OpenedExtensionsPage {
			openNote = fmt.Sprintf("\n已在 %s 打开 %s 并弹出扩展文件夹。\n", res.BrowserName, res.ExtensionsURL)
		} else if oerr == nil && res.CopiedURL {
			openNote = fmt.Sprintf("\n已复制 %s 到剪贴板并切到 %s（粘贴回车即可打开扩展页），同时已弹出扩展文件夹。\n", res.ExtensionsURL, res.BrowserName)
		}
	}
	fmt.Fprintf(out, "已释放 Clowder Browser 扩展（v%s）到：\n  %s%s\n加载步骤：\n  1. 在浏览器打开 chrome://extensions（Brave/Edge 等对应 brave://extensions / edge://extensions）\n  2. 开启右上角「开发者模式」\n  3. 直接将上方文件夹拖进浏览器，或点「加载已解压的扩展程序」选择该文件夹\n", browser.ExtensionVersion(), *dir, openNote)
	return nil
}

func runBrowserUninstallCLI(rest []string, defaultDB string, out io.Writer) error {
	fs := flag.NewFlagSet("browser uninstall", flag.ContinueOnError)
	removeFolder := fs.Bool("remove-folder", false, "Also delete ~/Clowder Browser Extension folder on disk")
	keepFolder := fs.Bool("keep-folder", false, "Keep ~/Clowder Browser Extension folder on disk (default, kept for compatibility)")
	openChrome := fs.Bool("open", false, "Open Chrome extension details page to remove it from Chrome")
	apiURL := fs.String("api", "", "Clowder server base URL")
	dataPath := fs.String("data", defaultDB, "SQLite database path")
	if err := fs.Parse(rest); err != nil {
		return err
	}
	if *removeFolder && *keepFolder {
		return fmt.Errorf("不能同时指定 --remove-folder 和 --keep-folder")
	}
	wantRemoveFolder := *removeFolder
	base := resolveBrowserAPIURL(*apiURL, *dataPath)
	payload := fmt.Sprintf(`{"removeFolder":%v,"openChrome":%v}`, wantRemoveFolder, *openChrome)
	resp, err := (&http.Client{Timeout: 10 * time.Second}).Post(base+"/api/v1/browser/uninstall", "application/json", strings.NewReader(payload))
	if err != nil {
		if wantRemoveFolder {
			if rerr := browser.Remove(browser.DefaultDir()); rerr != nil {
				return rerr
			}
			fmt.Fprintln(out, "本机猫咖服务未运行；已清理本地扩展目录。")
			return nil
		}
		fmt.Fprintln(out, "本机猫咖服务未运行；已保留本地扩展目录。")
		return nil
	}
	defer resp.Body.Close()
	raw, err := io.ReadAll(resp.Body)
	if err != nil {
		return err
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return fmt.Errorf("卸载失败 (%d): %s", resp.StatusCode, strings.TrimSpace(string(raw)))
	}
	var res struct {
		ClosedTabs        int    `json:"closedTabs"`
		FolderRemoved     bool   `json:"folderRemoved"`
		FolderRemoveError string `json:"folderRemoveError"`
		Status            struct {
			ExtensionDir string `json:"extensionDir"`
		} `json:"status"`
	}
	if err := json.Unmarshal(raw, &res); err != nil {
		return fmt.Errorf("解析卸载响应失败: %w", err)
	}
	if wantRemoveFolder && (!res.FolderRemoved || strings.TrimSpace(res.FolderRemoveError) != "") {
		dir := strings.TrimSpace(res.Status.ExtensionDir)
		if dir == "" {
			dir = browser.DefaultDir()
		}
		reason := strings.TrimSpace(res.FolderRemoveError)
		if reason != "" {
			return fmt.Errorf("已关闭 %d 个托管标签页并从各 Agent 撤回 clowder-browser，但本地扩展目录（%s）未能删除：%s，请手动清理", res.ClosedTabs, dir, reason)
		}
		return fmt.Errorf("已关闭 %d 个托管标签页并从各 Agent 撤回 clowder-browser，但本地扩展目录（%s）未能删除，请手动清理", res.ClosedTabs, dir)
	}
	suffix := "，已保留本地扩展目录"
	if res.FolderRemoved {
		suffix = "，并删除了扩展目录"
	}
	fmt.Fprintf(out, "已完成卸载：关闭 %d 个托管标签页，已从各 Agent 撤回 clowder-browser%s。\n", res.ClosedTabs, suffix)
	return nil
}

func runBrowserStatusCLI(rest []string, defaultDB string, out io.Writer) error {
	fs := flag.NewFlagSet("browser status", flag.ContinueOnError)
	asJSON := fs.Bool("json", false, "Print raw JSON")
	apiURL := fs.String("api", "", "Clowder server base URL")
	dataPath := fs.String("data", defaultDB, "SQLite database path")
	if err := fs.Parse(rest); err != nil {
		return err
	}
	base := resolveBrowserAPIURL(*apiURL, *dataPath)
	resp, err := (&http.Client{Timeout: 5 * time.Second}).Get(base + "/api/v1/browser/status")
	if err != nil {
		return fmt.Errorf("无法连接本机猫咖服务 (%s): %w", base, err)
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(resp.Body)
	if *asJSON {
		fmt.Fprintf(out, "%s\n", strings.TrimSpace(string(raw)))
		return nil
	}
	var st browser.StatusSnapshot
	if err := json.Unmarshal(raw, &st); err != nil {
		return err
	}
	if st.Connected {
		fmt.Fprintf(out, "状态：已连接（%d 个浏览器，当前托管 %d 个 Agent 标签页）\n", len(st.Browsers), st.ManagedCount)
		for _, b := range st.Browsers {
			fmt.Fprintf(out, "  • %s %s v%s（%d 个标签页）\n", b.ID, b.Browser, b.Version, b.ManagedCount)
		}
	} else {
		fmt.Fprintf(out, "状态：未连接 Chrome 扩展\n")
	}
	fmt.Fprintf(out, "自动回收：空闲 %d 秒自动关闭 / 单会话上限 %d 个标签页\n", st.Config.IdleTimeoutSec, st.Config.MaxTabsPerSession)
	fmt.Fprintf(out, "扩展目录：%s（已释放：%v）\n", st.ExtensionDir, st.ExtensionWritten)
	return nil
}

func runBrowserCleanCLI(rest []string, defaultDB string, out io.Writer) error {
	fs := flag.NewFlagSet("browser clean", flag.ContinueOnError)
	apiURL := fs.String("api", "", "Clowder server base URL")
	dataPath := fs.String("data", defaultDB, "SQLite database path")
	if err := fs.Parse(rest); err != nil {
		return err
	}
	base := resolveBrowserAPIURL(*apiURL, *dataPath)
	resp, err := (&http.Client{Timeout: 8 * time.Second}).Post(base+"/api/v1/browser/clean", "application/json", nil)
	if err != nil {
		return fmt.Errorf("无法连接本机猫咖服务 (%s): %w", base, err)
	}
	defer resp.Body.Close()
	var res struct {
		Closed int `json:"closed"`
	}
	_ = json.NewDecoder(resp.Body).Decode(&res)
	fmt.Fprintf(out, "已关闭 %d 个 Agent 托管标签页。\n", res.Closed)
	return nil
}
