package main

import (
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"strings"

	"github.com/meow-club/clowder-ai-air/internal/store"
)

func encodeIndentedJSON(out io.Writer, v any) error {
	enc := json.NewEncoder(out)
	enc.SetIndent("", "  ")
	return enc.Encode(v)
}
func runAgentCLI(args []string, defaultDB string, in io.Reader, out io.Writer) error {
	if len(args) == 0 || args[0] == "-h" || args[0] == "--help" || args[0] == "help" {
		printAgentUsage(out)
		return nil
	}
	switch args[0] {
	case "list", "ls":
		return runAgentProfileListCLI(args[1:], defaultDB, out)
	case "create", "update":
		return writeAgentCLI(args, defaultDB, in, out)
	case "rm", "remove", "delete", "del":
		return runAgentRemoveCLI(args[1:], defaultDB, out)
	case "profile", "profiles":
		return runAgentProfileCLI(args[1:], defaultDB, out)
	default:
		printAgentUsage(out)
		return fmt.Errorf("unknown agent subcommand %q (expected: list | create | update | rm | profile)", args[0])
	}
}
func printAgentUsage(w io.Writer) {
	fmt.Fprint(w, cliT(`用法:
  clowder agent list [--json]
  clowder agent create [--from <id|名称>] [--name <name>] [--display-name <text>] [--adapter <id>] [--model <m>] [--effort <e>] [--codex-service-tier inherit|default|priority] [--color <hex>] [--avatar <v>] [--account <id>] [--role <模板>] [--summary <text>] [--strengths <text>] [--cautions <text>] [--personality <text>] [--moments <text>] [--available=<bool>] [--custom-name=<bool>] [<json>|-]
  clowder agent update <id> [--name <name>] [--display-name <text>] [--adapter <id>] [--model <m>] [--effort <e>] [--codex-service-tier inherit|default|priority] [--color <hex>] [--avatar <v>] [--account <id>] [--available=<bool>] [--custom-name=<bool>] [<json>|-]
  clowder agent rm <id|名称>... [--reason <text>] [--api <url>] [--json]
  clowder agent profile list [--json]
  clowder agent profile set <id|名称> [--summary <text>] [--strengths <text>] [--cautions <text>] [--personality <text>] [--moments <text>] [--sources <a,b>] [--json]
  clowder agent profile clear <id|名称> [--expected-version <version>] [--as-agent] [--json]
  clowder agent profile history <id|名称> [--json]
  clowder agent profile restore <id|名称> --snapshot <version> --expected-version <version> [--field <summary|strengths|cautions|personality|moments>] [--as-agent] [--json]
`, `Usage:
  clowder agent list [--json]
  clowder agent create [--from <id|name>] [--name <name>] [--display-name <text>] [--adapter <id>] [--model <m>] [--effort <e>] [--codex-service-tier inherit|default|priority] [--color <hex>] [--avatar <v>] [--account <id>] [--role <template>] [--summary <text>] [--strengths <text>] [--cautions <text>] [--personality <text>] [--moments <text>] [--available=<bool>] [--custom-name=<bool>] [<json>|-]
  clowder agent update <id> [--name <name>] [--display-name <text>] [--adapter <id>] [--model <m>] [--effort <e>] [--codex-service-tier inherit|default|priority] [--color <hex>] [--avatar <v>] [--account <id>] [--available=<bool>] [--custom-name=<bool>] [<json>|-]
  clowder agent rm <id|name>... [--reason <text>] [--api <url>] [--json]
  clowder agent profile list [--json]
  clowder agent profile set <id|name> [--summary <text>] [--strengths <text>] [--cautions <text>] [--personality <text>] [--moments <text>] [--sources <a,b>] [--json]
  clowder agent profile clear <id|name> [--expected-version <version>] [--as-agent] [--json]
  clowder agent profile history <id|name> [--json]
  clowder agent profile restore <id|name> --snapshot <version> --expected-version <version> [--field <summary|strengths|cautions|personality|moments>] [--as-agent] [--json]
`))
}
func printAgentWriteUsage(w io.Writer, sub string) {
	if sub == "update" {
		fmt.Fprint(w, cliT(`用法:
  clowder agent update <id> [flags] [<json>|-]

参数:
  --name <name>                 成员名称
  --display-name <text>         成员展示名称
  --adapter <id>                CLI 适配器 ID（如 claude / codex / antigravity）
  --model <model>               模型 ID
  --effort <level>              思考强度（如 low / medium / high）
  --codex-service-tier <tier>   Codex 服务档位（inherit | default | priority）
  --color <hex>                 头像底色（十六进制）
  --avatar <value>              头像（URL / Data URL / 标识）
  --account <id>                绑定账号 ID
  --available[=<bool>]          是否可用
  --custom-name[=<bool>]        是否锁定自定义名称
  --api <url>                   猫咖服务 API 地址
  --json                        输出 JSON（默认已输出 JSON）

说明:
  也可通过位置参数传入 JSON 字符串，或传 "-" 从 stdin 读取；flags 会覆盖 JSON 中的同名字段。
  使用 "--" 终止参数解析。
`, `Usage:
  clowder agent update <id> [flags] [<json>|-]

Flags:
  --name <name>                 Agent name
  --display-name <text>         Agent display name
  --adapter <id>                CLI adapter ID (e.g. claude / codex / antigravity)
  --model <model>               Model ID
  --effort <level>              Reasoning effort (e.g. low / medium / high)
  --codex-service-tier <tier>   Codex service tier (inherit | default | priority)
  --color <hex>                 Avatar color (hex)
  --avatar <value>              Avatar (URL / data URL / identifier)
  --account <id>                Bound account ID
  --available[=<bool>]          Whether the agent is available
  --custom-name[=<bool>]        Whether custom name is pinned
  --api <url>                   Clowder API base URL
  --json                        Output JSON (default)

Notes:
  You can also pass a JSON payload as a positional argument or "-" to read from stdin; flags override JSON fields.
  Use "--" to end flag parsing.
`))
		return
	}
	fmt.Fprint(w, cliT(`用法:
  clowder agent create [flags] [<json>|-]

参数:
  --from <id|名称>              从已有成员克隆运行配置（adapter/model/effort/account/color）
  --name <name>                 成员名称（未传时自动从 --display-name 派生）
  --display-name <text>         成员展示名称
  --adapter <id>                CLI 适配器 ID（可用 clowder cli models 查询）
  --model <model>               模型 ID（可用 clowder cli models 查询）
  --effort <level>              思考强度（如 low / medium / high）
  --codex-service-tier <tier>   Codex 服务档位（inherit | default | priority）
  --color <hex>                 头像底色（十六进制，默认按适配器配色）
  --avatar <value>              头像（URL / Data URL / 标识）
  --account <id>                绑定账号 ID（可用 clowder accounts list 查询）
  --role <模板ID>               套用内置角色画像预设（如 general / pm / ...）
  --summary <text>              一句话定位（直接写入成员画像）
  --strengths <text>            擅长与定位（直接写入成员画像）
  --cautions <text>             注意点与边界（直接写入成员画像）
  --personality <text>          性格与口吻（直接写入成员画像）
  --moments <text>              相处片段与梗（直接写入成员画像）
  --available[=<bool>]          是否可用（默认 true）
  --custom-name[=<bool>]        是否锁定自定义名称（默认 true）
  --api <url>                   猫咖服务 API 地址
  --json                        输出 JSON（默认已输出 JSON）

说明:
  也可通过位置参数传入 JSON 字符串，或传 "-" 从 stdin 读取；flags 会覆盖 JSON 与 --from 克隆字段。
  使用 "--" 终止参数解析。
`, `Usage:
  clowder agent create [flags] [<json>|-]

Flags:
  --from <id|name>              Clone runtime config (adapter/model/effort/account/color) from an existing member
  --name <name>                 Agent name (derived from --display-name if omitted)
  --display-name <text>         Agent display name
  --adapter <id>                CLI adapter ID (run 'clowder cli models' to inspect)
  --model <model>               Model ID (run 'clowder cli models' to inspect)
  --effort <level>              Reasoning effort (e.g. low / medium / high)
  --codex-service-tier <tier>   Codex service tier (inherit | default | priority)
  --color <hex>                 Avatar color (hex; defaults to adapter theme color)
  --avatar <value>              Avatar (URL / data URL / identifier)
  --account <id>                Bound account ID (run 'clowder accounts list' to inspect)
  --role <template>             Seed profile from a built-in role preset (e.g. general / pm)
  --summary <text>              One-line summary for member profile
  --strengths <text>            Strengths for member profile
  --cautions <text>             Cautions/boundaries for member profile
  --personality <text>          Personality/tone for member profile
  --moments <text>              Shared moments for member profile
  --available[=<bool>]          Whether the agent is available (default true)
  --custom-name[=<bool>]        Whether custom name is pinned (default true)
  --api <url>                   Clowder API base URL
  --json                        Output JSON (default)

Notes:
  You can also pass a JSON payload as a positional argument or "-" to read from stdin; flags override JSON and --from fields.
  Use "--" to end flag parsing.
`))
}
func runAgentProfileCLI(args []string, defaultDB string, out io.Writer) error {
	if len(args) == 0 || args[0] == "-h" || args[0] == "--help" || args[0] == "help" {
		printAgentUsage(out)
		return nil
	}
	switch args[0] {
	case "list", "ls":
		return runAgentProfileListCLI(args[1:], defaultDB, out)
	case "set", "update":
		return runAgentProfileSetCLI(args[1:], defaultDB, out)
	case "clear":
		return runAgentProfileClearCLI(args[1:], defaultDB, out)
	case "history":
		return runAgentProfileHistoryCLI(args[1:], defaultDB, out)
	case "restore":
		return runAgentProfileRestoreCLI(args[1:], defaultDB, out)
	default:
		printAgentUsage(out)
		return fmt.Errorf("unknown agent profile subcommand %q (expected: list | set | clear | history | restore)", args[0])
	}
}
func resolveAgentIDByRef(base, ref string) (string, error) {
	ref = strings.TrimSpace(strings.TrimPrefix(ref, "@"))
	if ref == "" {
		return "", fmt.Errorf("missing agent id")
	}
	var resp struct {
		Agents []store.Agent `json:"agents"`
	}
	if err := companionDoJSON(http.MethodGet, base+"/api/v1/agents", nil, nil, &resp); err != nil {
		return "", err
	}
	for _, a := range resp.Agents {
		if strings.EqualFold(a.ID, ref) {
			return a.ID, nil
		}
	}
	for _, a := range resp.Agents {
		if strings.EqualFold(a.DisplayName, ref) || strings.EqualFold(a.Name, ref) {
			return a.ID, nil
		}
		for _, al := range a.Aliases {
			if strings.EqualFold(al, ref) {
				return a.ID, nil
			}
		}
	}
	return ref, nil
}
func runAgentRemoveCLI(args []string, defaultDB string, out io.Writer) error {
	fs := flag.NewFlagSet("agent rm", flag.ContinueOnError)
	fs.SetOutput(out)
	apiFlag := fs.String("api", "", "Clowder API base URL")
	topicID := fs.String("topic", os.Getenv("CLOWDER_TOPIC_ID"), "Topic ID for approval card")
	fromAgent := fs.String("from", os.Getenv("CLOWDER_AGENT_ID"), "Proposing agent ID")
	reason := fs.String("reason", "", "Reason shown on the delete approval card")
	propose := fs.Bool("propose", false, "Submit a human approval card instead of deleting directly")
	asJSON := fs.Bool("json", false, "Output JSON")
	reordered := reorderFlagsFirst(args, map[string]bool{
		"-api": true, "--api": true,
		"-topic": true, "--topic": true,
		"-from": true, "--from": true,
		"-reason": true, "--reason": true,
	}, map[string]bool{
		"-propose": true, "--propose": true,
		"-json": true, "--json": true, "-h": true, "--help": true,
	})
	if err := fs.Parse(reordered); err != nil {
		return err
	}
	targets := fs.Args()
	if len(targets) == 0 {
		return fmt.Errorf("usage: clowder agent rm <id|name>... [--reason <text>] [--api <url>] [--json]")
	}
	base := resolvePeerAPIURL(*apiFlag, defaultDB)
	if base == "" {
		return fmt.Errorf("missing CLOWDER_API_URL (and no running local clowder daemon found)")
	}
	var resp struct {
		Agents []store.Agent `json:"agents"`
	}
	if err := companionDoJSON(http.MethodGet, base+"/api/v1/agents", nil, nil, &resp); err != nil {
		return err
	}
	resolved, err := resolveAgentTargets(resp.Agents, targets)
	if err != nil {
		return err
	}

	tid := strings.TrimSpace(*topicID)
	aid := strings.TrimSpace(*fromAgent)
	if *propose || tid != "" || aid != "" {
		if tid == "" {
			return fmt.Errorf("%s", cliT(
				"成员上下文中删除成员必须走人类审批卡（缺少 CLOWDER_TOPIC_ID 或 --topic）",
				"deleting a member from an agent context requires a human approval card (missing CLOWDER_TOPIC_ID or --topic)",
			))
		}
		ids := make([]string, 0, len(resolved))
		for _, a := range resolved {
			ids = append(ids, a.ID)
		}
		payload := map[string]any{"agentIds": ids}
		if r := strings.TrimSpace(*reason); r != "" {
			payload["reason"] = r
		}
		created, err := postApprovalRequest(base, map[string]any{
			"topicId":     tid,
			"fromAgentId": aid,
			"kind":        store.ApprovalKindAction,
			"actionType":  "agent.delete",
			"payload":     payload,
		})
		if err != nil {
			return err
		}
		if *asJSON {
			return encodeIndentedJSON(out, map[string]any{
				"status":   "pending_approval",
				"approval": created,
				"targets":  resolved,
			})
		}
		fmt.Fprintf(out, cliT(
			"已提交删除成员审批卡（id=%s）：%s（已进入收件箱与当前话题，等待主人确认后执行，勿重复提交）\n",
			"Submitted member deletion approval card (id=%s): %s (awaiting human confirmation in inbox & current topic; do not resubmit)\n",
		), created.ID, created.Title)
		return nil
	}

	removed := make([]store.Agent, 0, len(resolved))
	for _, a := range resolved {
		if err := companionDoJSON(http.MethodDelete, base+"/api/v1/agents/"+url.PathEscape(a.ID), nil, nil, nil); err != nil {
			return fmt.Errorf("remove agent %q (%s) failed: %w", a.DisplayName, a.ID, err)
		}
		removed = append(removed, a)
	}
	if *asJSON {
		return encodeIndentedJSON(out, map[string]any{"removed": removed})
	}
	for _, a := range removed {
		label := a.DisplayName
		if label == "" {
			label = a.Name
		}
		fmt.Fprintf(out, cliT("已删除成员：%s (%s)\n", "Deleted agent: %s (%s)\n"), label, a.ID)
	}
	return nil
}
func resolveAgentTargets(agents []store.Agent, queries []string) ([]store.Agent, error) {
	seen := make(map[string]bool, len(queries))
	out := make([]store.Agent, 0, len(queries))
	for _, q := range queries {
		a, err := resolveAgentTargetStrict(agents, q)
		if err != nil {
			return nil, err
		}
		if seen[a.ID] {
			continue
		}
		seen[a.ID] = true
		out = append(out, a)
	}
	return out, nil
}
func resolveAgentTargetStrict(agents []store.Agent, raw string) (store.Agent, error) {
	q := strings.TrimSpace(strings.TrimPrefix(raw, "@"))
	if q == "" {
		return store.Agent{}, fmt.Errorf("agent selector is required")
	}
	for _, a := range agents {
		if a.ID == q {
			return a, nil
		}
	}
	var exact, fold []store.Agent
	for _, a := range agents {
		if a.DisplayName == q || a.Name == q || sliceContainsExact(a.Aliases, q) {
			exact = append(exact, a)
		} else if strings.EqualFold(a.ID, q) || strings.EqualFold(a.DisplayName, q) || strings.EqualFold(a.Name, q) || sliceContainsFold(a.Aliases, q) {
			fold = append(fold, a)
		}
	}
	if len(exact) == 1 {
		return exact[0], nil
	}
	if len(exact) > 1 {
		return store.Agent{}, ambiguousAgentError(q, exact)
	}
	if len(fold) == 1 {
		return fold[0], nil
	}
	if len(fold) > 1 {
		return store.Agent{}, ambiguousAgentError(q, fold)
	}
	return store.Agent{}, fmt.Errorf("agent %q not found", q)
}
func sliceContainsExact(list []string, target string) bool {
	for _, s := range list {
		if s == target {
			return true
		}
	}
	return false
}
func sliceContainsFold(list []string, target string) bool {
	for _, s := range list {
		if strings.EqualFold(s, target) {
			return true
		}
	}
	return false
}
func ambiguousAgentError(query string, matches []store.Agent) error {
	parts := make([]string, 0, len(matches))
	for _, a := range matches {
		parts = append(parts, fmt.Sprintf("%s (%s)", a.ID, a.DisplayName))
	}
	return fmt.Errorf("agent %q matches multiple agents: %s (specify agent ID)", query, strings.Join(parts, ", "))
}
func runAgentProfileListCLI(args []string, defaultDB string, out io.Writer) error {
	fs := flag.NewFlagSet("agent profile list", flag.ContinueOnError)
	fs.SetOutput(out)
	apiFlag := fs.String("api", "", "Clowder API base URL")
	asJSON := fs.Bool("json", false, "Output JSON")
	if err := fs.Parse(args); err != nil {
		return err
	}
	base := resolvePeerAPIURL(*apiFlag, defaultDB)
	var resp struct {
		Agents []store.Agent `json:"agents"`
	}
	if err := companionDoJSON(http.MethodGet, base+"/api/v1/agents", nil, nil, &resp); err != nil {
		return err
	}
	if *asJSON {
		return encodeIndentedJSON(out, resp.Agents)
	}
	if len(resp.Agents) == 0 {
		fmt.Fprintln(out, "（暂无成员）")
		return nil
	}
	for _, a := range resp.Agents {
		lock := "自动更新"
		if !a.Profile.AutoUpdate {
			lock = "已锁定"
		}
		spec := a.Adapter
		if a.Model != "" {
			spec += " × " + a.Model
		}
		fmt.Fprintf(out, "- %s (`%s`, %s · %s · v%d)\n", a.DisplayName, a.ID, spec, lock, a.Profile.Version)
		if !a.Profile.HasContent() {
			fmt.Fprintln(out, "  画像：（空）")
			continue
		}
		if a.Profile.Summary != "" {
			fmt.Fprintf(out, "  分工：%s\n", a.Profile.Summary)
		}
		if a.Profile.Strengths != "" {
			fmt.Fprintf(out, "  擅长：%s\n", a.Profile.Strengths)
		}
		if a.Profile.Cautions != "" {
			fmt.Fprintf(out, "  注意：%s\n", a.Profile.Cautions)
		}
		if a.Profile.Personality != "" {
			fmt.Fprintf(out, "  性格：%s\n", a.Profile.Personality)
		}
		if a.Profile.Moments != "" {
			fmt.Fprintf(out, "  相处：%s\n", strings.ReplaceAll(a.Profile.Moments, "\n", " / "))
		}
		if len(a.Profile.Sources) > 0 {
			fmt.Fprintf(out, "  依据：%s\n", strings.Join(a.Profile.Sources, "、"))
		}
	}
	return nil
}
func runAgentProfileSetCLI(args []string, defaultDB string, out io.Writer) error {
	fs := flag.NewFlagSet("agent profile set", flag.ContinueOnError)
	fs.SetOutput(out)
	apiFlag := fs.String("api", "", "Clowder API base URL")
	summary := fs.String("summary", "", "One-line role summary (<=40 chars)")
	strengths := fs.String("strengths", "", "Strengths in real collaboration (<=160 chars)")
	cautions := fs.String("cautions", "", "Weaknesses / cautions / anti-signals (<=160 chars)")
	personality := fs.String("personality", "", "Personality and speaking vibe (<=120 chars)")
	moments := fs.String("moments", "", "Shared moments / running jokes with the user (<=240 chars)")
	sourcesRaw := fs.String("sources", "", "Comma-separated source topic titles")
	expectedVersion := fs.Int64("expected-version", 0, "Optimistic-lock baseline profile version (omit to skip baseline check)")
	asAgent := fs.Bool("as-agent", false, "Force agent actor semantics (respects lock)")
	asJSON := fs.Bool("json", false, "Output JSON")
	var evidenceFlags stringSliceFlag
	fs.Var(&evidenceFlags, "evidence", `Source evidence in "topicId:messageId" form (repeatable)`)

	reordered := reorderFlagsFirst(args, map[string]bool{
		"-api": true, "--api": true,
		"-summary": true, "--summary": true,
		"-strengths": true, "--strengths": true,
		"-cautions": true, "--cautions": true,
		"-personality": true, "--personality": true,
		"-moments": true, "--moments": true,
		"-sources": true, "--sources": true,
		"-expected-version": true, "--expected-version": true,
		"-evidence": true, "--evidence": true,
	}, map[string]bool{
		"-as-agent": true, "--as-agent": true,
		"-json": true, "--json": true,
		"-h": true, "--help": true,
	})
	if err := fs.Parse(reordered); err != nil {
		return err
	}
	if fs.NArg() < 1 {
		return fmt.Errorf("missing agent id (usage: clowder agent profile set <id|名称> --summary \"...\" --strengths \"...\" --cautions \"...\" --personality \"...\" --moments \"...\")")
	}

	visited := map[string]bool{}
	fs.Visit(func(f *flag.Flag) {
		visited[f.Name] = true
	})
	if !visited["summary"] && !visited["strengths"] && !visited["cautions"] && !visited["personality"] && !visited["moments"] && !visited["sources"] {
		return fmt.Errorf("at least one of --summary / --strengths / --cautions / --personality / --moments / --sources is required")
	}

	base := resolvePeerAPIURL(*apiFlag, defaultDB)
	agentID, err := resolveAgentIDByRef(base, fs.Arg(0))
	if err != nil {
		return err
	}

	byAgent := *asAgent || strings.TrimSpace(os.Getenv("CLOWDER_AGENT_ID")) != ""
	patch := store.AgentProfilePatch{ByAgent: byAgent}
	if visited["expected-version"] {
		if *expectedVersion < 0 {
			return fmt.Errorf("--expected-version must be >= 0")
		}
		patch.ExpectedVersion = expectedVersion
	}
	if visited["summary"] {
		v := *summary
		patch.Summary = &v
	}
	if visited["strengths"] {
		v := *strengths
		patch.Strengths = &v
	}
	if visited["cautions"] {
		v := *cautions
		patch.Cautions = &v
	}
	if visited["personality"] {
		v := *personality
		patch.Personality = &v
	}
	if visited["moments"] {
		v := *moments
		patch.Moments = &v
	}
	if visited["sources"] {
		var srcs []string
		for _, p := range strings.Split(*sourcesRaw, ",") {
			if p = strings.TrimSpace(p); p != "" {
				srcs = append(srcs, p)
			}
		}
		if srcs == nil {
			srcs = []string{}
		}
		patch.Sources = &srcs
	}
	if byAgent {
		current, err := fetchAgentByID(base, agentID)
		if err != nil {
			return err
		}
		baseVersion := current.Profile.Version
		if patch.ExpectedVersion != nil {
			baseVersion = *patch.ExpectedVersion
		}
		var sources []string
		if patch.Sources != nil {
			sources = *patch.Sources
		}
		var fields []struct {
			name string
			val  *string
		}
		for _, f := range []struct {
			name string
			val  *string
		}{
			{"summary", patch.Summary}, {"strengths", patch.Strengths}, {"cautions", patch.Cautions},
			{"personality", patch.Personality}, {"moments", patch.Moments},
		} {
			if f.val != nil {
				fields = append(fields, f)
			}
		}
		if len(fields) == 0 {
			return fmt.Errorf("Agent 更新画像至少需要指定一个可进化字段")
		}
		for _, f := range fields {
			created, err := submitEvolutionDraft(base, evolutionDraft{
				TargetType: "profile", TargetID: agentID, Field: f.name, AfterText: *f.val,
				BaseVersion: baseVersion, Sources: sources, Evidences: evidenceFlags,
			}, out, *asJSON)
			if err != nil {
				return err
			}
			if v := approvedAfterVersion(created); v > 0 {
				baseVersion = v
			}
		}
		return nil
	}

	headers := map[string]string{}
	var updated store.Agent
	endpoint := base + "/api/v1/agents/" + url.PathEscape(agentID) + "/profile"
	if err := companionDoJSON(http.MethodPatch, endpoint, patch, headers, &updated); err != nil {
		return err
	}
	if *asJSON {
		return encodeIndentedJSON(out, updated)
	}
	fmt.Fprintf(out, "已更新 %s（%s）的猫猫画像\n", updated.DisplayName, updated.ID)
	return nil
}
func runAgentProfileClearCLI(args []string, defaultDB string, out io.Writer) error {
	fs := flag.NewFlagSet("agent profile clear", flag.ContinueOnError)
	fs.SetOutput(out)
	apiFlag := fs.String("api", "", "Clowder API base URL")
	expectedVersion := fs.Int64("expected-version", 0, "Optimistic-lock baseline profile version (omit to skip baseline check)")
	asAgent := fs.Bool("as-agent", false, "Force agent actor semantics (respects lock)")
	asJSON := fs.Bool("json", false, "Output JSON")
	var evidenceFlags stringSliceFlag
	fs.Var(&evidenceFlags, "evidence", `Source evidence in "topicId:messageId" form (repeatable)`)
	reordered := reorderFlagsFirst(args, map[string]bool{
		"-api": true, "--api": true,
		"-expected-version": true, "--expected-version": true,
		"-evidence": true, "--evidence": true,
	}, map[string]bool{
		"-as-agent": true, "--as-agent": true,
		"-json": true, "--json": true,
		"-h": true, "--help": true,
	})
	if err := fs.Parse(reordered); err != nil {
		return err
	}
	if fs.NArg() < 1 {
		return fmt.Errorf("missing agent id (usage: clowder agent profile clear <id|名称>)")
	}
	visited := map[string]bool{}
	fs.Visit(func(f *flag.Flag) { visited[f.Name] = true })

	base := resolvePeerAPIURL(*apiFlag, defaultDB)
	agentID, err := resolveAgentIDByRef(base, fs.Arg(0))
	if err != nil {
		return err
	}
	byAgent := *asAgent || strings.TrimSpace(os.Getenv("CLOWDER_AGENT_ID")) != ""
	if byAgent {
		current, err := fetchAgentByID(base, agentID)
		if err != nil {
			return err
		}
		baseVersion := current.Profile.Version
		if visited["expected-version"] {
			baseVersion = *expectedVersion
		}
		var fields []struct {
			name string
			val  string
		}
		for _, f := range []struct {
			name string
			val  string
		}{
			{"summary", current.Profile.Summary}, {"strengths", current.Profile.Strengths},
			{"cautions", current.Profile.Cautions}, {"personality", current.Profile.Personality},
			{"moments", current.Profile.Moments},
		} {
			if strings.TrimSpace(f.val) != "" {
				fields = append(fields, f)
			}
		}
		if len(fields) == 0 {
			fmt.Fprintf(out, "%s 的猫猫画像已为空\n", current.DisplayName)
			return nil
		}
		for _, f := range fields {
			created, err := submitEvolutionDraft(base, evolutionDraft{
				TargetType: "profile", TargetID: agentID, Field: f.name, AfterText: "",
				BaseVersion: baseVersion, Evidences: evidenceFlags,
			}, out, *asJSON)
			if err != nil {
				return err
			}
			if v := approvedAfterVersion(created); v > 0 {
				baseVersion = v
			}
		}
		return nil
	}
	headers := map[string]string{}
	patch := store.AgentProfilePatch{Clear: true, ByAgent: byAgent}
	if visited["expected-version"] {
		if *expectedVersion < 0 {
			return fmt.Errorf("--expected-version must be >= 0")
		}
		patch.ExpectedVersion = expectedVersion
	}
	var updated store.Agent
	endpoint := base + "/api/v1/agents/" + url.PathEscape(agentID) + "/profile"
	if err := companionDoJSON(http.MethodPatch, endpoint, patch, headers, &updated); err != nil {
		return err
	}
	if *asJSON {
		return encodeIndentedJSON(out, updated)
	}
	fmt.Fprintf(out, "已清空 %s（%s）的猫猫画像\n", updated.DisplayName, updated.ID)
	return nil
}
func runAgentProfileHistoryCLI(args []string, defaultDB string, out io.Writer) error {
	fs := flag.NewFlagSet("agent profile history", flag.ContinueOnError)
	fs.SetOutput(out)
	apiFlag := fs.String("api", "", "Clowder API base URL")
	asJSON := fs.Bool("json", false, "Output JSON")
	reordered := reorderFlagsFirst(args, map[string]bool{
		"-api": true, "--api": true,
	}, map[string]bool{
		"-json": true, "--json": true,
		"-h": true, "--help": true,
	})
	if err := fs.Parse(reordered); err != nil {
		return err
	}
	if fs.NArg() < 1 {
		return fmt.Errorf("missing agent id (usage: clowder agent profile history <id|名称>)")
	}
	base := resolvePeerAPIURL(*apiFlag, defaultDB)
	agentID, err := resolveAgentIDByRef(base, fs.Arg(0))
	if err != nil {
		return err
	}
	var view store.ProfileHistoryView
	endpoint := base + "/api/v1/agents/" + url.PathEscape(agentID) + "/profile/history"
	if err := companionDoJSON(http.MethodGet, endpoint, nil, nil, &view); err != nil {
		return err
	}
	if *asJSON {
		return encodeIndentedJSON(out, view)
	}
	fmt.Fprintf(out, "当前版本 v%d（共 %d 条历史）\n", view.Version, len(view.History))
	for _, s := range view.History {
		fmt.Fprintf(out, "- v%d · %s · %s\n", s.Version, s.SavedAt, s.Reason)
	}
	return nil
}
func runAgentProfileRestoreCLI(args []string, defaultDB string, out io.Writer) error {
	fs := flag.NewFlagSet("agent profile restore", flag.ContinueOnError)
	fs.SetOutput(out)
	apiFlag := fs.String("api", "", "Clowder API base URL")
	snapshot := fs.Int64("snapshot", 0, "History snapshot version to restore")
	expected := fs.Int64("expected-version", 0, "Current profile version launch baseline")
	field := fs.String("field", "", "Single field to restore (empty restores all)")
	reason := fs.String("reason", "", "Optional audit reason")
	asAgent := fs.Bool("as-agent", false, "Force agent actor semantics (respects lock)")
	asJSON := fs.Bool("json", false, "Output JSON")
	reordered := reorderFlagsFirst(args,
		flagPairSet("api", "snapshot", "expected-version", "field", "reason"),
		flagPairSet("as-agent", "json", "h", "help"))
	if err := fs.Parse(reordered); err != nil {
		return err
	}
	if fs.NArg() < 1 {
		return fmt.Errorf("missing agent id (usage: clowder agent profile restore <id|名称> --snapshot <v> --expected-version <v>)")
	}
	visited := map[string]bool{}
	fs.Visit(func(f *flag.Flag) { visited[f.Name] = true })
	if !visited["snapshot"] || *snapshot < 0 || !visited["expected-version"] || *expected <= 0 {
		return fmt.Errorf("--snapshot must be >= 0 and --expected-version must be positive; both are required")
	}
	base := resolvePeerAPIURL(*apiFlag, defaultDB)
	agentID, err := resolveAgentIDByRef(base, fs.Arg(0))
	if err != nil {
		return err
	}
	byAgent := *asAgent || strings.TrimSpace(os.Getenv("CLOWDER_AGENT_ID")) != ""
	headers := map[string]string{}
	if byAgent {
		headers["X-Clowder-Actor"] = "agent"
	}
	snapVersion := *snapshot
	req := store.ProfileRestoreRequest{
		SnapshotVersion: &snapVersion,
		ExpectedVersion: *expected,
		Field:           *field,
		Reason:          *reason,
		ByAgent:         byAgent,
	}
	var updated store.Agent
	endpoint := base + "/api/v1/agents/" + url.PathEscape(agentID) + "/profile/restore"
	if err := companionDoJSON(http.MethodPost, endpoint, req, headers, &updated); err != nil {
		return err
	}
	if *asJSON {
		return encodeIndentedJSON(out, updated)
	}
	fmt.Fprintf(out, "已从 v%d 恢复 %s（%s）的猫猫画像，当前版本 v%d\n", *snapshot, updated.DisplayName, updated.ID, updated.Profile.Version)
	return nil
}
func flagPairSet(names ...string) map[string]bool {
	m := make(map[string]bool, len(names)*2)
	for _, name := range names {
		m["-"+name], m["--"+name] = true, true
	}
	return m
}
