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

type stringSliceFlag []string

func (s *stringSliceFlag) String() string { return strings.Join(*s, ",") }
func (s *stringSliceFlag) Set(v string) error {
	*s = append(*s, v)
	return nil
}

// runAskCLI submits a structured human decision card (`clowder ask`).
func runAskCLI(args []string, defaultDB string, out io.Writer) error {
	fs := flag.NewFlagSet("ask", flag.ContinueOnError)
	fs.SetOutput(out)
	apiFlag := fs.String("api", "", "Clowder API base URL")
	topicID := fs.String("topic", os.Getenv("CLOWDER_TOPIC_ID"), "Topic ID")
	fromAgent := fs.String("from", os.Getenv("CLOWDER_AGENT_ID"), "Proposing agent ID")
	summary := fs.String("summary", "", "Optional context summary")
	noNote := fs.Bool("no-note", false, "Disallow optional free-text note")
	asJSON := fs.Bool("json", false, "Output JSON")
	var rawOpts stringSliceFlag
	fs.Var(&rawOpts, "option", `Selectable option (repeatable; use "Label::Description" for details)`)
	fs.Var(&rawOpts, "opt", "Alias for --option")
	var rawWorks stringSliceFlag
	fs.Var(&rawWorks, "work", "Attach a published work by slug or ID (repeatable)")

	reordered := reorderFlagsFirst(args, map[string]bool{
		"-api": true, "--api": true,
		"-topic": true, "--topic": true,
		"-from": true, "--from": true,
		"-summary": true, "--summary": true,
		"-option": true, "--option": true,
		"-opt": true, "--opt": true,
		"-work": true, "--work": true,
	}, map[string]bool{
		"-no-note": true, "--no-note": true,
		"-json": true, "--json": true,
	})
	if err := fs.Parse(reordered); err != nil {
		return err
	}
	title := strings.TrimSpace(strings.Join(fs.Args(), " "))
	if title == "" {
		fmt.Fprintln(out, `usage: clowder ask "<question>" --option "选项一（推荐）" --option "选项二::补充说明" [--summary "..."] [--work <slug|id>]... [--no-note] [--json]`)
		return fmt.Errorf("missing question title")
	}

	apiBase := resolvePeerAPIURL(*apiFlag, defaultDB)
	if apiBase == "" || strings.TrimSpace(*topicID) == "" {
		return fmt.Errorf("missing CLOWDER_API_URL or CLOWDER_TOPIC_ID environment variables")
	}

	opts := make([]store.ApprovalOption, 0, len(rawOpts))
	for i, raw := range rawOpts {
		raw = strings.TrimSpace(raw)
		if raw == "" {
			continue
		}
		label, desc, _ := strings.Cut(raw, "::")
		label = strings.TrimSpace(label)
		desc = strings.TrimSpace(desc)
		rec := strings.Contains(label, "推荐") || strings.Contains(strings.ToLower(label), "recommended")
		opts = append(opts, store.ApprovalOption{
			ID:          fmt.Sprintf("opt-%d", i+1),
			Label:       label,
			Description: desc,
			Recommended: rec,
		})
	}
	allowNote := !*noNote
	body := map[string]any{
		"topicId":     strings.TrimSpace(*topicID),
		"fromAgentId": strings.TrimSpace(*fromAgent),
		"kind":        store.ApprovalKindDecision,
		"actionType":  "decision.choice",
		"title":       title,
		"summary":     strings.TrimSpace(*summary),
		"options":     opts,
		"allowNote":   allowNote,
	}
	if len(rawWorks) > 0 {
		works := make([]string, len(rawWorks))
		copy(works, rawWorks)
		body["payload"] = map[string]any{"works": works}
	}
	created, err := postApprovalRequest(apiBase, body)
	if err != nil {
		return err
	}
	if *asJSON {
		enc := json.NewEncoder(out)
		enc.SetIndent("", "  ")
		return enc.Encode(created)
	}
	fmt.Fprintf(out, "已发出结构化拍板卡（id=%s）：%s（已进入收件箱与当前话题，等待人类确认）\n", created.ID, created.Title)
	return nil
}

// runApproveCLI manages generic structured approval proposals (`clowder approve`).
func runApproveCLI(args []string, defaultDB string, out io.Writer) error {
	if len(args) == 0 || args[0] == "-h" || args[0] == "--help" || args[0] == "help" {
		printApproveUsage(out)
		return nil
	}
	sub := args[0]
	rest := args[1:]
	switch sub {
	case "propose", "request", "create":
		return runApproveProposeCLI(rest, defaultDB, out)
	case "list", "ls":
		return runApproveListCLI(rest, defaultDB, out)
	case "resolve", "decide":
		return runApproveResolveCLI(rest, defaultDB, out)
	case "cancel":
		return runApproveCancelCLI(rest, defaultDB, out)
	default:
		printApproveUsage(out)
		return fmt.Errorf("unknown approve subcommand %q (expected: propose | list | resolve | cancel)", sub)
	}
}

func printApproveUsage(w io.Writer) {
	fmt.Fprint(w, cliT(`用法:
  clowder approve propose --action <actionType> --title "<title>" [--summary "..."] [--payload '{...}'] [--preview "键=值"] [--wake always|on_reject|never] [--json]
  clowder approve list [--status pending|handled] [--topic <id>] [--json]
  clowder approve resolve <id> [--approve | --reject | --steer | --skip | --option "<opt>"] [--reason "..."] [--json]
  clowder approve cancel <id> [--reason "..."]
`, `Usage:
  clowder approve propose --action <actionType> --title "<title>" [--summary "..."] [--payload '{...}'] [--preview "key=value"] [--wake always|on_reject|never] [--json]
  clowder approve list [--status pending|handled] [--topic <id>] [--json]
  clowder approve resolve <id> [--approve | --reject | --steer | --skip | --option "<opt>"] [--reason "..."] [--json]
  clowder approve cancel <id> [--reason "..."]
`))
}

func runApproveProposeCLI(args []string, defaultDB string, out io.Writer) error {
	fs := flag.NewFlagSet("approve propose", flag.ContinueOnError)
	fs.SetOutput(out)
	apiFlag := fs.String("api", "", "Clowder API base URL")
	topicID := fs.String("topic", os.Getenv("CLOWDER_TOPIC_ID"), "Topic ID")
	fromAgent := fs.String("from", os.Getenv("CLOWDER_AGENT_ID"), "Proposing agent ID")
	actionType := fs.String("action", "", "Action type (e.g. schedule.create, memory.write, plugin.xxx)")
	actionLabel := fs.String("label", "", "Short Chinese label for UI badge")
	title := fs.String("title", "", "Approval title")
	summary := fs.String("summary", "", "Approval summary")
	payloadRaw := fs.String("payload", "{}", "JSON payload passed to server handler")
	wake := fs.String("wake", "", "Wake policy after resolve: always | on_reject | never")
	asJSON := fs.Bool("json", false, "Output JSON")
	var previewFlags stringSliceFlag
	fs.Var(&previewFlags, "preview", `Structured preview row in "Label=Value" form (repeatable)`)

	reordered := reorderFlagsFirst(args, map[string]bool{
		"-api": true, "--api": true,
		"-topic": true, "--topic": true,
		"-from": true, "--from": true,
		"-action": true, "--action": true,
		"-label": true, "--label": true,
		"-title": true, "--title": true,
		"-summary": true, "--summary": true,
		"-payload": true, "--payload": true,
		"-wake": true, "--wake": true,
		"-preview": true, "--preview": true,
	}, map[string]bool{"-json": true, "--json": true})
	if err := fs.Parse(reordered); err != nil {
		return err
	}
	apiBase := resolvePeerAPIURL(*apiFlag, defaultDB)
	if apiBase == "" || strings.TrimSpace(*topicID) == "" {
		return fmt.Errorf("missing CLOWDER_API_URL or CLOWDER_TOPIC_ID environment variables")
	}
	if strings.TrimSpace(*actionType) == "" {
		return fmt.Errorf("missing --action")
	}
	payloadTrim := strings.TrimSpace(*payloadRaw)
	if payloadTrim == "" {
		payloadTrim = "{}"
	}
	if !json.Valid([]byte(payloadTrim)) {
		return fmt.Errorf("--payload must be valid JSON")
	}
	previews := make([]store.ApprovalPreviewRow, 0, len(previewFlags))
	for _, raw := range previewFlags {
		k, v, ok := strings.Cut(raw, "=")
		if !ok {
			continue
		}
		previews = append(previews, store.ApprovalPreviewRow{
			Label: strings.TrimSpace(k),
			Value: strings.TrimSpace(v),
		})
	}
	body := map[string]any{
		"topicId":     strings.TrimSpace(*topicID),
		"fromAgentId": strings.TrimSpace(*fromAgent),
		"kind":        store.ApprovalKindAction,
		"actionType":  strings.TrimSpace(*actionType),
		"actionLabel": strings.TrimSpace(*actionLabel),
		"title":       strings.TrimSpace(*title),
		"summary":     strings.TrimSpace(*summary),
		"payload":     json.RawMessage(payloadTrim),
		"preview":     previews,
		"wakePolicy":  strings.TrimSpace(*wake),
	}
	created, err := postApprovalRequest(apiBase, body)
	if err != nil {
		return err
	}
	if *asJSON {
		enc := json.NewEncoder(out)
		enc.SetIndent("", "  ")
		return enc.Encode(created)
	}
	fmt.Fprintln(out, formatApprovalProposalResult(created))
	return nil
}

func runApproveListCLI(args []string, defaultDB string, out io.Writer) error {
	fs := flag.NewFlagSet("approve list", flag.ContinueOnError)
	fs.SetOutput(out)
	apiFlag := fs.String("api", "", "Clowder API base URL")
	status := fs.String("status", "pending", "Filter status: pending | handled | all")
	topicID := fs.String("topic", "", "Filter by topic ID")
	asJSON := fs.Bool("json", false, "Output JSON")
	if err := fs.Parse(args); err != nil {
		return err
	}
	apiBase := resolvePeerAPIURL(*apiFlag, defaultDB)
	if apiBase == "" {
		return fmt.Errorf("cannot locate running Clowder server")
	}
	q := url.Values{}
	if strings.TrimSpace(*status) != "" && *status != "all" {
		q.Set("status", strings.TrimSpace(*status))
	}
	if strings.TrimSpace(*topicID) != "" {
		q.Set("topicId", strings.TrimSpace(*topicID))
	}
	endpoint := strings.TrimRight(apiBase, "/") + "/api/v1/approvals"
	if enc := q.Encode(); enc != "" {
		endpoint += "?" + enc
	}
	resp, err := (&http.Client{Timeout: 10 * time.Second}).Get(endpoint)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(io.LimitReader(resp.Body, 2<<20))
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return parseAPIError(resp.StatusCode, body)
	}
	var payload struct {
		Approvals []store.Approval `json:"approvals"`
	}
	if err := json.Unmarshal(body, &payload); err != nil {
		return err
	}
	if *asJSON {
		enc := json.NewEncoder(out)
		enc.SetIndent("", "  ")
		return enc.Encode(payload.Approvals)
	}
	if len(payload.Approvals) == 0 {
		fmt.Fprintln(out, "暂无符合条件的审批记录")
		return nil
	}
	for _, a := range payload.Approvals {
		execSuffix := ""
		if a.ExecStatus == store.ApprovalExecFailed {
			execSuffix = "  [执行失败]"
			if a.ExecError != "" {
				execSuffix = fmt.Sprintf("  [执行失败: %s]", a.ExecError)
			}
		}
		fmt.Fprintf(out, "%s  [%s/%s]  %s  (%s)%s\n", a.ID, a.Status, a.ActionType, a.Title, a.TopicTitle, execSuffix)
	}
	return nil
}

func runApproveResolveCLI(args []string, defaultDB string, out io.Writer) error {
	fs := flag.NewFlagSet("approve resolve", flag.ContinueOnError)
	fs.SetOutput(out)
	apiFlag := fs.String("api", "", "Clowder API base URL")
	approve := fs.Bool("approve", false, "Approve the proposal")
	reject := fs.Bool("reject", false, "Reject the proposal")
	steer := fs.Bool("steer", false, "Reply to a decision with --reason")
	skip := fs.Bool("skip", false, "Skip a decision")
	option := fs.String("option", "", "Chosen option (for decision approvals)")
	reason := fs.String("reason", "", "Rejection reason or human note")
	asJSON := fs.Bool("json", false, "Output JSON")

	reordered := reorderFlagsFirst(args, flagPairSet("api", "option", "reason"), flagPairSet("approve", "reject", "steer", "skip", "json"))
	if err := fs.Parse(reordered); err != nil {
		return err
	}
	if fs.NArg() < 1 {
		return fmt.Errorf("missing approval ID")
	}
	id := strings.TrimSpace(fs.Arg(0))
	decision := "approve"
	if *skip {
		decision = "skip"
	} else if *steer {
		decision = "steer"
	} else if *reject {
		decision = "reject"
	} else if strings.TrimSpace(*option) != "" {
		decision = "choose"
	} else if !*approve {
		return fmt.Errorf("specify --approve, --reject, --steer, --skip, or --option")
	}
	apiBase := resolvePeerAPIURL(*apiFlag, defaultDB)
	if apiBase == "" {
		return fmt.Errorf("cannot locate running Clowder server")
	}
	raw, _ := json.Marshal(map[string]any{"decision": decision, "option": strings.TrimSpace(*option), "reason": strings.TrimSpace(*reason)})
	endpoint := strings.TrimRight(apiBase, "/") + "/api/v1/approvals/" + url.PathEscape(id) + "/resolve"
	req, err := http.NewRequest(http.MethodPost, endpoint, bytes.NewReader(raw))
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("X-Clowder-CLI", "1")
	if agentID := strings.TrimSpace(os.Getenv("CLOWDER_AGENT_ID")); agentID != "" {
		req.Header.Set("X-Clowder-Actor", "agent")
		req.Header.Set("X-Clowder-Agent-Id", agentID)
	}
	resp, err := (&http.Client{Timeout: 15 * time.Second}).Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return parseAPIError(resp.StatusCode, body)
	}
	var settled store.Approval
	_ = json.Unmarshal(body, &settled)
	if *asJSON {
		enc := json.NewEncoder(out)
		enc.SetIndent("", "  ")
		return enc.Encode(settled)
	}
	if settled.ExecStatus == store.ApprovalExecFailed {
		if settled.ExecError != "" {
			fmt.Fprintf(out, "已处理审批 %s -> %s（执行失败：%s）\n", settled.ID, settled.Status, settled.ExecError)
		} else {
			fmt.Fprintf(out, "已处理审批 %s -> %s（执行失败）\n", settled.ID, settled.Status)
		}
	} else if settled.ExecStatus == store.ApprovalExecSucceeded && settled.ExecSummary != "" {
		fmt.Fprintf(out, "已处理审批 %s -> %s（%s）\n", settled.ID, settled.Status, settled.ExecSummary)
	} else {
		fmt.Fprintf(out, "已处理审批 %s -> %s\n", settled.ID, settled.Status)
	}
	return nil
}

func runApproveCancelCLI(args []string, defaultDB string, out io.Writer) error {
	fs := flag.NewFlagSet("approve cancel", flag.ContinueOnError)
	fs.SetOutput(out)
	apiFlag := fs.String("api", "", "Clowder API base URL")
	reason := fs.String("reason", "", "Cancel reason")
	reordered := reorderFlagsFirst(args, map[string]bool{
		"-api": true, "--api": true,
		"-reason": true, "--reason": true,
	}, nil)
	if err := fs.Parse(reordered); err != nil {
		return err
	}
	if fs.NArg() < 1 {
		return fmt.Errorf("missing approval ID")
	}
	id := strings.TrimSpace(fs.Arg(0))
	apiBase := resolvePeerAPIURL(*apiFlag, defaultDB)
	if apiBase == "" {
		return fmt.Errorf("cannot locate running Clowder server")
	}
	raw, _ := json.Marshal(map[string]string{"reason": strings.TrimSpace(*reason)})
	endpoint := strings.TrimRight(apiBase, "/") + "/api/v1/approvals/" + url.PathEscape(id) + "/cancel"
	resp, err := (&http.Client{Timeout: 10 * time.Second}).Post(endpoint, "application/json", bytes.NewReader(raw))
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return parseAPIError(resp.StatusCode, body)
	}
	fmt.Fprintf(out, "已撤回审批提案 %s\n", id)
	return nil
}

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
	case "test":
		return runScheduleTestCLI(rest, defaultDB, out)
	case "run":
		return runScheduleRunCLI(rest, defaultDB, out)
	default:
		printScheduleCLIUsage(out)
		return fmt.Errorf("unknown schedule subcommand %q (expected: propose | list | test | run)", sub)
	}
}

func printScheduleCLIUsage(w io.Writer) {
	fmt.Fprint(w, cliT(`用法:
  clowder schedule list [--json]
  clowder schedule propose --name "<名称>" --cron "30 8 * * 1-5" --prompt "<指令>" [--check "<前置条件脚本>"] [--check-timeout 30] [--timezone "Asia/Shanghai"] [--mode reuse|new] [--disabled] [--json]
  clowder schedule propose --update <scheduleId> [--name "..."] [--cron "..."] [--prompt "..."] [--check "..."|--clear-check] [--check-timeout 30] [--enabled|--disabled] [--json]
  clowder schedule propose --delete <scheduleId> [--json]
  clowder schedule test <scheduleId> [--json]
  clowder schedule run <scheduleId> [--force] [--json]
`, `Usage:
  clowder schedule list [--json]
  clowder schedule propose --name "<name>" --cron "30 8 * * 1-5" --prompt "<prompt>" [--check "<precheck script>"] [--check-timeout 30] [--timezone "Asia/Shanghai"] [--mode reuse|new] [--disabled] [--json]
  clowder schedule propose --update <scheduleId> [--name "..."] [--cron "..."] [--prompt "..."] [--check "..."|--clear-check] [--check-timeout 30] [--enabled|--disabled] [--json]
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
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(io.LimitReader(resp.Body, 2<<20))
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return parseAPIError(resp.StatusCode, body)
	}
	var payload struct {
		Schedules []store.Schedule `json:"schedules"`
	}
	if err := json.Unmarshal(body, &payload); err != nil {
		return err
	}
	if *asJSON {
		enc := json.NewEncoder(out)
		enc.SetIndent("", "  ")
		return enc.Encode(payload.Schedules)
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
		if strings.TrimSpace(sc.CheckCmd) != "" {
			extra = "  [前置脚本]"
			if sc.LastCheckStatus != "" {
				extra += " 上次检查:" + sc.LastCheckStatus
			}
		}
		fmt.Fprintf(out, "%s  [%s]  %s  (%s · %s)%s\n", sc.ID, state, sc.Name, sc.CronExpr, sc.Timezone, extra)
	}
	return nil
}

func runScheduleTestCLI(args []string, defaultDB string, out io.Writer) error {
	fs := flag.NewFlagSet("schedule test", flag.ContinueOnError)
	fs.SetOutput(out)
	apiFlag := fs.String("api", "", "Clowder API base URL")
	asJSON := fs.Bool("json", false, "Output JSON")
	reordered := reorderFlagsFirst(args, map[string]bool{
		"-api": true, "--api": true,
	}, map[string]bool{
		"-json": true, "--json": true,
	})
	if err := fs.Parse(reordered); err != nil {
		return err
	}
	if fs.NArg() < 1 {
		return fmt.Errorf("missing schedule ID (usage: clowder schedule test <scheduleId> [--json])")
	}
	id := strings.TrimSpace(fs.Arg(0))
	apiBase := resolvePeerAPIURL(*apiFlag, defaultDB)
	if apiBase == "" {
		return fmt.Errorf("cannot locate running Clowder server")
	}
	endpoint := strings.TrimRight(apiBase, "/") + "/api/v1/schedules/" + url.PathEscape(id) + "/test-check"
	resp, err := (&http.Client{Timeout: 5 * time.Minute}).Post(endpoint, "application/json", bytes.NewReader([]byte("{}")))
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(io.LimitReader(resp.Body, 2<<20))
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return parseAPIError(resp.StatusCode, body)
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

func runScheduleRunCLI(args []string, defaultDB string, out io.Writer) error {
	fs := flag.NewFlagSet("schedule run", flag.ContinueOnError)
	fs.SetOutput(out)
	apiFlag := fs.String("api", "", "Clowder API base URL")
	force := fs.Bool("force", false, "Skip pre-flight check script and wake agents directly")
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
		return fmt.Errorf("missing schedule ID (usage: clowder schedule run <scheduleId> [--force] [--json])")
	}
	id := strings.TrimSpace(fs.Arg(0))
	apiBase := resolvePeerAPIURL(*apiFlag, defaultDB)
	if apiBase == "" {
		return fmt.Errorf("cannot locate running Clowder server")
	}
	raw, _ := json.Marshal(map[string]any{"skipCheck": *force})
	endpoint := strings.TrimRight(apiBase, "/") + "/api/v1/schedules/" + url.PathEscape(id) + "/run"
	resp, err := (&http.Client{Timeout: 5 * time.Minute}).Post(endpoint, "application/json", bytes.NewReader(raw))
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(io.LimitReader(resp.Body, 2<<20))
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return parseAPIError(resp.StatusCode, body)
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
	asJSON := fs.Bool("json", false, "Output JSON")

	reordered := reorderFlagsFirst(args, map[string]bool{
		"-api": true, "--api": true, "-topic": true, "--topic": true, "-from": true, "--from": true,
		"-update": true, "--update": true, "-delete": true, "--delete": true, "-name": true, "--name": true,
		"-cron": true, "--cron": true, "-timezone": true, "--timezone": true, "-prompt": true, "--prompt": true,
		"-check": true, "--check": true, "-check-timeout": true, "--check-timeout": true,
		"-mode": true, "--mode": true, "-target-topic": true, "--target-topic": true,
	}, map[string]bool{
		"-clear-check": true, "--clear-check": true, "-enabled": true, "--enabled": true,
		"-disabled": true, "--disabled": true, "-json": true, "--json": true,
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
		enc := json.NewEncoder(out)
		enc.SetIndent("", "  ")
		return enc.Encode(created)
	}
	fmt.Fprintf(out, "已提交定时任务审批提案（id=%s, action=%s, status=pending）：%s（等待人类批准后生效）\n", created.ID, created.ActionType, created.Title)
	return nil
}

type scheduleProposalFlags struct {
	updateID, deleteID, name, cronExpr, tz, prompt, checkCmd, mode, targetTopic, fromAgent string
	checkTimeout                                                                           int
	clearCheck, enableFlag, disableFlag                                                    bool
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
		return "schedule.update", m
	}
	m := map[string]any{
		"name": strings.TrimSpace(f.name), "cronExpr": strings.TrimSpace(f.cronExpr),
		"timezone": strings.TrimSpace(f.tz), "prompt": strings.TrimSpace(f.prompt),
		"topicMode": strings.TrimSpace(f.mode), "topicId": strings.TrimSpace(f.targetTopic),
		"enabled": !f.disableFlag,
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

func postApprovalRequest(apiBase string, body map[string]any) (store.Approval, error) {
	raw, err := json.Marshal(body)
	if err != nil {
		return store.Approval{}, err
	}
	endpoint := strings.TrimRight(strings.TrimSpace(apiBase), "/") + "/api/v1/approvals"
	resp, err := (&http.Client{Timeout: 10 * time.Second}).Post(endpoint, "application/json", bytes.NewReader(raw))
	if err != nil {
		return store.Approval{}, fmt.Errorf("submit approval: %w", err)
	}
	defer resp.Body.Close()
	respBody, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return store.Approval{}, parseAPIError(resp.StatusCode, respBody)
	}
	var created store.Approval
	if err := json.Unmarshal(respBody, &created); err != nil {
		return store.Approval{}, err
	}
	return created, nil
}

func parseAPIError(status int, body []byte) error {
	var errResp struct {
		Error string `json:"error"`
		Code  string `json:"code"`
	}
	if json.Unmarshal(body, &errResp) == nil && strings.TrimSpace(errResp.Error) != "" {
		return &apiStatusError{Status: status, Code: strings.TrimSpace(errResp.Code), Message: errResp.Error}
	}
	return &apiStatusError{Status: status, Message: fmt.Sprintf("HTTP %d: %s", status, strings.TrimSpace(string(body)))}
}
