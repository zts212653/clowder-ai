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
		return runTopicSpawnCLI(rest, defaultDB, out)
	case "relations", "rel", "children", "ls":
		return runTopicRelationsCLI(rest, defaultDB, out)
	case "detach":
		return runTopicDetachCLI(rest, defaultDB, out)
	case "title", "rename":
		return runTopicTitleCLI(rest, defaultDB, out)
	case "goal", "endless-goal":
		return runTopicGoalCLI(rest, defaultDB, stdin, out)
	case "wait":
		return runTopicWaitCLI(rest, defaultDB, out)
	default:
		printTopicUsage(out)
		return fmt.Errorf("unknown topic subcommand %q (expected: spawn | relations | detach | title | goal | wait)", sub)
	}
}

func printTopicUsage(w io.Writer) {
	fmt.Fprintln(w, "usage:")
	fmt.Fprintln(w, "  clowder topic spawn <title> [--project <id|name|path>] [--standalone] [--to <agentIds>] [--then <agentId>] [--lead <agentId>] [--prompt <text>] [--source-topic <id>] [--json]")
	fmt.Fprintln(w, "  clowder topic relations [--topic <id>] [--json]")
	fmt.Fprintln(w, "  clowder topic detach [--topic <id>] [--parent <id>] [--json]")
	fmt.Fprintln(w, "  clowder topic title <title> [--topic <id>] [--from <agentId>] [--json]")
	fmt.Fprintln(w, "  clowder topic goal <text|-> [--topic <id>] [--from <agentId>] [--json]")
	fmt.Fprintln(w, "  clowder topic wait <duration e.g. 10m|300s> [--reason \"...\"] [--topic <id>] [--from <agentId>] [--json]")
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

func runTopicSpawnCLI(args []string, defaultDB string, out io.Writer) error {
	fs := flag.NewFlagSet("topic spawn", flag.ContinueOnError)
	fs.SetOutput(out)
	apiFlag := fs.String("api", "", "Clowder API base URL")
	envTopicID := strings.TrimSpace(os.Getenv("CLOWDER_TOPIC_ID"))
	sourceTopic := fs.String("source-topic", envTopicID, "Source topic ID")
	sourceMsg := fs.String("source-message", os.Getenv("CLOWDER_MESSAGE_ID"), "Optional source message ID")
	var projects, targets multiStringFlag
	fs.Var(&projects, "project", "Target project ID, name, or directory path (repeatable or comma-separated)")
	standalone := fs.Bool("standalone", false, "Create an independent topic without inheriting source lineage or lead")
	fs.Var(&targets, "to", "Agent ID(s) to wake in the spawned topic")
	thenFlag := fs.String("then", "", "After the spawned topic settles, report back to source topic and wake <agentId>")
	leadFlag := fs.String("lead", "", "Optional lead agent ID for the new topic")
	prompt := fs.String("prompt", "", "Initial prompt to send into the spawned topic")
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
	sourceMsgExplicit := false
	fs.Visit(func(f *flag.Flag) {
		if f.Name == "source-message" {
			sourceMsgExplicit = true
		}
	})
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
	return postTopicSpawn(apiURL, srcID, payload, *standalone || len(projects) > 0, *asJSON, out)
}

func postTopicSpawn(apiURL, srcID string, payload engine.SpawnSubtopicRequest, isIndependent, asJSON bool, out io.Writer) error {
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
	if isIndependent {
		fmt.Fprintf(out, "已创建新话题：「%s」 (id: %s)\n", res.Topic.Title, res.Topic.ID)
	} else {
		fmt.Fprintf(out, "已创建子话题：「%s」 (id: %s)\n", res.Topic.Title, res.Topic.ID)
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
	raw, _ := json.Marshal(map[string]any{"parentTopicId": strings.TrimSpace(*parentFlag)})
	req, err := http.NewRequest(http.MethodPut, apiURL+"/api/v1/topics/"+url.PathEscape(topicID)+"/parent", bytes.NewReader(raw))
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/json")
	resp, err := (&http.Client{Timeout: 10 * time.Second}).Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(resp.Body)
	if resp.StatusCode >= 300 {
		return fmt.Errorf("update parent failed (%d): %s", resp.StatusCode, strings.TrimSpace(string(body)))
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

	raw, err := json.Marshal(map[string]any{
		"title":       title,
		"fromAgentId": strings.TrimSpace(*fromFlag),
	})
	if err != nil {
		return err
	}
	req, err := http.NewRequest(http.MethodPut, apiURL+"/api/v1/topics/"+url.PathEscape(topicID)+"/title", bytes.NewReader(raw))
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/json")
	client := &http.Client{Timeout: 10 * time.Second}
	resp, err := client.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if resp.StatusCode >= 300 {
		return parsePeerHTTPError("topic title", resp.StatusCode, body)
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

	raw, err := json.Marshal(map[string]any{
		"goal":        goal,
		"fromAgentId": strings.TrimSpace(*fromFlag),
	})
	if err != nil {
		return err
	}
	req, err := http.NewRequest(http.MethodPut, apiURL+"/api/v1/topics/"+url.PathEscape(topicID)+"/endless-goal", bytes.NewReader(raw))
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/json")
	client := &http.Client{Timeout: 10 * time.Second}
	resp, err := client.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if resp.StatusCode >= 300 {
		return parsePeerHTTPError("topic goal", resp.StatusCode, body)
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

func runTopicWaitCLI(args []string, defaultDB string, out io.Writer) error {
	fs := flag.NewFlagSet("topic wait", flag.ContinueOnError)
	fs.SetOutput(out)
	api := fs.String("api", "", "Clowder API base URL")
	topic := fs.String("topic", os.Getenv("CLOWDER_TOPIC_ID"), "Topic ID")
	from := fs.String("from", os.Getenv("CLOWDER_AGENT_ID"), "Sender agent ID")
	reason := fs.String("reason", "", "Why the topic is sleeping")
	args = reorderFlagsFirst(args, map[string]bool{"-api": true, "--api": true, "-topic": true, "--topic": true, "-from": true, "--from": true, "-reason": true, "--reason": true}, map[string]bool{"-h": true, "--help": true})
	if err := fs.Parse(args); err != nil {
		return err
	}
	if fs.NArg() < 1 {
		return fmt.Errorf("usage: clowder topic wait <duration e.g. 10m|300s> [--reason \"...\"] [--topic <id>]")
	}
	delay, err := time.ParseDuration(strings.TrimSpace(fs.Arg(0)))
	if err != nil || delay < 10*time.Second || delay > 6*time.Hour {
		return fmt.Errorf("invalid wait duration %q (expected 10s–6h)", fs.Arg(0))
	}
	apiURL, topicID := resolvePeerAPIURL(*api, defaultDB), strings.TrimSpace(*topic)
	if apiURL == "" || topicID == "" {
		return fmt.Errorf("missing topic ID or CLOWDER_API_URL")
	}
	raw, _ := json.Marshal(map[string]any{"durationSec": int64(delay / time.Second), "reason": strings.TrimSpace(*reason), "fromAgentId": strings.TrimSpace(*from)})
	resp, err := (&http.Client{Timeout: 10 * time.Second}).Post(apiURL+"/api/v1/topics/"+url.PathEscape(topicID)+"/wait", "application/json", bytes.NewReader(raw))
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if resp.StatusCode >= 300 {
		return parsePeerHTTPError("topic wait", resp.StatusCode, body)
	}
	fmt.Fprintf(out, "已请求 RSI 休眠等待 %s，当前回合收口后生效。\n", delay.String())
	return nil
}
