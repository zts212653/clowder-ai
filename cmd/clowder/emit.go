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
	"path/filepath"
	"strings"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

type emitCLIArgs struct {
	apiURL   string
	token    string
	sourceID string
	dedup    string
	asJSON   bool
	payload  map[string]any
}

func runEmitCLI(args []string, defaultDB string, stdin io.Reader, out io.Writer) error {
	if len(args) == 0 || args[0] == "-h" || args[0] == "--help" || args[0] == "help" {
		printEmitUsage(out)
		return nil
	}
	// A reply command runs as a child of the engine; letting it emit back into Clowder
	// would wake another agent and forward again, so refuse with an actionable hint.
	if os.Getenv(engine.IngressReplyEnv) != "" {
		return fmt.Errorf("emit is disabled inside an ingress reply command (CLOWDER_INGRESS_REPLY is set); reply commands must call the external system directly")
	}
	parsed, err := parseEmitCLIArgs(args, defaultDB, stdin, out)
	if err != nil {
		return err
	}
	result, err := postEmitEvent(parsed)
	if err != nil {
		return err
	}
	return writeEmitCLIResult(result, parsed.asJSON, out)
}

func parseEmitCLIArgs(args []string, defaultDB string, stdin io.Reader, out io.Writer) (emitCLIArgs, error) {
	fs := flag.NewFlagSet("emit", flag.ContinueOnError)
	fs.SetOutput(out)
	apiFlag := fs.String("api", "", "Clowder API base URL")
	tokenFlag := fs.String("token", "", "Ingress Bearer token (routes via /api/v1/ingest/{source})")
	sourceFlag := fs.String("source", "local", "Event source slug (e.g. ci, cron, monitor)")
	sourceNameFlag := fs.String("name", "", "Optional display name for the source")
	topicIDFlag := fs.String("topic", "", "Target existing topic ID")
	topicKeyFlag := fs.String("key", "", "External business key to reuse or create a topic")
	projectFlag := fs.String("project", "", "Project directory path to bind if a new topic is created")
	titleFlag := fs.String("title", "", "Event title")
	eventTypeFlag := fs.String("type", "", "Event type label (e.g. ci.failed, pr.comment)")
	urlFlag := fs.String("url", "", "Optional external URL")
	targetsFlag := fs.String("targets", "", "Comma-separated target agents (e.g. codex,claude)")
	wakeFlag := fs.String("wake", "", "Alias for --targets")
	modeFlag := fs.String("mode", "", "Delivery mode: wake | record | notify")
	dedupFlag := fs.String("dedup", "", "Idempotency key for deduplication")
	asJSON := fs.Bool("json", false, "Output raw JSON response")

	reordered := reorderFlagsFirst(args, map[string]bool{
		"-api": true, "--api": true, "-token": true, "--token": true,
		"-source": true, "--source": true, "-name": true, "--name": true,
		"-topic": true, "--topic": true, "-key": true, "--key": true,
		"-project": true, "--project": true, "-title": true, "--title": true,
		"-type": true, "--type": true, "-url": true, "--url": true,
		"-targets": true, "--targets": true, "-wake": true, "--wake": true,
		"-mode": true, "--mode": true, "-dedup": true, "--dedup": true,
	}, map[string]bool{"-json": true, "--json": true, "-h": true, "--help": true})
	if err := fs.Parse(reordered); err != nil {
		if err == flag.ErrHelp {
			return emitCLIArgs{}, err
		}
		return emitCLIArgs{}, fmt.Errorf("%w (%s)", err, cliT(
			"若正文以 '-' 开头，请在正文前加 '--' 终止符，或用 '-' 从 stdin 读入",
			"if the body starts with '-', pass '--' before it or use '-' to read from stdin",
		))
	}

	body, err := readEmitBody(fs.Args(), stdin)
	if err != nil {
		return emitCLIArgs{}, err
	}
	title := strings.TrimSpace(*titleFlag)
	if title == "" && body == "" {
		return emitCLIArgs{}, fmt.Errorf("event title or body is required (run `clowder emit --help` for usage)")
	}
	apiURL := resolvePeerAPIURL(*apiFlag, defaultDB)
	if apiURL == "" {
		return emitCLIArgs{}, fmt.Errorf("missing CLOWDER_API_URL (and no running local clowder daemon found)")
	}
	sourceID, err := store.NormalizeIngressSourceID(*sourceFlag)
	if err != nil {
		return emitCLIArgs{}, err
	}
	targets := parseCommaTargets(*targetsFlag, *wakeFlag)
	projectPath := strings.TrimSpace(*projectFlag)
	if projectPath != "" {
		if abs, aErr := filepath.Abs(projectPath); aErr == nil {
			projectPath = abs
		}
	}
	dedup := strings.TrimSpace(*dedupFlag)
	return emitCLIArgs{
		apiURL:   apiURL,
		token:    strings.TrimSpace(*tokenFlag),
		sourceID: sourceID,
		dedup:    dedup,
		asJSON:   *asJSON,
		payload: map[string]any{
			"source": sourceID, "sourceName": strings.TrimSpace(*sourceNameFlag),
			"topicId": strings.TrimSpace(*topicIDFlag), "topicKey": strings.TrimSpace(*topicKeyFlag),
			"projectPath": projectPath, "eventType": strings.TrimSpace(*eventTypeFlag),
			"title": title, "body": body, "url": strings.TrimSpace(*urlFlag),
			"idempotencyKey": dedup, "targets": targets, "mode": strings.TrimSpace(*modeFlag),
		},
	}, nil
}

func readEmitBody(rest []string, stdin io.Reader) (string, error) {
	if len(rest) == 1 && rest[0] == "-" {
		b, err := io.ReadAll(io.LimitReader(stdin, 256*1024))
		if err != nil {
			return "", fmt.Errorf("read event body from stdin: %w", err)
		}
		return strings.TrimSpace(string(b)), nil
	}
	if len(rest) > 0 {
		return strings.TrimSpace(strings.Join(rest, " ")), nil
	}
	return "", nil
}

func parseCommaTargets(primary, fallback string) []string {
	raw := strings.TrimSpace(primary)
	if raw == "" {
		raw = strings.TrimSpace(fallback)
	}
	var targets []string
	if raw != "" {
		for _, part := range strings.Split(raw, ",") {
			if t := strings.TrimSpace(part); t != "" {
				targets = append(targets, t)
			}
		}
	}
	return targets
}

func postEmitEvent(a emitCLIArgs) (engine.EventResult, error) {
	rawJSON, err := json.Marshal(a.payload)
	if err != nil {
		return engine.EventResult{}, err
	}
	endpoint := a.apiURL + "/api/v1/local/events"
	if a.token != "" {
		endpoint = a.apiURL + "/api/v1/ingest/" + url.PathEscape(a.sourceID)
	}
	req, err := http.NewRequest(http.MethodPost, endpoint, bytes.NewReader(rawJSON))
	if err != nil {
		return engine.EventResult{}, err
	}
	req.Header.Set("Content-Type", "application/json")
	if a.token != "" {
		req.Header.Set("Authorization", "Bearer "+a.token)
	}
	if a.dedup != "" {
		req.Header.Set("Idempotency-Key", a.dedup)
	}
	resp, err := (&http.Client{Timeout: 15 * time.Second}).Do(req)
	if err != nil {
		return engine.EventResult{}, fmt.Errorf("emit event: %w", err)
	}
	defer resp.Body.Close()
	respBody, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return engine.EventResult{}, parsePeerHTTPError("emit", resp.StatusCode, respBody)
	}
	var result engine.EventResult
	if err := json.Unmarshal(respBody, &result); err != nil {
		return engine.EventResult{}, fmt.Errorf("decode emit response: %w", err)
	}
	return result, nil
}

func writeEmitCLIResult(result engine.EventResult, asJSON bool, out io.Writer) error {
	if asJSON {
		enc := json.NewEncoder(out)
		enc.SetIndent("", "  ")
		return enc.Encode(result)
	}
	if result.Deduplicated {
		fmt.Fprintf(out, "已去重（重复事件）→ 话题 %s（消息 %s）\n", result.TopicID, result.MessageID)
		return nil
	}
	fmt.Fprintf(out, "已投递事件（%s）→ 话题 %s（消息 %s）", result.Action, result.TopicID, result.MessageID)
	if len(result.Targets) > 0 {
		fmt.Fprintf(out, " · 目标：%s", strings.Join(result.Targets, ", "))
	}
	if strings.TrimSpace(result.Reason) != "" {
		fmt.Fprintf(out, " · %s", result.Reason)
	}
	fmt.Fprintln(out)
	return nil
}

func printEmitUsage(w io.Writer) {
	fmt.Fprint(w, cliT(`用法:
  clowder emit [--source ci] [--key <topicKey> | --topic <topicId>] [--project <dir>]
               [--title <标题>] [--type <事件类型>] [--url <链接>]
               [--targets codex,claude] [--mode wake|record|notify] [--dedup <key>]
               [--token <ingressToken>] [--api <url>] [--json] [--] <正文 | ->

提示: 正文若以 '-' 开头（如 -x / --foo），可在正文前加 '--'，或使用 '-' 从 stdin 读入。
`, `Usage:
  clowder emit [--source ci] [--key <topicKey> | --topic <topicId>] [--project <dir>]
               [--title <title>] [--type <eventType>] [--url <url>]
               [--targets codex,claude] [--mode wake|record|notify] [--dedup <key>]
               [--token <ingressToken>] [--api <url>] [--json] [--] <body | ->

Tip: if the body starts with '-' (e.g. -x / --foo), place '--' before it or pass '-' to read from stdin.
`))
}
