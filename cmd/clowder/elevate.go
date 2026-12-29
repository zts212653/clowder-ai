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
	"net/url"
	"os"
	"strings"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/elevate"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

type cliExitCodeError struct {
	code int
}

func (e cliExitCodeError) Error() string { return "" }

func maybeRunElevatedHelper(args []string, stderr io.Writer) bool {
	if len(args) < 2 || args[1] != "__elevated-helper" {
		return false
	}
	fs := flag.NewFlagSet("__elevated-helper", flag.ContinueOnError)
	fs.SetOutput(stderr)
	bootstrap := fs.String("bootstrap", "", "Path to elevation bootstrap file")
	if err := fs.Parse(args[2:]); err != nil {
		os.Exit(2)
	}
	if err := elevate.RunHelper(context.Background(), *bootstrap); err != nil {
		fmt.Fprintln(stderr, err)
		os.Exit(1)
	}
	return true
}

func runElevateCLI(args []string, defaultDB string, out, errOut io.Writer) error {
	if len(args) == 0 || args[0] == "-h" || args[0] == "--help" || args[0] == "help" {
		printElevateUsage(out)
		return nil
	}
	switch args[0] {
	case "status":
		return runElevateStatusCLI(args[1:], defaultDB, out)
	case "revoke":
		return runElevateRevokeCLI(args[1:], defaultDB, out)
	default:
		return runElevateExecCLI(args, defaultDB, out, errOut)
	}
}

func printElevateUsage(w io.Writer) {
	fmt.Fprint(w, cliT(`用法:
  clowder elevate [--title "原因"] [--cwd <目录>] [--timeout 120] -- <可执行文件> [参数...]
  clowder elevate [--title "原因"] [--cwd <目录>] [--timeout 120] --powershell "<脚本>"
  clowder elevate [--title "原因"] [--cwd <目录>] [--timeout 120] --cmd "<命令行>"
  clowder elevate status [--topic <话题ID>] [--json]
  clowder elevate revoke [--topic <话题ID> | --all] [--json]

说明:
  仅支持 Windows。若当前话题无活跃的 5 分钟管理员会话，将在桌面端弹出审批卡，
  用户确认并点 UAC 后由服务端执行并回传结果；若会话有效，将直接执行并返回真实输出与退出码。
`, `Usage:
  clowder elevate [--title "reason"] [--cwd <dir>] [--timeout 120] -- <executable> [args...]
  clowder elevate [--title "reason"] [--cwd <dir>] [--timeout 120] --powershell "<script>"
  clowder elevate [--title "reason"] [--cwd <dir>] [--timeout 120] --cmd "<command line>"
  clowder elevate status [--topic <topicId>] [--json]
  clowder elevate revoke [--topic <topicId> | --all] [--json]

Notes:
  Windows only. Without an active 5-minute elevated session for this topic, creates a desktop
  approval card (requiring human confirmation + OS UAC). With an active session, executes
  immediately and returns real stdout/stderr and exit code.
`))
}

func runElevateExecCLI(args []string, defaultDB string, out, errOut io.Writer) error {
	// Split at "--" so flags meant for the target command are never parsed by flag.FlagSet.
	var flagArgs, cmdArgs []string
	if sep := indexOfArg(args, "--"); sep >= 0 {
		flagArgs = args[:sep]
		cmdArgs = args[sep+1:]
	} else {
		flagArgs = args
	}

	fs := flag.NewFlagSet("elevate", flag.ContinueOnError)
	fs.SetOutput(out)
	apiFlag := fs.String("api", "", "Clowder API base URL")
	topicID := fs.String("topic", os.Getenv("CLOWDER_TOPIC_ID"), "Topic ID")
	fromAgent := fs.String("from", os.Getenv("CLOWDER_AGENT_ID"), "Proposing agent ID")
	title := fs.String("title", "", "Short human-readable reason for elevation")
	summary := fs.String("summary", "", "Optional context summary")
	cwd := fs.String("cwd", "", "Working directory (defaults to topic primary project)")
	timeoutSec := fs.Int("timeout", int(elevate.DefaultCommandTimeout.Seconds()), "Command timeout in seconds (5-600)")
	psScript := fs.String("powershell", "", "Run a PowerShell command string with -NoProfile -NonInteractive")
	cmdLine := fs.String("cmd", "", "Run a cmd.exe /d /c command line")
	asJSON := fs.Bool("json", false, "Output JSON")

	if err := fs.Parse(flagArgs); err != nil {
		return err
	}
	if len(cmdArgs) == 0 && fs.NArg() > 0 {
		cmdArgs = fs.Args()
	}

	var command string
	var execArgs []string
	modeCount := 0
	if strings.TrimSpace(*psScript) != "" {
		modeCount++
		command = "powershell.exe"
		execArgs = []string{"-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", *psScript}
	}
	if strings.TrimSpace(*cmdLine) != "" {
		modeCount++
		command = "cmd.exe"
		execArgs = []string{"/d", "/c", *cmdLine}
	}
	if len(cmdArgs) > 0 {
		modeCount++
		command = cmdArgs[0]
		execArgs = cmdArgs[1:]
	}
	if modeCount == 0 {
		printElevateUsage(out)
		return errors.New("missing command to elevate (use -- <exe> [args...], --powershell, or --cmd)")
	}
	if modeCount > 1 {
		return errors.New("specify only one of -- <exe>, --powershell, or --cmd")
	}

	apiBase := resolvePeerAPIURL(*apiFlag, defaultDB)
	if apiBase == "" || strings.TrimSpace(*topicID) == "" {
		return errors.New("missing CLOWDER_API_URL or CLOWDER_TOPIC_ID environment variables")
	}

	payload := map[string]any{
		"topicId":     strings.TrimSpace(*topicID),
		"fromAgentId": strings.TrimSpace(*fromAgent),
		"title":       strings.TrimSpace(*title),
		"summary":     strings.TrimSpace(*summary),
		"command":     command,
		"args":        execArgs,
		"cwd":         strings.TrimSpace(*cwd),
		"timeoutSec":  *timeoutSec,
	}
	raw, err := json.Marshal(payload)
	if err != nil {
		return err
	}

	httpTimeout := time.Duration(*timeoutSec)*time.Second + 30*time.Second
	if httpTimeout < 45*time.Second {
		httpTimeout = 45 * time.Second
	}
	endpoint := strings.TrimRight(apiBase, "/") + "/api/v1/elevate/run"
	req, err := http.NewRequest(http.MethodPost, endpoint, bytes.NewReader(raw))
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("X-Clowder-CLI", "1")
	if aid := strings.TrimSpace(*fromAgent); aid != "" {
		req.Header.Set("X-Clowder-Actor", "agent")
		req.Header.Set("X-Clowder-Agent-Id", aid)
	}
	resp, err := (&http.Client{Timeout: httpTimeout}).Do(req)
	body, err := readApprovalResponse(resp, err, 2<<20)
	if err != nil {
		return err
	}

	var res struct {
		Status   string               `json:"status"`
		Approval *store.Approval      `json:"approval,omitempty"`
		Result   *elevate.ExecResult  `json:"result,omitempty"`
		Session  *elevate.SessionInfo `json:"session,omitempty"`
		Error    string               `json:"error,omitempty"`
	}
	if err := json.Unmarshal(body, &res); err != nil {
		return err
	}
	if *asJSON {
		if err := writeJSONOut(out, res); err != nil {
			return err
		}
		if res.Status == "executed" && res.Result != nil && res.Result.ExitCode != 0 {
			return cliExitCodeError{code: res.Result.ExitCode}
		}
		return nil
	}

	if res.Status == "approval_pending" && res.Approval != nil {
		fmt.Fprintf(out, cliT(
			"已发起 Windows 管理员提权审批卡（id=%s）：%s\n命令尚未执行，请结束本轮等待用户在桌面端确认并点 UAC；批准后系统将自动执行并把完整输出与退出码回传唤醒你。\n",
			"Submitted Windows elevation approval card (id=%s): %s\nCommand has NOT executed yet—end this turn and wait for the user to approve and confirm OS UAC on desktop; once approved, output and exit code will be delivered back to you automatically.\n",
		), res.Approval.ID, res.Approval.Title)
		return nil
	}

	if res.Result != nil {
		if res.Result.Stdout != "" {
			_, _ = io.WriteString(out, res.Result.Stdout)
			if !strings.HasSuffix(res.Result.Stdout, "\n") {
				_, _ = io.WriteString(out, "\n")
			}
		}
		if res.Result.Stderr != "" {
			_, _ = io.WriteString(errOut, res.Result.Stderr)
			if !strings.HasSuffix(res.Result.Stderr, "\n") {
				_, _ = io.WriteString(errOut, "\n")
			}
		}
	}
	if res.Error != "" {
		return errors.New(res.Error)
	}
	if res.Result != nil && res.Result.ExitCode != 0 {
		return cliExitCodeError{code: res.Result.ExitCode}
	}
	return nil
}

func runElevateStatusCLI(args []string, defaultDB string, out io.Writer) error {
	fs := flag.NewFlagSet("elevate status", flag.ContinueOnError)
	fs.SetOutput(out)
	apiFlag := fs.String("api", "", "Clowder API base URL")
	topicID := fs.String("topic", os.Getenv("CLOWDER_TOPIC_ID"), "Topic ID (empty for all)")
	asJSON := fs.Bool("json", false, "Output JSON")
	if err := fs.Parse(args); err != nil {
		return err
	}
	apiBase := resolvePeerAPIURL(*apiFlag, defaultDB)
	if apiBase == "" {
		return errors.New("cannot locate running Clowder server")
	}
	endpoint := strings.TrimRight(apiBase, "/") + "/api/v1/elevate/session"
	if tid := strings.TrimSpace(*topicID); tid != "" {
		endpoint += "?topicId=" + url.QueryEscape(tid)
	}
	resp, err := (&http.Client{Timeout: 10 * time.Second}).Get(endpoint)
	body, err := readApprovalResponse(resp, err, 1<<20)
	if err != nil {
		return err
	}
	var payload struct {
		Supported bool                  `json:"supported"`
		Active    bool                  `json:"active"`
		Session   *elevate.SessionInfo  `json:"session,omitempty"`
		Sessions  []elevate.SessionInfo `json:"sessions,omitempty"`
	}
	if err := json.Unmarshal(body, &payload); err != nil {
		return err
	}
	if *asJSON {
		return writeJSONOut(out, payload)
	}
	if !payload.Supported {
		fmt.Fprintln(out, cliT("当前系统不是 Windows，管理员提权不可用", "Windows elevation is not supported on this platform"))
		return nil
	}
	if !payload.Active {
		fmt.Fprintln(out, cliT("当前无活跃的 Windows 管理员提权会话", "No active Windows elevated session"))
		return nil
	}
	if payload.Session != nil {
		fmt.Fprintf(out, cliT("本话题管理员会话有效 · 剩余 %d 秒 · 已执行 %d 条命令\n", "Elevated session active · %ds remaining · %d commands run\n"), payload.Session.RemainingSec, payload.Session.CommandCount)
		return nil
	}
	for _, s := range payload.Sessions {
		fmt.Fprintf(out, "%s  剩余 %ds  已执行 %d 条\n", s.TopicID, s.RemainingSec, s.CommandCount)
	}
	return nil
}

func runElevateRevokeCLI(args []string, defaultDB string, out io.Writer) error {
	fs := flag.NewFlagSet("elevate revoke", flag.ContinueOnError)
	fs.SetOutput(out)
	apiFlag := fs.String("api", "", "Clowder API base URL")
	topicID := fs.String("topic", os.Getenv("CLOWDER_TOPIC_ID"), "Topic ID")
	all := fs.Bool("all", false, "Revoke all elevated sessions across topics")
	asJSON := fs.Bool("json", false, "Output JSON")
	if err := fs.Parse(args); err != nil {
		return err
	}
	apiBase := resolvePeerAPIURL(*apiFlag, defaultDB)
	if apiBase == "" {
		return errors.New("cannot locate running Clowder server")
	}
	endpoint := strings.TrimRight(apiBase, "/") + "/api/v1/elevate/session"
	if !*all {
		if tid := strings.TrimSpace(*topicID); tid != "" {
			endpoint += "?topicId=" + url.QueryEscape(tid)
		}
	}
	req, err := http.NewRequest(http.MethodDelete, endpoint, nil)
	if err != nil {
		return err
	}
	resp, err := (&http.Client{Timeout: 10 * time.Second}).Do(req)
	body, err := readApprovalResponse(resp, err, 1<<20)
	if err != nil {
		return err
	}
	var payload struct {
		Revoked bool `json:"revoked"`
		Count   int  `json:"count"`
	}
	if err := json.Unmarshal(body, &payload); err != nil {
		return err
	}
	if *asJSON {
		return writeJSONOut(out, payload)
	}
	if payload.Revoked {
		fmt.Fprintf(out, cliT("已收回 %d 个 Windows 管理员提权会话\n", "Revoked %d Windows elevated session(s)\n"), payload.Count)
	} else {
		fmt.Fprintln(out, cliT("当前无活跃的 Windows 管理员提权会话", "No active Windows elevated session to revoke"))
	}
	return nil
}

func indexOfArg(args []string, target string) int {
	for i, a := range args {
		if a == target {
			return i
		}
	}
	return -1
}
