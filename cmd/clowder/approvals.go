package main

import (
	"bytes"
	"context"
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"regexp"
	"slices"
	"strings"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/storage"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

type stringSliceFlag []string

func (s *stringSliceFlag) String() string { return strings.Join(*s, ",") }
func (s *stringSliceFlag) Set(v string) error {
	*s = append(*s, v)
	return nil
}

var recommendationSuffix = regexp.MustCompile(`(?i)\s*[（(](推荐|recommended)[）)]$`)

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
	var rawWorks, risks stringSliceFlag
	fs.Var(&risks, "risk", "Risk or Label::Risk (repeatable)")
	fs.Var(&rawWorks, "work", "Attach a published work by slug or ID (repeatable)")

	reordered := reorderFlagsFirst(args, map[string]bool{
		"-api": true, "--api": true,
		"-topic": true, "--topic": true,
		"-from": true, "--from": true,
		"-summary": true, "--summary": true,
		"-option": true, "--option": true,
		"-opt": true, "--opt": true,
		"-risk": true, "--risk": true,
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
		fmt.Fprintln(out, `usage: clowder ask "<question>" --option "选项一（推荐）" --option "选项二::补充说明" [--summary "..."] [--risk "标签::内容"]... [--work <slug|id>]... [--no-note] [--json]`)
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
		label, desc = strings.TrimSpace(label), strings.TrimSpace(desc)
		plain := recommendationSuffix.ReplaceAllString(label, "")
		rec := plain != label && plain != ""
		if rec {
			label = plain
		}
		opts = append(opts, store.ApprovalOption{ID: fmt.Sprintf("opt-%d", i+1), Label: label, Description: desc, Recommended: rec && len(risks) == 0})
	}
	body := map[string]any{
		"topicId":     strings.TrimSpace(*topicID),
		"fromAgentId": strings.TrimSpace(*fromAgent),
		"kind":        store.ApprovalKindDecision,
		"actionType":  "decision.choice",
		"title":       title,
		"summary":     strings.TrimSpace(*summary),
		"options":     opts,
		"allowNote":   !*noNote,
	}
	var preview []store.ApprovalPreviewRow
	for _, r := range risks {
		label, value, ok := strings.Cut(r, "::")
		if !ok {
			label, value = "风险提示", r
		}
		if strings.TrimSpace(value) == "" || strings.TrimSpace(label) == "" {
			return fmt.Errorf("empty --risk label or value")
		}
		preview = append(preview, store.ApprovalPreviewRow{Label: strings.TrimSpace(label), Value: strings.TrimSpace(value), Tone: "risk"})
	}
	body["preview"] = preview
	if len(rawWorks) > 0 {
		body["payload"] = map[string]any{"works": rawWorks}
	}
	created, err := postApprovalRequest(apiBase, body)
	if err != nil {
		return err
	}
	if *asJSON {
		return writeJSONOut(out, created)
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
	case "audit":
		return runApprovalAudit(rest, defaultDB, out)
	case "cancel":
		return runApproveCancelCLI(rest, defaultDB, out)
	default:
		printApproveUsage(out)
		return fmt.Errorf("unknown approve subcommand %q (expected: propose | list | resolve | cancel | audit)", sub)
	}
}

func runApprovalAudit(args []string, path string, out io.Writer) error {
	fs := flag.NewFlagSet("approve audit", flag.ContinueOnError)
	fs.SetOutput(out)
	days := fs.Int("days", 14, "Lookback days")
	limit := fs.Int("limit", 200, "Latest decisions")
	asJSON := fs.Bool("json", false, "Output JSON")
	if err := fs.Parse(args); err != nil {
		return err
	}
	if *days <= 0 || *limit <= 0 || fs.NArg() != 0 {
		return fmt.Errorf("usage: clowder approve audit [--days 14] [--limit 200] [--json]")
	}
	db, err := store.OpenReadOnly(path)
	if err != nil {
		return err
	}
	defer db.Close()
	rows, err := db.SummarizeApprovalAttention(context.Background(), *days, *limit)
	if err != nil {
		return err
	}
	if *asJSON {
		return writeJSONOut(out, rows)
	}
	fmt.Fprintf(out, "近 %d 天最近 %d 条人工决策 · 短停留决策仅指卡片可见不足 3 秒，? 表示未知\n", *days, *limit)
	for _, r := range rows {
		kind := map[string]string{"decision": "普通拍板", "risk": "风险拍板", "action": "动作审批"}[r.Kind]
		fmt.Fprintf(out, "%s 活跃话题 %s · 共 %d 有效 %d 未知 %d 短停留 %d 推荐命中 %d/%d 作品未打开 %d\n", kind, r.Load, r.Total, r.Valid, r.Unknown, r.Short, r.Hits, r.Recommended, r.Unopened)
	}
	return nil
}

func printApproveUsage(w io.Writer) {
	fmt.Fprint(w, cliT(`用法:
  clowder approve propose --action <actionType> --title "<title>" [--summary "..."] [--payload '{...}'] [--preview "键=值"] [--wake always|on_reject|never] [--json]
  clowder approve audit [--days 14] [--limit 200] [--json]
  clowder approve list [--status pending|handled] [--topic <id>] [--json]
  clowder approve resolve <id> [--approve | --reject | --steer | --skip | --option "<opt>"] [--reason "..."] [--json]
  clowder approve cancel <id> [--reason "..."]
`, `Usage:
  clowder approve propose --action <actionType> --title "<title>" [--summary "..."] [--payload '{...}'] [--preview "key=value"] [--wake always|on_reject|never] [--json]
  clowder approve audit [--days 14] [--limit 200] [--json]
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
	payloadRaw := fs.String("payload", "{}", "JSON payload or - for UTF-8 stdin")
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
	if payloadTrim == "-" {
		data, err := readFileOrStdin("-", os.Stdin)
		if err != nil {
			return err
		}
		payloadTrim = strings.TrimSpace(strings.TrimPrefix(data, "\uFEFF"))
	}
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
		return writeJSONOut(out, created)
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
	body, err := readApprovalResponse(resp, err, 2<<20)
	if err != nil {
		return err
	}
	var payload struct {
		Approvals []store.Approval `json:"approvals"`
	}
	if err := json.Unmarshal(body, &payload); err != nil {
		return err
	}
	if *asJSON {
		return writeJSONOut(out, payload.Approvals)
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
	body, err := readApprovalResponse(resp, err, 1<<20)
	if err != nil {
		return err
	}
	var settled store.Approval
	_ = json.Unmarshal(body, &settled)
	if *asJSON {
		return writeJSONOut(out, settled)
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
	_, err = readApprovalResponse(resp, err, 1<<20)
	if err != nil {
		return err
	}
	fmt.Fprintf(out, "已撤回审批提案 %s\n", id)
	return nil
}

func postApprovalRequest(apiBase string, body map[string]any) (store.Approval, error) {
	raw, err := json.Marshal(body)
	if err != nil {
		return store.Approval{}, err
	}
	endpoint := strings.TrimRight(strings.TrimSpace(apiBase), "/") + "/api/v1/approvals"
	resp, err := (&http.Client{Timeout: 10 * time.Second}).Post(endpoint, "application/json", bytes.NewReader(raw))
	respBody, err := readApprovalResponse(resp, err, 1<<20)
	if err != nil {
		return store.Approval{}, fmt.Errorf("submit approval: %w", err)
	}
	var created store.Approval
	if err := json.Unmarshal(respBody, &created); err != nil {
		return store.Approval{}, err
	}
	return created, nil
}

func readApprovalResponse(resp *http.Response, err error, limit int64) ([]byte, error) {
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	body, err := io.ReadAll(io.LimitReader(resp.Body, limit))
	if err == nil && (resp.StatusCode < 200 || resp.StatusCode >= 300) {
		err = parseAPIError(resp.StatusCode, body)
	}
	return body, err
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

func runStorageCLI(args []string, defaultDB string, out io.Writer) error {
	fs := flag.NewFlagSet("storage list", flag.ContinueOnError)
	fs.SetOutput(out)
	review := fs.Bool("review", false, "Show entries requiring review")
	readonly := fs.Bool("readonly", false, "Show read-only entries")
	asJSON := fs.Bool("json", false, "Output JSON")
	if len(args) == 0 || args[0] != "list" || fs.Parse(args[1:]) != nil || fs.NArg() != 0 {
		return fmt.Errorf("usage: clowder storage list [--review] [--readonly] [--json]")
	}
	endpoint := strings.TrimRight(resolvePeerAPIURL("", defaultDB), "/") + "/api/v1/storage/snapshot"
	resp, err := (&http.Client{Timeout: 10 * time.Second}).Get(endpoint)
	body, err := readApprovalResponse(resp, err, 32<<20)
	if err != nil {
		return err
	}
	var snap storage.Snapshot
	if err = json.Unmarshal(body, &snap); err != nil {
		return err
	}
	snap.Entries = slices.DeleteFunc(snap.Entries, func(e storage.Entry) bool {
		return (*review || *readonly) && !(*review && e.NeedsReview() || *readonly && e.CleanKind == "")
	})
	if *asJSON {
		return json.NewEncoder(out).Encode(snap)
	}
	fmt.Fprintln(out, snap.Status, snap.ScannedAt)
	for _, e := range snap.Entries {
		fmt.Fprintf(out, "%s\t%d B\t%s\t%s\n", e.CleanKind, e.Bytes, e.ProjectID, e.Path)
	}
	return nil
}
