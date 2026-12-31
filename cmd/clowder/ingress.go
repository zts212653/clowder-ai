package main

import (
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"net/http"
	"os"
	"strings"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/relay"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

// runIngressCLI provides read-only listing and approval-gated proposals for external event sources
// (`clowder ingress list|propose`).
func runIngressCLI(args []string, defaultDB string, out io.Writer) error {
	if len(args) == 0 || isHelpFlag(args[0]) || args[0] == "help" {
		printIngressCLIUsage(out)
		return nil
	}
	sub := args[0]
	rest := args[1:]
	switch sub {
	case "list", "ls":
		return runIngressListCLI(rest, defaultDB, out)
	case "propose":
		return runIngressProposeCLI(rest, defaultDB, out)
	default:
		printIngressCLIUsage(out)
		return fmt.Errorf("unknown ingress subcommand %q (expected: list | propose)", sub)
	}
}

func printIngressCLIUsage(w io.Writer) {
	fmt.Fprint(w, cliT(`用法:
  clowder ingress list [--show-url] [--json]
  clowder ingress propose --id <id> [--name "<名称>"] [--mode wake|notify|record] [--relay] [--pattern "<正则>"] [--cooldown <秒>] [--check "<本机脚本>"] [--check-timeout 30] [--fallback record|notify] [--targets "a,b"] [--project <id>] [--topic <id>] [--max-wakes 10] [--json]
  clowder ingress propose --update <id> [--name "..."] [--mode wake|notify|record] [--relay|--no-relay] [--rotate-relay] [--pattern "..."|--clear-pattern] [--cooldown <秒>] [--check "..."|--clear-check] [--check-timeout 30] [--fallback record|notify] [--enabled|--disabled] [--json]
  clowder ingress propose --delete <id> [--json]
`, `Usage:
  clowder ingress list [--show-url] [--json]
  clowder ingress propose --id <id> [--name "<name>"] [--mode wake|notify|record] [--relay] [--pattern "<regex>"] [--cooldown <sec>] [--check "<local script>"] [--check-timeout 30] [--fallback record|notify] [--targets "a,b"] [--project <id>] [--topic <id>] [--max-wakes 10] [--json]
  clowder ingress propose --update <id> [--name "..."] [--mode wake|notify|record] [--relay|--no-relay] [--rotate-relay] [--pattern "..."|--clear-pattern] [--cooldown <sec>] [--check "..."|--clear-check] [--check-timeout 30] [--fallback record|notify] [--enabled|--disabled] [--json]
  clowder ingress propose --delete <id> [--json]
`))
}

func runIngressListCLI(args []string, defaultDB string, out io.Writer) error {
	fs := flag.NewFlagSet("ingress list", flag.ContinueOnError)
	fs.SetOutput(out)
	apiFlag := fs.String("api", "", "Clowder API base URL")
	showURL := fs.Bool("show-url", false, "Display unredacted public relay webhook URLs")
	asJSON := fs.Bool("json", false, "Output JSON")
	if err := fs.Parse(args); err != nil {
		return err
	}
	apiBase := resolvePeerAPIURL(*apiFlag, defaultDB)
	if apiBase == "" {
		return fmt.Errorf("cannot locate running Clowder server")
	}
	resp, err := (&http.Client{Timeout: 10 * time.Second}).Get(strings.TrimRight(apiBase, "/") + "/api/v1/ingress/sources")
	body, err := readApprovalResponse(resp, err, 2<<20)
	if err != nil {
		return err
	}
	var payload struct {
		Sources        []store.IngressSource `json:"sources"`
		RelayAvailable bool                  `json:"relayAvailable"`
		RelayConnected bool                  `json:"relayConnected"`
		RelayBaseURL   string                `json:"relayBaseUrl"`
	}
	if err := json.Unmarshal(body, &payload); err != nil {
		return err
	}
	if !*showURL {
		for i := range payload.Sources {
			if payload.Sources[i].RelayWebhookURL != "" {
				payload.Sources[i].RelayWebhookURL = relay.RedactWebhookURL(payload.Sources[i].RelayWebhookURL)
			}
		}
	}
	if *asJSON {
		return writeJSONOut(out, payload)
	}
	if len(payload.Sources) == 0 {
		fmt.Fprintln(out, cliT("当前暂无外部事件源", "No ingress sources configured"))
		return nil
	}
	for _, src := range payload.Sources {
		state := "启用"
		if !src.Enabled {
			state = "停用"
		}
		extra := ""
		if src.RelayEnabled {
			if src.RelayWebhookURL != "" {
				extra += "  [公网: " + src.RelayWebhookURL + "]"
			} else {
				extra += "  [公网: 待连接中继]"
			}
		}
		if src.WakePattern != "" {
			extra += "  [正则: " + src.WakePattern + "]"
		}
		if src.WakeCooldownSec > 0 {
			extra += fmt.Sprintf("  [冷却: %ds]", src.WakeCooldownSec)
		}
		if src.WakeCheckCmd != "" {
			extra += "  [检查脚本]"
		}
		fmt.Fprintf(out, "%s  [%s]  %s  (%s)%s\n", src.ID, state, src.Name, src.DefaultMode, extra)
	}
	return nil
}

type ingressProposalFlags struct {
	id, updateID, deleteID, name, mode, projectID, topicID, targets string
	pattern, checkCmd, fallback, fromAgent                          string
	maxWakes, cooldownSec, checkTimeout                             int
	hasMaxWakes, hasCooldown                                        bool
	relayOn, relayOff, rotateRelay                                  bool
	clearPattern, clearCheck, enableFlag, disableFlag               bool
}

func buildIngressProposalPayload(f ingressProposalFlags) (string, map[string]any) {
	if id := strings.TrimSpace(f.deleteID); id != "" {
		return "ingress.delete", map[string]any{"sourceId": id}
	}
	isUpdate := strings.TrimSpace(f.updateID) != ""
	m := map[string]any{}
	if isUpdate {
		m["sourceId"] = strings.TrimSpace(f.updateID)
		if f.relayOn {
			m["relayEnabled"] = true
		} else if f.relayOff {
			m["relayEnabled"] = false
		}
		if f.rotateRelay {
			m["rotateRelayToken"] = true
		}
		if f.clearPattern {
			m["wakePattern"] = ""
		}
		if f.clearCheck {
			m["wakeCheckCmd"] = ""
		}
		if f.enableFlag {
			m["enabled"] = true
		} else if f.disableFlag {
			m["enabled"] = false
		}
	} else {
		m["id"] = strings.TrimSpace(f.id)
		m["name"] = strings.TrimSpace(f.name)
		m["defaultMode"] = strings.TrimSpace(f.mode)
		m["relayEnabled"] = f.relayOn
		m["enabled"] = !f.disableFlag
	}
	for k, v := range map[string]string{
		"name": f.name, "defaultMode": f.mode, "defaultProjectId": f.projectID,
		"defaultTopicId": f.topicID, "wakeFallbackMode": f.fallback,
	} {
		if v = strings.TrimSpace(v); v != "" {
			m[k] = v
		}
	}
	if !f.clearPattern {
		if v := strings.TrimSpace(f.pattern); v != "" {
			m["wakePattern"] = v
		}
	}
	if !f.clearCheck {
		if v := strings.TrimSpace(f.checkCmd); v != "" {
			m["wakeCheckCmd"] = v
		}
	}
	if ts := parseCommaTargets(f.targets, ""); len(ts) > 0 {
		m["defaultTargets"] = ts
	} else if !isUpdate {
		if v := strings.TrimSpace(f.fromAgent); v != "" && (strings.TrimSpace(f.mode) == "" || strings.EqualFold(strings.TrimSpace(f.mode), "wake")) {
			m["defaultTargets"] = []string{v}
		}
	}
	if f.hasMaxWakes {
		m["maxWakesPerHour"] = f.maxWakes
	}
	if f.hasCooldown {
		m["wakeCooldownSec"] = f.cooldownSec
	}
	if f.checkTimeout > 0 {
		m["wakeCheckTimeoutSec"] = f.checkTimeout
	}
	if isUpdate {
		return "ingress.update", m
	}
	return "ingress.create", m
}

func runIngressProposeCLI(args []string, defaultDB string, out io.Writer) error {
	fs := flag.NewFlagSet("ingress propose", flag.ContinueOnError)
	fs.SetOutput(out)
	apiFlag := fs.String("api", "", "Clowder API base URL")
	topicID := fs.String("topic-context", os.Getenv("CLOWDER_TOPIC_ID"), "Originating topic ID for approval card")
	fromAgent := fs.String("from", os.Getenv("CLOWDER_AGENT_ID"), "Proposing agent ID")
	id := fs.String("id", "", "New ingress source ID")
	updateID := fs.String("update", "", "Existing ingress source ID to update")
	deleteID := fs.String("delete", "", "Existing ingress source ID to delete")
	name := fs.String("name", "", "Display name")
	mode := fs.String("mode", "", "Default mode: wake | notify | record")
	projectID := fs.String("project", "", "Default project ID")
	defaultTopicID := fs.String("topic", "", "Default destination topic ID")
	targets := fs.String("targets", "", "Comma-separated default wake target agents")
	maxWakes := fs.Int("max-wakes", 0, "Max wakes per hour (-1 for unlimited)")
	relayOn := fs.Bool("relay", false, "Enable public relay webhook URL")
	relayOff := fs.Bool("no-relay", false, "Disable public relay webhook URL when updating")
	rotateRelay := fs.Bool("rotate-relay", false, "Rotate public relay webhook URL when updating")
	pattern := fs.String("pattern", "", "Optional regex/keyword match filter for wake mode")
	clearPattern := fs.Bool("clear-pattern", false, "Clear wake pattern when updating")
	cooldownSec := fs.Int("cooldown", -1, "Optional wake cooldown in seconds (0-86400)")
	checkCmd := fs.String("check", "", "Optional local pre-flight shell check script (exit 0 wakes, 1 skips)")
	clearCheck := fs.Bool("clear-check", false, "Clear wake check script when updating")
	checkTimeout := fs.Int("check-timeout", 0, "Check script timeout in seconds (1-300, default 30)")
	fallback := fs.String("fallback", "", "0-token fallback when wake condition does not match: record | notify")
	enableFlag := fs.Bool("enabled", false, "Enable ingress source")
	disableFlag := fs.Bool("disabled", false, "Disable ingress source")
	asJSON := fs.Bool("json", false, "Output JSON")

	reordered := reorderFlagsFirst(args, map[string]bool{
		"-api": true, "--api": true, "-topic-context": true, "--topic-context": true,
		"-from": true, "--from": true, "-id": true, "--id": true,
		"-update": true, "--update": true, "-delete": true, "--delete": true,
		"-name": true, "--name": true, "-mode": true, "--mode": true,
		"-project": true, "--project": true, "-topic": true, "--topic": true,
		"-targets": true, "--targets": true, "-max-wakes": true, "--max-wakes": true,
		"-pattern": true, "--pattern": true, "-cooldown": true, "--cooldown": true,
		"-check": true, "--check": true, "-check-timeout": true, "--check-timeout": true,
		"-fallback": true, "--fallback": true,
	}, map[string]bool{
		"-relay": true, "--relay": true, "-no-relay": true, "--no-relay": true,
		"-rotate-relay": true, "--rotate-relay": true,
		"-clear-pattern": true, "--clear-pattern": true,
		"-clear-check": true, "--clear-check": true,
		"-enabled": true, "--enabled": true, "-disabled": true, "--disabled": true,
		"-json": true, "--json": true,
	})
	if err := fs.Parse(reordered); err != nil {
		return err
	}
	visited := make(map[string]bool)
	fs.Visit(func(f *flag.Flag) { visited[f.Name] = true })

	apiBase := resolvePeerAPIURL(*apiFlag, defaultDB)
	if apiBase == "" || strings.TrimSpace(*topicID) == "" {
		return fmt.Errorf("missing CLOWDER_API_URL or CLOWDER_TOPIC_ID environment variables")
	}

	actionType, payloadMap := buildIngressProposalPayload(ingressProposalFlags{
		id: *id, updateID: *updateID, deleteID: *deleteID, name: *name, mode: *mode,
		projectID: *projectID, topicID: *defaultTopicID, targets: *targets,
		pattern: *pattern, checkCmd: *checkCmd, fallback: *fallback, fromAgent: *fromAgent,
		maxWakes: *maxWakes, cooldownSec: *cooldownSec, checkTimeout: *checkTimeout,
		hasMaxWakes: visited["max-wakes"], hasCooldown: visited["cooldown"],
		relayOn: *relayOn, relayOff: *relayOff, rotateRelay: *rotateRelay,
		clearPattern: *clearPattern, clearCheck: *clearCheck,
		enableFlag: *enableFlag, disableFlag: *disableFlag,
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
	fmt.Fprintf(out, "已提交外部事件源审批提案（id=%s, action=%s, status=pending）：%s（等待人类批准后生效）\n", created.ID, created.ActionType, created.Title)
	return nil
}
