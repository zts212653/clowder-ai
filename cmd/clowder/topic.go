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
	"unicode/utf8"

	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func runTopicCLI(args []string, defaultDB string, stdin io.Reader, out io.Writer) error {
	if len(args) == 0 || args[0] == "-h" || args[0] == "--help" || args[0] == "help" {
		printTopicUsage(out)
		return nil
	}
	sub := args[0]
	rest := args[1:]
	switch sub {
	case "spawn", "fork", "new":
		return runTopicSpawnCLI(rest, defaultDB, stdin, out)
	case "relations", "rel", "children", "ls":
		return runTopicRelationsCLI(rest, defaultDB, out)
	case "detach":
		return runTopicDetachCLI(rest, defaultDB, out)
	case "title", "rename":
		return runTopicTitleCLI(rest, defaultDB, out)
	case "goal", "endless-goal":
		return runTopicGoalCLI(rest, defaultDB, stdin, out)
	case "projects", "project", "move", "mv":
		return runTopicProjectsCLI(rest, defaultDB, out)
	case "archive":
		return runTopicArchiveCLI(rest, defaultDB, out, true)
	case "unarchive", "restore":
		return runTopicArchiveCLI(rest, defaultDB, out, false)
	case "wake", "alarm":
		return runTopicWakeCLI(rest, defaultDB, stdin, out)
	default:
		printTopicUsage(out)
		return fmt.Errorf("unknown topic subcommand %q (expected: spawn | relations | detach | title | goal | projects | archive | unarchive | wake)", sub)
	}
}

func printTopicUsage(w io.Writer) {
	fmt.Fprint(w, `usage:
  clowder topic spawn <title> [--project <id|name|path>] [--standalone] [--to <agentIds>] [--then <agentId>] [--lead <agentId>] [--prompt <text|->] [--source-topic <id>] [--json]
    defaults to a child subtopic for splitting current work; pass --standalone (with --project if needed) when the user asks for a new topic / new session / another session
    --prompt - reads a non-empty UTF-8 prompt from stdin
  clowder topic relations [--topic <id>] [--json]
  clowder topic detach [--topic <id>] [--parent <id>] [--json]
  clowder topic title <title> [--topic <id>] [--from <agentId>] [--json]
  clowder topic goal <text|-> [--topic <id>] [--from <agentId>] [--json]
  clowder topic projects [<id|name|path>...] [--project <id|name|path>] [--clear] [--topic <id>] [--json]
  clowder topic archive [--topic <id>] [--subtree] [--force] [--from <agentId>] [--json]
  clowder topic unarchive [--topic <id>] [--from <agentId>] [--json]
  clowder topic wake --in <duration>|--at <HH:MM|RFC3339> [--to <agentId>] [--topic <id>] [--json] <prompt|->
  clowder topic wake [--status|--clear] [--topic <id>] [--json]
`)
}

type multiStringFlag []string

func (m *multiStringFlag) String() string { return strings.Join(*m, ",") }
func (m *multiStringFlag) Set(v string) error {
	for _, p := range strings.Split(v, ",") {
		p = strings.TrimSpace(p)
		if p != "" {
			*m = append(*m, p)
		}
	}
	return nil
}

func runTopicSpawnCLI(args []string, defaultDB string, stdin io.Reader, out io.Writer) error {
	fs := flag.NewFlagSet("topic spawn", flag.ContinueOnError)
	fs.SetOutput(out)
	apiFlag := fs.String("api", "", "Clowder API base URL")
	envTopicID := strings.TrimSpace(os.Getenv("CLOWDER_TOPIC_ID"))
	sourceTopic := fs.String("source-topic", envTopicID, "Source topic ID")
	sourceMsg := fs.String("source-message", os.Getenv("CLOWDER_MESSAGE_ID"), "Optional source message ID")
	var projects, targets multiStringFlag
	fs.Var(&projects, "project", "Target project ID, name, or directory path (repeatable or comma-separated; pass explicitly with --standalone to attach a project)")
	standalone := fs.Bool("standalone", false, "Open an independent topic (use when the user asks for a new topic, new session, or another session; does not inherit projects, lineage, or lead—pass --project as needed; default creates a child subtopic for splitting current work)")
	fs.Var(&targets, "to", "Agent ID(s) to wake in the spawned topic")
	thenFlag := fs.String("then", "", "After the spawned topic settles, report back to source topic and wake <agentId>")
	leadFlag := fs.String("lead", "", "Optional lead agent ID for the new topic")
	prompt := fs.String("prompt", "", "Initial prompt (use - to read UTF-8 from stdin)")
	asJSON := fs.Bool("json", false, "Output JSON")

	reordered := reorderFlagsFirst(args, map[string]bool{
		"-api": true, "--api": true, "-source-topic": true, "--source-topic": true,
		"-source-message": true, "--source-message": true, "-project": true, "--project": true,
		"-to": true, "--to": true, "-then": true, "--then": true, "-lead": true, "--lead": true, "-prompt": true, "--prompt": true,
	}, map[string]bool{"-standalone": true, "--standalone": true, "-json": true, "--json": true, "-h": true, "--help": true})
	if err := fs.Parse(reordered); err != nil {
		return err
	}
	title := strings.TrimSpace(strings.Join(fs.Args(), " "))
	if title == "" {
		return fmt.Errorf("missing topic title (usage: clowder topic spawn \"标题\" [--project <项目>] [--standalone] [--to <id>] [--prompt \"...\"])")
	}
	srcID := strings.TrimSpace(*sourceTopic)
	if srcID == "" {
		return fmt.Errorf("missing source topic ID (set CLOWDER_TOPIC_ID or pass --source-topic <id>)")
	}
	var sourceMsgExplicit, promptExplicit bool
	fs.Visit(func(f *flag.Flag) {
		switch f.Name {
		case "prompt":
			promptExplicit = true
		case "source-message":
			sourceMsgExplicit = true
		}
	})
	if *prompt == "-" {
		if stdin == nil {
			return fmt.Errorf("--prompt - requires stdin")
		}
		raw, err := io.ReadAll(io.LimitReader(stdin, store.MaxContentBytes+1))
		if err != nil {
			return fmt.Errorf("read --prompt: %w", err)
		}
		*prompt = string(raw)
	}
	if err := store.CheckMaxBytes("prompt", *prompt, store.MaxContentBytes); err != nil {
		return err
	}
	if !utf8.ValidString(*prompt) {
		return fmt.Errorf("--prompt must be valid UTF-8")
	}
	if promptExplicit && strings.TrimSpace(*prompt) == "" {
		return fmt.Errorf("--prompt must not be blank")
	}
	srcMsgID := strings.TrimSpace(*sourceMsg)
	if !sourceMsgExplicit && envTopicID != "" && srcID != envTopicID {
		// Avoid attaching CLOWDER_MESSAGE_ID from the caller's own topic when --source-topic targets another topic.
		srcMsgID = ""
	}
	apiURL := resolvePeerAPIURL(*apiFlag, defaultDB)
	if apiURL == "" {
		return fmt.Errorf("missing CLOWDER_API_URL (and no running local clowder daemon found)")
	}

	agentID := strings.TrimSpace(os.Getenv("CLOWDER_AGENT_ID"))
	payload := engine.SpawnSubtopicRequest{
		SourceTopicID: srcID, SourceMessageID: srcMsgID,
		Title: title, ProjectIDs: []string(projects), Standalone: *standalone,
		Targets: []string(targets), ThenNotify: strings.TrimSpace(*thenFlag), Prompt: strings.TrimSpace(*prompt),
		FromAgent: agentID != "", FromAgentID: agentID,
	}
	if lead := strings.TrimSpace(*leadFlag); lead != "" {
		payload.LeadAgentID = &lead
	}
	return postTopicSpawn(apiURL, srcID, payload, *asJSON, out)
}

func postTopicSpawn(apiURL, srcID string, payload engine.SpawnSubtopicRequest, asJSON bool, out io.Writer) error {
	raw, _ := json.Marshal(payload)
	resp, err := (&http.Client{Timeout: 15 * time.Second}).Post(apiURL+"/api/v1/topics/"+url.PathEscape(srcID)+"/spawn", "application/json", bytes.NewReader(raw))
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(resp.Body)
	if resp.StatusCode >= 300 {
		return fmt.Errorf("spawn topic failed (%d): %s", resp.StatusCode, strings.TrimSpace(string(body)))
	}
	if asJSON {
		_, err = fmt.Fprintln(out, strings.TrimSpace(string(body)))
		return err
	}
	var res engine.SpawnSubtopicResult
	if err := json.Unmarshal(body, &res); err != nil {
		return err
	}
	if res.Topic.IsSubtopic {
		fmt.Fprintf(out, "已创建子话题：「%s」 (id: %s)\n", res.Topic.Title, res.Topic.ID)
	} else {
		fmt.Fprintf(out, "已创建新话题：「%s」 (id: %s)\n", res.Topic.Title, res.Topic.ID)
	}
	if len(res.Topic.Projects) > 0 {
		names := make([]string, 0, len(res.Topic.Projects))
		for _, p := range res.Topic.Projects {
			names = append(names, p.Name)
		}
		fmt.Fprintf(out, "项目：%s\n", strings.Join(names, ", "))
	}
	if len(res.WokeTargets) > 0 {
		fmt.Fprintf(out, "已唤醒：%s\n", strings.Join(res.WokeTargets, ", "))
	}
	if res.Topic.ReturnAgentID != "" {
		fmt.Fprintf(out, "收口回传：完成后将回报源话题并唤醒 %s\n", res.Topic.ReturnAgentID)
	}
	return nil
}

func runTopicRelationsCLI(args []string, defaultDB string, out io.Writer) error {
	fs := flag.NewFlagSet("topic relations", flag.ContinueOnError)
	fs.SetOutput(out)
	apiFlag := fs.String("api", "", "Clowder API base URL")
	topicFlag := fs.String("topic", os.Getenv("CLOWDER_TOPIC_ID"), "Topic ID")
	asJSON := fs.Bool("json", false, "Output JSON")

	reordered := reorderFlagsFirst(args, map[string]bool{
		"-api": true, "--api": true,
		"-topic": true, "--topic": true,
	}, map[string]bool{
		"-json": true, "--json": true,
		"-h": true, "--help": true,
	})
	if err := fs.Parse(reordered); err != nil {
		return err
	}
	topicID := strings.TrimSpace(*topicFlag)
	if topicID == "" && fs.NArg() > 0 {
		topicID = strings.TrimSpace(fs.Arg(0))
	}
	if topicID == "" {
		return fmt.Errorf("missing topic ID (set CLOWDER_TOPIC_ID or pass --topic <id>)")
	}
	apiURL := resolvePeerAPIURL(*apiFlag, defaultDB)
	if apiURL == "" {
		return fmt.Errorf("missing CLOWDER_API_URL (and no running local clowder daemon found)")
	}
	endpoint := apiURL + "/api/v1/topics/" + url.PathEscape(topicID) + "/relations"
	client := &http.Client{Timeout: 10 * time.Second}
	resp, err := client.Get(endpoint)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(resp.Body)
	if resp.StatusCode >= 300 {
		return fmt.Errorf("list relations failed (%d): %s", resp.StatusCode, strings.TrimSpace(string(body)))
	}
	if *asJSON {
		_, err = fmt.Fprintln(out, strings.TrimSpace(string(body)))
		return err
	}
	var res struct {
		Relations []store.TopicRelation `json:"relations"`
	}
	if err := json.Unmarshal(body, &res); err != nil {
		return err
	}
	if len(res.Relations) == 0 {
		fmt.Fprintln(out, "暂无关联话题。")
		return nil
	}
	for _, rel := range res.Relations {
		fmt.Fprintf(out, "[%s] %s (%s, %s)\n", rel.Role, rel.Topic.Title, rel.Topic.ID, rel.Topic.Status)
	}
	return nil
}

func runTopicDetachCLI(args []string, defaultDB string, out io.Writer) error {
	fs := flag.NewFlagSet("topic detach", flag.ContinueOnError)
	fs.SetOutput(out)
	apiFlag := fs.String("api", "", "Clowder API base URL")
	topicFlag := fs.String("topic", os.Getenv("CLOWDER_TOPIC_ID"), "Topic ID")
	parentFlag := fs.String("parent", "", "Optional new parent topic ID (empty to detach into standalone topic)")
	asJSON := fs.Bool("json", false, "Output JSON")

	reordered := reorderFlagsFirst(args, map[string]bool{
		"-api": true, "--api": true,
		"-topic": true, "--topic": true,
		"-parent": true, "--parent": true,
	}, map[string]bool{"-json": true, "--json": true, "-h": true, "--help": true})
	if err := fs.Parse(reordered); err != nil {
		return err
	}
	topicID := strings.TrimSpace(*topicFlag)
	if topicID == "" && fs.NArg() > 0 {
		topicID = strings.TrimSpace(fs.Arg(0))
	}
	if topicID == "" {
		return fmt.Errorf("missing topic ID (set CLOWDER_TOPIC_ID or pass --topic <id>)")
	}
	apiURL := resolvePeerAPIURL(*apiFlag, defaultDB)
	if apiURL == "" {
		return fmt.Errorf("missing CLOWDER_API_URL (and no running local clowder daemon found)")
	}
	body, err := putTopicSubresource(apiURL, topicID, "parent", "topic detach", map[string]any{"parentTopicId": strings.TrimSpace(*parentFlag)})
	if err != nil {
		return err
	}
	if *asJSON {
		_, err = fmt.Fprintln(out, strings.TrimSpace(string(body)))
		return err
	}
	var updated store.Topic
	if err := json.Unmarshal(body, &updated); err != nil {
		return err
	}
	if updated.SourceTopicID == "" {
		fmt.Fprintf(out, "已将「%s」脱离为独立话题。\n", updated.Title)
	} else {
		fmt.Fprintf(out, "已将「%s」挂载到上级话题 %s 下。\n", updated.Title, updated.SourceTopicID)
	}
	return nil
}

func runTopicTitleCLI(args []string, defaultDB string, out io.Writer) error {
	fs := flag.NewFlagSet("topic title", flag.ContinueOnError)
	fs.SetOutput(out)
	apiFlag := fs.String("api", "", "Clowder API base URL")
	topicFlag := fs.String("topic", os.Getenv("CLOWDER_TOPIC_ID"), "Topic ID")
	fromFlag := fs.String("from", os.Getenv("CLOWDER_AGENT_ID"), "Sender agent ID (empty for manual rename)")
	asJSON := fs.Bool("json", false, "Output JSON")

	reordered := reorderFlagsFirst(args, map[string]bool{
		"-api": true, "--api": true,
		"-topic": true, "--topic": true,
		"-from": true, "--from": true,
	}, map[string]bool{
		"-json": true, "--json": true,
		"-h": true, "--help": true,
	})
	if err := fs.Parse(reordered); err != nil {
		return err
	}
	title := strings.TrimSpace(strings.Join(fs.Args(), " "))
	if title == "" {
		return fmt.Errorf("missing title (usage: clowder topic title \"简短准确标题\" [--topic <id>])")
	}
	topicID := strings.TrimSpace(*topicFlag)
	if topicID == "" {
		return fmt.Errorf("missing topic ID (set CLOWDER_TOPIC_ID or pass --topic <id>)")
	}
	apiURL := resolvePeerAPIURL(*apiFlag, defaultDB)
	if apiURL == "" {
		return fmt.Errorf("missing CLOWDER_API_URL (and no running local clowder daemon found)")
	}

	body, err := putTopicSubresource(apiURL, topicID, "title", "topic title", map[string]any{
		"title":       title,
		"fromAgentId": strings.TrimSpace(*fromFlag),
	})
	if err != nil {
		return err
	}
	if *asJSON {
		_, err = fmt.Fprintln(out, strings.TrimSpace(string(body)))
		return err
	}
	var res struct {
		Topic   store.Topic `json:"topic"`
		Applied bool        `json:"applied"`
	}
	if err := json.Unmarshal(body, &res); err != nil {
		return err
	}
	if res.Applied {
		fmt.Fprintf(out, "已更新话题标题：「%s」\n", res.Topic.Title)
	} else if res.Topic.TitleSource == store.TitleSourceManual {
		fmt.Fprintf(out, "话题标题已由人类手动设定，未覆盖（当前：「%s」）\n", res.Topic.Title)
	} else {
		fmt.Fprintf(out, "话题标题未变化：「%s」\n", res.Topic.Title)
	}
	return nil
}

func runTopicGoalCLI(args []string, defaultDB string, stdin io.Reader, out io.Writer) error {
	fs := flag.NewFlagSet("topic goal", flag.ContinueOnError)
	fs.SetOutput(out)
	apiFlag := fs.String("api", "", "Clowder API base URL")
	topicFlag := fs.String("topic", os.Getenv("CLOWDER_TOPIC_ID"), "Topic ID")
	fromFlag := fs.String("from", os.Getenv("CLOWDER_AGENT_ID"), "Sender agent ID (empty for manual update)")
	asJSON := fs.Bool("json", false, "Output JSON")

	reordered := reorderFlagsFirst(args, map[string]bool{
		"-api": true, "--api": true,
		"-topic": true, "--topic": true,
		"-from": true, "--from": true,
	}, map[string]bool{
		"-json": true, "--json": true,
		"-h": true, "--help": true,
	})
	if err := fs.Parse(reordered); err != nil {
		return err
	}
	rest := fs.Args()
	var goal string
	if len(rest) == 1 && rest[0] == "-" {
		if stdin == nil {
			stdin = os.Stdin
		}
		b, err := io.ReadAll(io.LimitReader(stdin, 64*1024))
		if err != nil {
			return fmt.Errorf("read goal from stdin: %w", err)
		}
		goal = string(b)
	} else {
		goal = strings.Join(rest, " ")
	}
	goal = strings.TrimSpace(goal)
	if goal == "" {
		return fmt.Errorf("missing goal text (usage: clowder topic goal \"目标文本\" [--topic <id>])")
	}
	topicID := strings.TrimSpace(*topicFlag)
	if topicID == "" {
		return fmt.Errorf("missing topic ID (set CLOWDER_TOPIC_ID or pass --topic <id>)")
	}
	apiURL := resolvePeerAPIURL(*apiFlag, defaultDB)
	if apiURL == "" {
		return fmt.Errorf("missing CLOWDER_API_URL (and no running local clowder daemon found)")
	}

	body, err := putTopicSubresource(apiURL, topicID, "endless-goal", "topic goal", map[string]any{
		"goal":        goal,
		"fromAgentId": strings.TrimSpace(*fromFlag),
	})
	if err != nil {
		return err
	}
	if *asJSON {
		_, err = fmt.Fprintln(out, strings.TrimSpace(string(body)))
		return err
	}
	var res struct {
		Topic   store.Topic `json:"topic"`
		Applied bool        `json:"applied"`
	}
	if err := json.Unmarshal(body, &res); err != nil {
		return err
	}
	if res.Applied {
		fmt.Fprintln(out, "已设定本话题无穷模式目标（已对 Agent 锁定为只读）。")
	} else {
		fmt.Fprintln(out, "本话题无穷模式目标已锁定且对 Agent 只读，未覆盖。")
	}
	return nil
}

func runTopicProjectsCLI(args []string, defaultDB string, out io.Writer) error {
	fs := flag.NewFlagSet("topic projects", flag.ContinueOnError)
	fs.SetOutput(out)
	apiFlag := fs.String("api", "", "Clowder API base URL")
	topicFlag := fs.String("topic", os.Getenv("CLOWDER_TOPIC_ID"), "Topic ID")
	var projectsFlag []string
	fs.Func("project", "Project ID, name, or directory path (repeatable or comma-separated; first is primary)", func(v string) error {
		for _, p := range strings.Split(v, ",") {
			projectsFlag = append(projectsFlag, strings.TrimSpace(p))
		}
		return nil
	})
	clearFlag := fs.Bool("clear", false, "Unbind all projects from the topic")
	asJSON := fs.Bool("json", false, "Output JSON")

	reordered := reorderFlagsFirst(args,
		flagPairSet("api", "topic", "project"),
		flagPairSet("clear", "json", "h", "help"),
	)
	if err := fs.Parse(reordered); err != nil {
		return err
	}
	posArgs := fs.Args()
	if *clearFlag && (len(projectsFlag) > 0 || len(posArgs) > 0) {
		return fmt.Errorf("--clear cannot be combined with project selectors")
	}
	if len(projectsFlag) > 0 && len(posArgs) > 0 {
		return fmt.Errorf("cannot combine --project with positional arguments (use --topic <id> to specify the topic)")
	}
	selectors := projectsFlag
	if len(posArgs) > 0 {
		selectors = posArgs
	}
	if !*clearFlag && len(selectors) == 0 {
		return fmt.Errorf("missing project selector (usage: clowder topic projects <id|name|path>... [--topic <id>] [--json], or --clear to unbind all projects)")
	}
	topicID := strings.TrimSpace(*topicFlag)
	if topicID == "" {
		return fmt.Errorf("missing topic ID (set CLOWDER_TOPIC_ID or pass --topic <id>)")
	}
	apiURL := resolvePeerAPIURL(*apiFlag, defaultDB)
	if apiURL == "" {
		return fmt.Errorf("missing CLOWDER_API_URL (and no running local clowder daemon found)")
	}

	projectIDs := []string{}
	if !*clearFlag {
		registered, _, err := fetchProjectsFromAPI(apiURL)
		if err != nil {
			return err
		}
		resolved, err := resolveProjectTargets(registered, selectors)
		if err != nil {
			return err
		}
		projectIDs = make([]string, 0, len(resolved))
		for _, p := range resolved {
			projectIDs = append(projectIDs, p.ID)
		}
	}

	body, err := putTopicSubresource(apiURL, topicID, "projects", "topic projects", map[string]any{"projectIds": projectIDs})
	if err != nil {
		return err
	}
	if *asJSON {
		_, err = fmt.Fprintln(out, strings.TrimSpace(string(body)))
		return err
	}
	var updated store.Topic
	if err := json.Unmarshal(body, &updated); err != nil {
		return err
	}
	if len(updated.Projects) == 0 {
		fmt.Fprintf(out, "已清空话题「%s」的关联项目。\n", updated.Title)
		return nil
	}
	names := make([]string, 0, len(updated.Projects))
	for _, p := range updated.Projects {
		names = append(names, p.Name)
	}
	fmt.Fprintf(out, "已更新话题「%s」的关联项目：%s\n", updated.Title, strings.Join(names, ", "))
	return nil
}

func runTopicArchiveCLI(args []string, defaultDB string, out io.Writer, archive bool) error {
	name := "topic archive"
	if !archive {
		name = "topic unarchive"
	}
	fs := flag.NewFlagSet(name, flag.ContinueOnError)
	fs.SetOutput(out)
	apiFlag := fs.String("api", "", "Clowder API base URL")
	envTopicID := strings.TrimSpace(os.Getenv("CLOWDER_TOPIC_ID"))
	topicFlag := fs.String("topic", envTopicID, "Target topic ID (defaults to CLOWDER_TOPIC_ID)")
	fromFlag := fs.String("from", os.Getenv("CLOWDER_AGENT_ID"), "Sender agent ID (empty for manual operation)")
	asJSON := fs.Bool("json", false, "Output JSON")
	var subtreeFlag, forceFlag *bool
	boolFlags := flagPairSet("json", "h", "help")
	if archive {
		subtreeFlag = fs.Bool("subtree", false, "Also archive active descendant subtopics")
		forceFlag = fs.Bool("force", false, "Force archiving even if agents are currently running")
		boolFlags = flagPairSet("subtree", "force", "json", "h", "help")
	}

	reordered := reorderFlagsFirst(args, flagPairSet("api", "topic", "from"), boolFlags)
	if err := fs.Parse(reordered); err != nil {
		return err
	}
	var topicExplicit bool
	fs.Visit(func(f *flag.Flag) {
		if f.Name == "topic" {
			topicExplicit = true
		}
	})
	pos := fs.Args()
	if len(pos) > 1 {
		return fmt.Errorf("too many arguments (pass a single topic ID or --topic <id>)")
	}
	if topicExplicit && len(pos) > 0 {
		return fmt.Errorf("cannot combine --topic with positional topic ID")
	}
	topicID := strings.TrimSpace(*topicFlag)
	if len(pos) == 1 {
		topicID = strings.TrimSpace(pos[0])
	}
	if topicID == "" {
		return fmt.Errorf("missing topic ID (set CLOWDER_TOPIC_ID or pass --topic <id>)")
	}
	apiURL := resolvePeerAPIURL(*apiFlag, defaultDB)
	if apiURL == "" {
		return fmt.Errorf("missing CLOWDER_API_URL (and no running local clowder daemon found)")
	}

	fromAgentID := strings.TrimSpace(*fromFlag)
	payload := engine.TopicArchiveInput{
		Archived:    archive,
		FromAgentID: fromAgentID,
	}
	if fromAgentID != "" {
		payload.FromTopicID = envTopicID
	}
	if archive {
		payload.Subtree = *subtreeFlag
		payload.Force = *forceFlag
	}

	body, err := putTopicSubresource(apiURL, topicID, "archive", name, payload)
	if err != nil {
		return err
	}
	if *asJSON {
		_, err = fmt.Fprintln(out, strings.TrimSpace(string(body)))
		return err
	}
	var res engine.TopicArchiveResult
	if err := json.Unmarshal(body, &res); err != nil {
		return err
	}
	label := res.Topic.Title
	if strings.TrimSpace(label) == "" {
		label = res.Topic.ID
	}
	switch {
	case archive && res.Deferred:
		if payload.Subtree {
			fmt.Fprintf(out, "已安排在本轮回复完成后归档话题「%s」及其活跃子话题（如需取消可运行 clowder topic unarchive）。\n", label)
		} else {
			fmt.Fprintf(out, "已安排在本轮回复完成后归档话题「%s」（如需取消可运行 clowder topic unarchive）。\n", label)
		}
	case archive && !res.Applied:
		fmt.Fprintf(out, "话题「%s」已处于归档状态。\n", label)
	case archive && len(res.ArchivedIDs) > 1:
		fmt.Fprintf(out, "已归档话题「%s」及 %d 个子话题。\n", label, len(res.ArchivedIDs)-1)
	case archive:
		fmt.Fprintf(out, "已归档话题「%s」。\n", label)
	case !res.Applied:
		fmt.Fprintf(out, "话题「%s」当前未归档，无需恢复。\n", label)
	case res.Deferred:
		fmt.Fprintf(out, "已取消本轮待执行的话题归档：「%s」。\n", label)
	default:
		fmt.Fprintf(out, "已取消归档话题「%s」。\n", label)
	}
	return nil
}

func putTopicSubresource(apiURL, topicID, subresource, errPrefix string, payload any) ([]byte, error) {
	raw, err := json.Marshal(payload)
	if err != nil {
		return nil, err
	}
	req, err := http.NewRequest(http.MethodPut, apiURL+"/api/v1/topics/"+url.PathEscape(topicID)+"/"+subresource, bytes.NewReader(raw))
	if err != nil {
		return nil, err
	}
	req.Header.Set("Content-Type", "application/json")
	resp, err := (&http.Client{Timeout: 10 * time.Second}).Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if resp.StatusCode >= 300 {
		return nil, parsePeerHTTPError(errPrefix, resp.StatusCode, body)
	}
	return body, nil
}
