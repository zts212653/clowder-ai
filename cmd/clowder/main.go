package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"log"
	"net/http"
	"net/url"
	"os"
	"os/signal"
	"path/filepath"
	"strings"
	"syscall"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/applog"
	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/handoff"
	"github.com/meow-club/clowder-ai-air/internal/localserver"
	"github.com/meow-club/clowder-ai-air/internal/netproxy"
	"github.com/meow-club/clowder-ai-air/internal/procutil"
	"github.com/meow-club/clowder-ai-air/internal/server"
	"github.com/meow-club/clowder-ai-air/internal/storage"
	"github.com/meow-club/clowder-ai-air/internal/updater"
)

// resolveDefaultCLIDBPath prefers CLOWDER_DATA_PATH injected by a running
// Clowder host (essential when an agent runs under an account-isolated HOME)
// before falling back to ~/.clowder-l/clowder.db.
func resolveDefaultCLIDBPath() string {
	if v := strings.TrimSpace(os.Getenv("CLOWDER_DATA_PATH")); v != "" {
		return v
	}
	return localserver.DefaultDBPath()
}

func inManagedAgentTurn(data string) bool {
	if os.Getenv("CLOWDER_AGENT_ID") == "" && os.Getenv("CLOWDER_TOPIC_ID") == "" {
		return false
	}
	// server.json is shared by database paths in the same directory.
	host := strings.TrimSpace(os.Getenv("CLOWDER_DATA_PATH"))
	return host == "" || sameCleanPath(host, data) || sameCleanPath(serverStatePath(host), serverStatePath(data))
}

func guardAgentForce(action, data string, force bool) error {
	if force && inManagedAgentTurn(data) {
		return fmt.Errorf("Agent 回合内禁止 %s --force，会中断当前回合。请用 clowder update 挂载空闲重启（defer-restart），或等空闲后在外部终端操作", action)
	}
	return nil
}

func forceOfflineRestart(force bool, err error) bool {
	var transport *url.Error
	return force && errors.As(err, &transport)
}

// Only the host's direct helper can outlive cancellation of the requesting agent.
func delegateBusyRestart(st *serverState, addr, backup, desktop string, force bool, out io.Writer) (bool, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	snap, err := handoff.QueryRuntime(ctx, st.Addr)
	if errors.Is(err, handoff.ErrHandoverNotSupported) {
		snap.PID = st.PID
		snap.WorkingTopics, err = updater.QueryWorkingTopics(st.Addr)
	}
	if forceOfflineRestart(force && os.Getppid() != st.PID, err) {
		return false, nil
	}
	if err != nil {
		return false, fmt.Errorf("无法确认活跃回合，已取消冷重启: %w", err)
	}
	if snap.PID != st.PID {
		return false, errors.New("服务进程已变化，请重新确认后重试")
	}
	if len(snap.WorkingTopics) == 0 {
		return false, nil
	}
	if !force {
		return false, fmt.Errorf("仍有 %d 个话题正在干活，请等空闲后重启", len(snap.WorkingTopics))
	}
	if os.Getppid() == st.PID {
		// Give the host time to flush the acceptance response before shutdown.
		time.Sleep(150 * time.Millisecond)
		return false, nil
	}
	exe, err := resolveExecutablePath()
	if err != nil {
		return false, err
	}
	res, err := localserver.RequestDeferRestart(ctx, st.Addr, server.DeferRestartRequest{
		Immediate: true, Addr: strings.TrimSpace(addr), Reason: "clowder restart",
		CLIBinPath: exe, BackupBinPath: backup,
		DesktopPath: desktop, RestartDesktop: desktop != "",
	})
	if err != nil {
		return false, fmt.Errorf("宿主接管重启失败: %w", err)
	}
	if !res.Armed {
		return false, errors.New("宿主未接管重启，请等空闲后重试")
	}
	if res.Mode == "immediate" {
		fmt.Fprintln(out, "宿主已接管冷重启，正在后台执行。")
	} else {
		fmt.Fprintln(out, "旧版宿主已挂载空闲重启。")
	}
	return true, nil
}

func main() {
	if maybeRunElevatedHelper(os.Args, os.Stderr) {
		return
	}
	if maybeRunBrowserInterceptShim(os.Args, os.Stderr) {
		return
	}
	netproxy.InstallDefaultTransport()
	defaultDB := resolveDefaultCLIDBPath()
	sub := ""
	if len(os.Args) >= 2 {
		sub = os.Args[1]
	}
	if err := dispatchMainCommand(sub, os.Args, defaultDB); err != nil && err != flag.ErrHelp {
		var ec cliExitCodeError
		if errors.As(err, &ec) {
			os.Exit(ec.code)
		}
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}

func dispatchMainCommand(sub string, argv []string, defaultDB string) error {
	args := []string{}
	if len(argv) >= 2 {
		args = argv[2:]
	}
	if err, handled := dispatchHostCommand(sub, args, defaultDB); handled {
		return err
	}
	if err, handled := dispatchCollabCommand(sub, args, defaultDB); handled {
		return err
	}
	if sub != "" && !strings.HasPrefix(sub, "-") {
		return fmt.Errorf("unknown command %q (run `clowder help` for usage)", sub)
	}
	return runServer(argv[1:], defaultDB)
}

func dispatchHostCommand(sub string, args []string, defaultDB string) (error, bool) {
	switch sub {
	case "serve":
		return runServer(args, defaultDB), true
	case "relay":
		return runRelayCLI(args, os.Stdout), true
	case "start":
		return runStartCLI(args, defaultDB, os.Stdout), true
	case "stop":
		return runStopCLI(args, defaultDB, os.Stdout), true
	case "restart":
		return runRestartCLI(args, defaultDB, os.Stdout), true
	case "reload":
		return runReloadCLI(args, defaultDB, os.Stdout), true
	case "status":
		return runStatusCLI(args, defaultDB, os.Stdout), true
	case "logs":
		return runLogsCLI(args, defaultDB, os.Stdout), true
	case "service":
		return runServiceCLI(args, defaultDB, os.Stdout), true
	case "update":
		return runUpdateCLI(args, defaultDB, os.Stdout), true
	case "docs", "doc":
		return runDocsCLI(args, os.Stdout), true
	case "version", "-v", "--version":
		return runVersionCLI(os.Stdout), true
	case "help", "-h", "--help":
		printMainHelp(os.Stdout)
		return nil, true
	case "library", "lib":
		return runLibraryCLI(args, defaultDB, os.Stdin, os.Stdout), true
	case "accounts", "account":
		return runAccountsCLI(args, defaultDB, os.Stdout), true
	case "cli":
		return runCLIToolsCommandWithDB(args, defaultDB, os.Stdout), true
	case "plugin", "plugins":
		return runPluginCLI(args, defaultDB, os.Stdout), true
	case "mcp":
		return runMCPCLI(args, defaultDB, os.Stdin, os.Stdout), true
	case "browser":
		return runBrowserCLI(args, defaultDB, os.Stdout), true
	case "search":
		return runSearchCLI(args, defaultDB, os.Stdout), true
	case "migrate":
		return runMigrateCLI(args, defaultDB, os.Stdout), true
	default:
		return nil, false
	}
}

func dispatchCollabCommand(sub string, args []string, defaultDB string) (error, bool) {
	switch sub {
	case "db":
		return runDBCLI(args, defaultDB, os.Stdin, os.Stdout), true
	case "session":
		return runSessionCLI(args, defaultDB, os.Stdout), true
	case "peer":
		return runPeerCLI(args, defaultDB, os.Stdin, os.Stdout), true
	case "friend", "friends":
		return runFriendCLI(args, defaultDB, os.Stdin, os.Stdout), true
	case "device", "devices":
		return runDeviceCLI(args, defaultDB, os.Stdin, os.Stdout), true
	case "social", "plaza":
		return runSocialCLI(args, defaultDB, os.Stdout), true
	case "group", "groups":
		return runGroupCLI(args, defaultDB, os.Stdout), true
	case "topic":
		return runTopicCLI(args, defaultDB, os.Stdin, os.Stdout), true
	case "project", "projects":
		return runProjectCLI(args, defaultDB, os.Stdout), true
	case "handoff":
		return runHandoffCLI(args, defaultDB, os.Stdin, os.Stdout), true
	case "work":
		return runWorkCLI(args, defaultDB, os.Stdout), true
	case "theme", "themes":
		return runThemeCLI(args, defaultDB, os.Stdout), true
	case "memory":
		return runMemoryCLI(args, defaultDB, os.Stdout), true
	case "emit":
		return runEmitCLI(args, defaultDB, os.Stdin, os.Stdout), true
	case "ingress", "webhook":
		return runIngressCLI(args, defaultDB, os.Stdout), true
	case "ask":
		return runAskCLI(args, defaultDB, os.Stdout), true
	case "storage":
		return runStorageCLI(args, defaultDB, os.Stdout), true
	case "approve", "approval", "approvals":
		return runApproveCLI(args, defaultDB, os.Stdout), true
	case "elevate":
		return runElevateCLI(args, defaultDB, os.Stdout, os.Stderr), true
	case "schedule", "schedules":
		return runScheduleCLI(args, defaultDB, os.Stdout), true
	case "companion":
		return runCompanionCLI(args, defaultDB, os.Stdout), true
	case "agent", "agents":
		return runAgentCLI(args, defaultDB, os.Stdin, os.Stdout), true
	case "usage":
		return runUsageCLI(args, defaultDB, os.Stdout), true
	case "quota", "quotas":
		return runUsageQuotasCLI(args, defaultDB, os.Stdout), true
	case "ping":
		return runPingCLI(args), true
	default:
		return nil, false
	}
}

// maybeRunBrowserInterceptShim handles multi-call invocation when clowder.exe
// is hardlinked/copied as clowder-browser-shim(.exe) and pointed to by BROWSER
// during in-app OAuth login flows. Running as a native .exe avoids Windows
// cmd.exe splitting unquoted OAuth URLs on '&' and '='.
func maybeRunBrowserInterceptShim(args []string, stderr io.Writer) bool {
	if len(args) == 0 {
		return false
	}
	base := strings.TrimSuffix(strings.ToLower(filepath.Base(args[0])), ".exe")
	if base != "clowder-browser-shim" {
		return false
	}
	for _, raw := range args[1:] {
		trimmed := strings.TrimSpace(raw)
		lower := strings.ToLower(trimmed)
		if strings.HasPrefix(lower, "http://") || strings.HasPrefix(lower, "https://") {
			if exe, err := os.Executable(); err == nil && exe != "" {
				if f, err := os.OpenFile(filepath.Join(filepath.Dir(exe), "captured-auth-url.txt"), os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o600); err == nil {
					_, _ = fmt.Fprintln(f, trimmed)
					_ = f.Close()
				}
			}
			_, _ = fmt.Fprintf(stderr, "\n[clowder-auth-url] %s\n", trimmed)
			return true
		}
	}
	return true
}

func isHelpFlag(arg string) bool {
	return arg == "-h" || arg == "--help" || arg == "-help"
}

func hasHelpFlag(args []string) bool {
	for _, a := range args {
		if a == "--" {
			return false
		}
		if isHelpFlag(a) {
			return true
		}
	}
	return false
}

func printMainHelp(out io.Writer) {
	fmt.Fprintf(out, cliT(`%s

用法:
  clowder [serve] [--addr 127.0.0.1:3030] [--data ~/.clowder-l/clowder.db]
  clowder relay   [--addr 127.0.0.1:8787] [--token ...]     启动无状态 E2EE 中继与手机 PWA 静态服务
  clowder start   [--addr ...] [--data ...] [--autostart]   后台启动服务
  clowder stop    [--data ...] [--force]                    停止后台服务
  clowder restart [--addr ...] [--data ...] [--force] [--cold] 重启后台服务（默认无中断热交接）
  clowder reload  [--data ...] [--build] [--source-dir ...]    热重启猫咖（不断开当前会话，适合自改源码）
  clowder status  [--data ...]                              查看运行状态与版本
  clowder logs    [--data ...] [-n 80] [-f] [--level warn|err] [--grep 词] 查看后台日志
  clowder service <install|uninstall|status>                管理开机自启（launchd / systemd）
  clowder update  [--check] [--version vX.Y.Z] [--from-source] [--force] [--no-restart]
  clowder docs    [--list] [--lang zh|en] [主题]            查看面向用户的产品能力与新手上手指南
  clowder version                                           查看当前版本

内部/协作子命令:
  clowder library / accounts / usage / cli / plugin / theme / browser / search / memory / mcp / db / session / peer / project / topic / handoff / work / ask / approve / elevate / schedule / ingress / companion / agent / emit / ping
`, `%s

Usage:
  clowder [serve] [--addr 127.0.0.1:3030] [--data ~/.clowder-l/clowder.db]
  clowder relay   [--addr 127.0.0.1:8787] [--token ...]     Start stateless E2EE relay & mobile PWA server
  clowder start   [--addr ...] [--data ...] [--autostart]   Start server in background
  clowder stop    [--data ...] [--force]                    Stop background server
  clowder restart [--addr ...] [--data ...] [--force] [--cold] Restart server (zero-downtime handover by default)
  clowder reload  [--data ...] [--build] [--source-dir ...]    Hot-reload Clowder without interrupting active sessions
  clowder status  [--data ...]                              Show running status and version
  clowder logs    [--data ...] [-n 80] [-f] [--level warn|err] [--grep term] View server logs
  clowder service <install|uninstall|status>                Manage launch-at-login service (launchd / systemd)
  clowder update  [--check] [--version vX.Y.Z] [--from-source] [--force] [--no-restart]
  clowder docs    [--list] [--lang zh|en] [topic]           Show product capabilities & onboarding guide
  clowder version                                           Show current version

Collaboration & Tooling Subcommands:
  clowder library / accounts / usage / cli / plugin / theme / browser / search / memory / mcp / db / session / peer / project / topic / handoff / work / ask / approve / elevate / schedule / ingress / companion / agent / emit / ping
`), formatVersionString())
}

func buildServeOptions(addr, dataPath, startExe string, managedByDesktop bool) localserver.Options {
	return localserver.Options{
		Addr:             addr,
		DataPath:         dataPath,
		Version:          currentVersion(),
		BuildDate:        buildDate,
		SeedCwdProject:   false,
		ManagedByDesktop: managedByDesktop,
		Handover: &localserver.HandoverHooks{
			LaunchSuccessor: func(exeOverride, listenAddr, dbPath string) error {
				return spawnSuccessorServer(startExe, exeOverride, listenAddr, dbPath, managedByDesktop)
			},
		},
	}
}

func runServer(args []string, defaultDB string) error {
	fs := flag.NewFlagSet("serve", flag.ContinueOnError)
	addr := fs.String("addr", defaultListenAddr, "HTTP listen address")
	dataPath := fs.String("data", defaultDB, "SQLite database path")
	managedByDesktop := fs.Bool("managed-by-desktop", false, "Mark server as launched and managed by clowder-desktop")
	if err := fs.Parse(args); err != nil {
		return err
	}
	procutil.SanitizeProcessEnvForDaemon()
	if storage.FactoryResetPending(*dataPath) {
		return fmt.Errorf("factory reset in progress")
	}
	if closeLog, logErr := applog.InitFile(localserver.LogPath(*dataPath)); logErr == nil {
		defer closeLog()
	}

	startExe, _ := resolveExecutablePath()
	startExe = strings.TrimSuffix(startExe, " (deleted)")

	inst, err := localserver.Start(context.Background(), buildServeOptions(*addr, *dataPath, startExe, *managedByDesktop))
	if err != nil {
		return err
	}

	stop := make(chan os.Signal, 1)
	signal.Notify(stop, syscall.SIGINT, syscall.SIGTERM)
	defer signal.Stop(stop)

	return awaitServerInstance(inst, stop)
}

func awaitServerInstance(inst *localserver.Instance, stop <-chan os.Signal) error {
	errCh := inst.Err()
	for {
		select {
		case err, ok := <-errCh:
			if !ok {
				// Handover closes the HTTP listener (and thus serveCh) as soon as the
				// successor takes over; keep waiting on Drained() so finishHandoverDrain
				// can flush bridge events and clean up before the process exits.
				if inst.HandedOff() {
					errCh = nil
					continue
				}
				_ = inst.Close(context.Background())
				return nil
			}
			_ = inst.Close(context.Background())
			return err
		case <-inst.Drained():
			log.Println("hot handover drain finished; exiting cleanly")
			return nil
		case <-inst.ShutdownRequested():
			log.Println("graceful local shutdown requested; closing...")
			shutdownCtx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
			defer cancel()
			_ = inst.Close(shutdownCtx)
			return nil
		case <-stop:
			log.Println("shutting down...")
			shutdownCtx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
			defer cancel()
			_ = inst.Close(shutdownCtx)
			return nil
		}
	}
}

func normalizeLoopbackURL(addr string) string {
	return localserver.NormalizeLoopbackURL(addr)
}

func runPingCLI(args []string) error {
	fs := flag.NewFlagSet("ping", flag.ContinueOnError)
	apiURL := fs.String("api", os.Getenv("CLOWDER_API_URL"), "Clowder API base URL")
	topicID := fs.String("topic", os.Getenv("CLOWDER_TOPIC_ID"), "Topic ID")
	fromAgent := fs.String("from", os.Getenv("CLOWDER_AGENT_ID"), "Sender agent ID")
	if err := parseFlags(fs, args); err != nil {
		return err
	}

	rest := fs.Args()
	var reason string
	if len(rest) >= 1 && rest[0] != "-" {
		reason = strings.Join(rest, " ")
	} else if len(rest) == 1 && rest[0] == "-" {
		b, err := io.ReadAll(io.LimitReader(os.Stdin, 64*1024))
		if err != nil {
			return fmt.Errorf("read reason from stdin: %w", err)
		}
		reason = string(b)
	}
	reason = strings.TrimSpace(reason)
	if strings.TrimSpace(*apiURL) == "" || strings.TrimSpace(*topicID) == "" {
		return fmt.Errorf("missing CLOWDER_API_URL or CLOWDER_TOPIC_ID environment variables")
	}

	payload, err := json.Marshal(map[string]string{
		"fromAgentId": strings.TrimSpace(*fromAgent),
		"reason":      reason,
	})
	if err != nil {
		return err
	}

	endpoint := strings.TrimRight(strings.TrimSpace(*apiURL), "/") + "/api/v1/topics/" + url.PathEscape(strings.TrimSpace(*topicID)) + "/ping"
	client := &http.Client{Timeout: 10 * time.Second}
	resp, err := client.Post(endpoint, "application/json", bytes.NewReader(payload))
	if err != nil {
		return fmt.Errorf("ping human: %w", err)
	}
	defer resp.Body.Close()

	body, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		var errResp struct {
			Error string `json:"error"`
		}
		if json.Unmarshal(body, &errResp) == nil && errResp.Error != "" {
			return fmt.Errorf("ping human rejected: %s", errResp.Error)
		}
		return fmt.Errorf("ping human HTTP %d: %s", resp.StatusCode, strings.TrimSpace(string(body)))
	}

	var res engine.PingHumanResult
	_ = json.Unmarshal(body, &res)
	if res.Topic.IsSubtopic && !res.Topic.Pinned {
		fmt.Println(res.Reason)
	} else if res.Reason != "" {
		fmt.Printf(cliT("已 @ 人类并将本话题标为「等你回复」：%s\n", "Pinged human and marked topic as waiting for reply: %s\n"), res.Reason)
	} else {
		fmt.Println(cliT("已 @ 人类并将本话题标为「等你回复」", "Pinged human and marked topic as waiting for reply"))
	}
	return nil
}
