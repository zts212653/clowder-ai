package main

import (
	"bytes"
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"strings"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/store"
)

// runScheduleCLI provides agent-safe gated schedule proposals and diagnostics (`clowder schedule propose|list|test|run`).
func runScheduleCLI(args []string, defaultDB string, out io.Writer) error {
	if len(args) == 0 || args[0] == "-h" || args[0] == "--help" || args[0] == "help" {
		printScheduleCLIUsage(out)
		return nil
	}
	sub := args[0]
	rest := args[1:]
	switch sub {
	case "propose":
		return runScheduleProposeCLI(rest, defaultDB, out)
	case "list", "ls":
		return runScheduleListCLI(rest, defaultDB, out)
	case "test", "run":
		return runScheduleCheckCLI(sub, rest, defaultDB, out)
	default:
		printScheduleCLIUsage(out)
		return fmt.Errorf("unknown schedule subcommand %q (expected: propose | list | test | run)", sub)
	}
}

func printScheduleCLIUsage(w io.Writer) {
	fmt.Fprint(w, cliT(`用法:
  clowder schedule list [--json]
  clowder schedule propose --name "<名称>" --cron "30 8 * * 1-5" --prompt "<指令>" [--check "<前置条件脚本>"] [--check-timeout 30] [--timezone "Asia/Shanghai"] [--mode reuse|new] [--silent] [--disabled] [--json]
  clowder schedule propose --update <scheduleId> [--name "..."] [--cron "..."] [--prompt "..."] [--check "..."|--clear-check] [--check-timeout 30] [--silent|--notify] [--enabled|--disabled] [--json]
  clowder schedule propose --delete <scheduleId> [--json]
  clowder schedule test <scheduleId> [--json]
  clowder schedule run <scheduleId> [--force] [--json]
`, `Usage:
  clowder schedule list [--json]
  clowder schedule propose --name "<name>" --cron "30 8 * * 1-5" --prompt "<prompt>" [--check "<precheck script>"] [--check-timeout 30] [--timezone "Asia/Shanghai"] [--mode reuse|new] [--silent] [--disabled] [--json]
  clowder schedule propose --update <scheduleId> [--name "..."] [--cron "..."] [--prompt "..."] [--check "..."|--clear-check] [--check-timeout 30] [--silent|--notify] [--enabled|--disabled] [--json]
  clowder schedule propose --delete <scheduleId> [--json]
  clowder schedule test <scheduleId> [--json]
  clowder schedule run <scheduleId> [--force] [--json]
`))
}

func runScheduleListCLI(args []string, defaultDB string, out io.Writer) error {
	fs := flag.NewFlagSet("schedule list", flag.ContinueOnError)
	fs.SetOutput(out)
	apiFlag := fs.String("api", "", "Clowder API base URL")
	asJSON := fs.Bool("json", false, "Output JSON")
	if err := fs.Parse(args); err != nil {
		return err
	}
	apiBase := resolvePeerAPIURL(*apiFlag, defaultDB)
	if apiBase == "" {
		return fmt.Errorf("cannot locate running Clowder server")
	}
	resp, err := (&http.Client{Timeout: 10 * time.Second}).Get(strings.TrimRight(apiBase, "/") + "/api/v1/schedules")
	body, err := readApprovalResponse(resp, err, 2<<20)
	if err != nil {
		return err
	}
	var payload struct {
		Schedules []store.Schedule `json:"schedules"`
	}
	if err := json.Unmarshal(body, &payload); err != nil {
		return err
	}
	if *asJSON {
		return writeJSONOut(out, payload.Schedules)
	}
	if len(payload.Schedules) == 0 {
		fmt.Fprintln(out, "当前暂无定时任务")
		return nil
	}
	for _, sc := range payload.Schedules {
		state := "启用"
		if !sc.Enabled {
			state = "暂停"
		}
		extra := ""
		if sc.Silent {
			extra += "  [静默完工]"
		}
		if strings.TrimSpace(sc.CheckCmd) != "" {
			extra += "  [前置脚本]"
			if sc.LastCheckStatus != "" {
				extra += " 上次检查:" + sc.LastCheckStatus
			}
		}
		fmt.Fprintf(out, "%s  [%s]  %s  (%s · %s)%s\n", sc.ID, state, sc.Name, sc.CronExpr, sc.Timezone, extra)
	}
	return nil
}

func runScheduleCheckCLI(sub string, args []string, defaultDB string, out io.Writer) error {
	fs := flag.NewFlagSet("schedule "+sub, flag.ContinueOnError)
	fs.SetOutput(out)
	apiFlag := fs.String("api", "", "Clowder API base URL")
	var force bool
	if sub == "run" {
		fs.BoolVar(&force, "force", false, "Skip pre-flight check script and wake agents directly")
	}
	asJSON := fs.Bool("json", false, "Output JSON")
	reordered := reorderFlagsFirst(args, map[string]bool{
		"-api": true, "--api": true,
	}, map[string]bool{
		"-force": true, "--force": true,
		"-json": true, "--json": true,
	})
	if err := fs.Parse(reordered); err != nil {
		return err
	}
	if fs.NArg() < 1 {
		return fmt.Errorf("missing schedule ID (usage: clowder schedule %s <scheduleId> [--json])", sub)
	}
	id := strings.TrimSpace(fs.Arg(0))
	apiBase := resolvePeerAPIURL(*apiFlag, defaultDB)
	if apiBase == "" {
		return fmt.Errorf("cannot locate running Clowder server")
	}
	raw := []byte("{}")
	if sub == "run" {
		raw, _ = json.Marshal(map[string]bool{"skipCheck": force})
	} else {
		sub = "test-check"
	}
	endpoint := strings.TrimRight(apiBase, "/") + "/api/v1/schedules/" + url.PathEscape(id) + "/" + sub
	resp, err := (&http.Client{Timeout: 5 * time.Minute}).Post(endpoint, "application/json", bytes.NewReader(raw))
	body, err := readApprovalResponse(resp, err, 2<<20)
	if err != nil {
		return err
	}
	if *asJSON {
		var pretty bytes.Buffer
		if json.Indent(&pretty, body, "", "  ") == nil {
			fmt.Fprintln(out, pretty.String())
			return nil
		}
		fmt.Fprintln(out, string(body))
		return nil
	}
	if sub == "test-check" {
		return printScheduleTest(out, body)
	}
	var res struct {
		Triggered   bool   `json:"triggered"`
		TopicID     string `json:"topicId"`
		MessageID   string `json:"messageId"`
		CheckResult *struct {
			Status   string `json:"status"`
			ExitCode int    `json:"exitCode"`
			Summary  string `json:"summary"`
		} `json:"checkResult"`
	}
	if err := json.Unmarshal(body, &res); err != nil {
		return err
	}
	if res.Triggered {
		if res.CheckResult != nil && res.CheckResult.Status == "error" {
			fmt.Fprintf(out, "前置脚本异常，已唤醒成员排查修复（topicId=%s, messageId=%s）\n", res.TopicID, res.MessageID)
			return nil
		}
		fmt.Fprintf(out, "已触发唤醒（topicId=%s, messageId=%s）\n", res.TopicID, res.MessageID)
		return nil
	}
	if res.CheckResult != nil {
		fmt.Fprintf(out, "未唤醒成员（status=%s, exit=%d）：%s（如需跳过条件强制唤醒，请加 --force）\n", res.CheckResult.Status, res.CheckResult.ExitCode, res.CheckResult.Summary)
		return nil
	}
	fmt.Fprintln(out, "未触发唤醒")
	return nil
}

func printScheduleTest(out io.Writer, body []byte) error {
	var res struct {
		Status     string `json:"status"`
		ExitCode   int    `json:"exitCode"`
		Stdout     string `json:"stdout"`
		Stderr     string `json:"stderr"`
		Summary    string `json:"summary"`
		DurationMS int64  `json:"durationMs"`
		WorkingDir string `json:"workingDir"`
	}
	if err := json.Unmarshal(body, &res); err != nil {
		return err
	}
	label := "命中（将唤醒成员）"
	switch res.Status {
	case "skipped":
		label = "未命中（静默跳过）"
	case "error":
		label = "脚本异常（将唤醒成员排查修复）"
	}
	fmt.Fprintf(out, "试跑结果：%s  [exit=%d, %dms]\n", label, res.ExitCode, res.DurationMS)
	if res.WorkingDir != "" {
		fmt.Fprintf(out, "工作目录：%s\n", res.WorkingDir)
	}
	if res.Summary != "" {
		fmt.Fprintf(out, "摘要：%s\n", res.Summary)
	}
	if strings.TrimSpace(res.Stdout) != "" {
		fmt.Fprintf(out, "--- stdout ---\n%s\n", res.Stdout)
	}
	if strings.TrimSpace(res.Stderr) != "" {
		fmt.Fprintf(out, "--- stderr ---\n%s\n", res.Stderr)
	}
	return nil
}

func runScheduleProposeCLI(args []string, defaultDB string, out io.Writer) error {
	fs := flag.NewFlagSet("schedule propose", flag.ContinueOnError)
	fs.SetOutput(out)
	apiFlag := fs.String("api", "", "Clowder API base URL")
	topicID := fs.String("topic", os.Getenv("CLOWDER_TOPIC_ID"), "Originating topic ID")
	fromAgent := fs.String("from", os.Getenv("CLOWDER_AGENT_ID"), "Proposing agent ID")
	updateID := fs.String("update", "", "Existing schedule ID to update")
	deleteID := fs.String("delete", "", "Existing schedule ID to delete")
	name := fs.String("name", "", "Schedule name")
	cronExpr := fs.String("cron", "", "5-field cron expression")
	tz := fs.String("timezone", "", "IANA timezone (default Asia/Shanghai)")
	prompt := fs.String("prompt", "", "Prompt text sent on each trigger")
	checkCmd := fs.String("check", "", "Optional pre-flight shell condition script (exit 0 wakes agents, 1 skips, >=2 errors)")
	checkTimeout := fs.Int("check-timeout", 0, "Pre-flight check script timeout in seconds (1-300, default 30)")
	clearCheck := fs.Bool("clear-check", false, "Clear pre-flight check script when updating")
	mode := fs.String("mode", "reuse", "Topic mode: reuse | new")
	targetTopic := fs.String("target-topic", "", "Target topic ID when mode=reuse")
	enableFlag := fs.Bool("enabled", false, "Explicitly enable schedule")
	disableFlag := fs.Bool("disabled", false, "Explicitly disable schedule")
	silentFlag := fs.Bool("silent", false, "Suppress completion notifications for this schedule")
	notifyFlag := fs.Bool("notify", false, "Restore completion notifications when updating")
	asJSON := fs.Bool("json", false, "Output JSON")

	reordered := reorderFlagsFirst(args, map[string]bool{
		"-api": true, "--api": true, "-topic": true, "--topic": true, "-from": true, "--from": true,
		"-update": true, "--update": true, "-delete": true, "--delete": true, "-name": true, "--name": true,
		"-cron": true, "--cron": true, "-timezone": true, "--timezone": true, "-prompt": true, "--prompt": true,
		"-check": true, "--check": true, "-check-timeout": true, "--check-timeout": true,
		"-mode": true, "--mode": true, "-target-topic": true, "--target-topic": true,
	}, map[string]bool{
		"-clear-check": true, "--clear-check": true, "-enabled": true, "--enabled": true,
		"-disabled": true, "--disabled": true, "-silent": true, "--silent": true,
		"-notify": true, "--notify": true, "-json": true, "--json": true,
	})
	if err := fs.Parse(reordered); err != nil {
		return err
	}
	apiBase := resolvePeerAPIURL(*apiFlag, defaultDB)
	if apiBase == "" || strings.TrimSpace(*topicID) == "" {
		return fmt.Errorf("missing CLOWDER_API_URL or CLOWDER_TOPIC_ID environment variables")
	}

	actionType, payloadMap := buildScheduleProposalPayload(scheduleProposalFlags{
		updateID: *updateID, deleteID: *deleteID, name: *name, cronExpr: *cronExpr, tz: *tz,
		prompt: *prompt, checkCmd: *checkCmd, checkTimeout: *checkTimeout, clearCheck: *clearCheck,
		mode: *mode, targetTopic: *targetTopic, fromAgent: *fromAgent, enableFlag: *enableFlag, disableFlag: *disableFlag,
		silentFlag: *silentFlag, notifyFlag: *notifyFlag,
	})
	payloadJSON, _ := json.Marshal(payloadMap)
	created, err := postApprovalRequest(apiBase, map[string]any{
		"topicId":     strings.TrimSpace(*topicID),
		"fromAgentId": strings.TrimSpace(*fromAgent),
		"kind":        store.ApprovalKindAction,
		"actionType":  actionType,
		"payload":     json.RawMessage(payloadJSON),
	})
	if err != nil {
		return err
	}
	if *asJSON {
		return writeJSONOut(out, created)
	}
	fmt.Fprintf(out, "已提交定时任务审批提案（id=%s, action=%s, status=pending）：%s（等待人类批准后生效）\n", created.ID, created.ActionType, created.Title)
	return nil
}

type scheduleProposalFlags struct {
	updateID, deleteID, name, cronExpr, tz, prompt, checkCmd, mode, targetTopic, fromAgent string
	checkTimeout                                                                           int
	clearCheck, enableFlag, disableFlag, silentFlag, notifyFlag                            bool
}

func buildScheduleProposalPayload(f scheduleProposalFlags) (string, map[string]any) {
	if id := strings.TrimSpace(f.deleteID); id != "" {
		return "schedule.delete", map[string]any{"scheduleId": id}
	}
	if id := strings.TrimSpace(f.updateID); id != "" {
		m := map[string]any{"scheduleId": id}
		if v := strings.TrimSpace(f.name); v != "" {
			m["name"] = v
		}
		if v := strings.TrimSpace(f.cronExpr); v != "" {
			m["cronExpr"] = v
		}
		if v := strings.TrimSpace(f.tz); v != "" {
			m["timezone"] = v
		}
		if v := strings.TrimSpace(f.prompt); v != "" {
			m["prompt"] = v
		}
		if f.clearCheck {
			m["checkCmd"] = ""
		} else if v := strings.TrimSpace(f.checkCmd); v != "" {
			m["checkCmd"] = v
		}
		if f.checkTimeout > 0 {
			m["checkTimeoutSec"] = f.checkTimeout
		}
		if f.enableFlag {
			m["enabled"] = true
		} else if f.disableFlag {
			m["enabled"] = false
		}
		if f.silentFlag {
			m["silent"] = true
		} else if f.notifyFlag {
			m["silent"] = false
		}
		return "schedule.update", m
	}
	m := map[string]any{
		"name": strings.TrimSpace(f.name), "cronExpr": strings.TrimSpace(f.cronExpr),
		"timezone": strings.TrimSpace(f.tz), "prompt": strings.TrimSpace(f.prompt),
		"topicMode": strings.TrimSpace(f.mode), "topicId": strings.TrimSpace(f.targetTopic),
		"enabled": !f.disableFlag,
	}
	if f.silentFlag {
		m["silent"] = true
	}
	if v := strings.TrimSpace(f.checkCmd); v != "" {
		m["checkCmd"] = v
	}
	if f.checkTimeout > 0 {
		m["checkTimeoutSec"] = f.checkTimeout
	}
	if v := strings.TrimSpace(f.fromAgent); v != "" {
		m["agentIds"] = []string{v}
	}
	return "schedule.create", m
}
