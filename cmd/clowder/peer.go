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
	"strconv"
	"strings"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func runPeerCLI(args []string, defaultDB string, stdin io.Reader, out io.Writer) error {
	if len(args) == 0 || args[0] == "-h" || args[0] == "--help" || args[0] == "help" {
		printPeerUsage(out)
		return nil
	}
	sub := args[0]
	rest := args[1:]
	switch sub {
	case "list", "ls":
		return runPeerListCLI(rest, defaultDB, out)
	case "peek", "show":
		return runPeerPeekCLI(rest, defaultDB, out)
	case "send":
		return runPeerSendCLI(rest, defaultDB, stdin, out)
	default:
		printPeerUsage(out)
		return fmt.Errorf("unknown peer subcommand %q (expected: list | peek | send)", sub)
	}
}

func printPeerUsage(w io.Writer) {
	fmt.Fprintln(w, "usage:")
	fmt.Fprintln(w, "  clowder peer list [--active] [--same-project] [--include-current] [--limit 20] [--json]")
	fmt.Fprintln(w, "  clowder peer peek <topicId> [--limit 8] [--json]")
	fmt.Fprintln(w, "  clowder peer send <toAgent> [--topic <targetTopicId>] <message>")
}

func resolvePeerAPIURL(flagVal, defaultDB string) string {
	if v := strings.TrimSpace(flagVal); v != "" {
		return strings.TrimRight(v, "/")
	}
	if v := strings.TrimSpace(os.Getenv("CLOWDER_API_URL")); v != "" {
		return strings.TrimRight(v, "/")
	}
	dataPath := strings.TrimSpace(os.Getenv("CLOWDER_DATA_PATH"))
	if dataPath == "" {
		dataPath = defaultDB
	}
	if dataPath != "" {
		if st, err := readServerState(dataPath); err == nil && st != nil && strings.TrimSpace(st.Addr) != "" {
			return strings.TrimRight(normalizeLoopbackURL(st.Addr), "/")
		}
	}
	return ""
}

func runPeerListCLI(args []string, defaultDB string, out io.Writer) error {
	fs := flag.NewFlagSet("peer list", flag.ContinueOnError)
	fs.SetOutput(out)
	apiFlag := fs.String("api", "", "Clowder API base URL")
	currentTopic := fs.String("current-topic", os.Getenv("CLOWDER_TOPIC_ID"), "Current topic ID")
	onlyActive := fs.Bool("active", false, "Only show topics with currently active agents")
	onlySameProject := fs.Bool("same-project", false, "Only show topics sharing a project directory")
	includeCurrent := fs.Bool("include-current", false, "Include the current topic in the list")
	limit := fs.Int("limit", 20, "Maximum number of topics to list")
	asJSON := fs.Bool("json", false, "Output JSON")

	reordered := reorderFlagsFirst(args, map[string]bool{
		"-api": true, "--api": true, "-current-topic": true, "--current-topic": true, "-limit": true, "--limit": true,
	}, map[string]bool{
		"-active": true, "--active": true, "-same-project": true, "--same-project": true,
		"-include-current": true, "--include-current": true, "-json": true, "--json": true, "-h": true, "--help": true,
	})
	if err := fs.Parse(reordered); err != nil {
		return err
	}
	apiURL := resolvePeerAPIURL(*apiFlag, defaultDB)
	if apiURL == "" {
		return fmt.Errorf("missing CLOWDER_API_URL (and no running local clowder daemon found)")
	}

	q := url.Values{}
	if strings.TrimSpace(*currentTopic) != "" {
		q.Set("currentTopicId", strings.TrimSpace(*currentTopic))
	}
	if *onlyActive {
		q.Set("active", "1")
	}
	if *onlySameProject {
		q.Set("sameProject", "1")
	}
	if *includeCurrent {
		q.Set("includeCurrent", "1")
	}
	if *limit > 0 {
		q.Set("limit", strconv.Itoa(*limit))
	}
	endpoint := apiURL + "/api/v1/peers/topics"
	if enc := q.Encode(); enc != "" {
		endpoint += "?" + enc
	}

	resp, err := (&http.Client{Timeout: 10 * time.Second}).Get(endpoint)
	if err != nil {
		return fmt.Errorf("list peer topics: %w", err)
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(io.LimitReader(resp.Body, 2<<20))
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return parsePeerHTTPError("peer list", resp.StatusCode, body)
	}
	var payload struct {
		Topics []engine.PeerTopicSummary `json:"topics"`
	}
	if err := json.Unmarshal(body, &payload); err != nil {
		return fmt.Errorf("decode peer topics: %w", err)
	}
	return writePeerTopicList(payload.Topics, *asJSON, out)
}

func writePeerTopicList(topics []engine.PeerTopicSummary, asJSON bool, out io.Writer) error {
	if asJSON {
		enc := json.NewEncoder(out)
		enc.SetIndent("", "  ")
		return enc.Encode(map[string]any{"topics": topics})
	}
	if len(topics) == 0 {
		fmt.Fprintln(out, "暂无符合条件的其他话题。")
		return nil
	}
	fmt.Fprintf(out, "话题列表（共 %d 个，同项目与干活中优先）：\n", len(topics))
	for _, t := range topics {
		var tags []string
		if t.IsCurrent {
			tags = append(tags, "当前")
		}
		if t.SameProject {
			tags = append(tags, "同项目")
		}
		tags = append(tags, formatTopicStatusCN(t.Status))
		title := strings.TrimSpace(t.Title)
		if title == "" {
			title = "未命名话题"
		}
		projStr := ""
		if len(t.Projects) > 0 {
			projStr = " · 项目: " + strings.Join(t.Projects, ", ")
		}
		fmt.Fprintf(out, "- [%s] %s 「%s」%s\n", strings.Join(tags, "]["), t.TopicID, title, projStr)
		if len(t.ActiveAgents) > 0 {
			now := time.Now().UTC()
			var parts []string
			for _, a := range t.ActiveAgents {
				label := fmt.Sprintf("%s (%s)", a.DisplayName, a.AgentID)
				if a.Activity != "" {
					label += ": " + a.Activity
				}
				if silent := engine.FormatSilentDuration(now, a.StartedAt, a.LastEventAt, engine.AgentSilentThreshold); silent != "" {
					label += " · " + silent
				}
				parts = append(parts, label)
			}
			fmt.Fprintf(out, "  干活中: %s\n", strings.Join(parts, " | "))
		}
		if t.LastMessage != nil {
			snippet := strings.Join(strings.Fields(t.LastMessage.Content), " ")
			if snippet == "" && len(t.LastMessage.Attachments) > 0 {
				var names []string
				for _, a := range t.LastMessage.Attachments {
					if a.Name != "" {
						names = append(names, a.Name)
					}
				}
				if len(names) > 0 {
					snippet = "[附件: " + strings.Join(names, ", ") + "]"
				}
			}
			if snippet != "" {
				fmt.Fprintf(out, "  最新: [%s] %s\n", t.LastMessage.Sender, snippet)
			}
		}
	}
	return nil
}

func runPeerPeekCLI(args []string, defaultDB string, out io.Writer) error {
	fs := flag.NewFlagSet("peer peek", flag.ContinueOnError)
	fs.SetOutput(out)
	apiFlag := fs.String("api", "", "Clowder API base URL")
	viewerAgent := fs.String("viewer", os.Getenv("CLOWDER_AGENT_ID"), "Viewer agent ID")
	viewerTopic := fs.String("from-topic", os.Getenv("CLOWDER_TOPIC_ID"), "Viewer topic ID")
	limit := fs.Int("limit", 8, "Maximum recent messages to show")
	asJSON := fs.Bool("json", false, "Output JSON")

	reordered := reorderFlagsFirst(args, map[string]bool{
		"-api": true, "--api": true, "-viewer": true, "--viewer": true,
		"-from-topic": true, "--from-topic": true, "-limit": true, "--limit": true,
	}, map[string]bool{"-json": true, "--json": true, "-h": true, "--help": true})
	if err := fs.Parse(reordered); err != nil {
		return err
	}
	rest := fs.Args()
	if len(rest) < 1 || strings.TrimSpace(rest[0]) == "" {
		return fmt.Errorf("usage: clowder peer peek <topicId> [--limit 8] [--json]")
	}
	targetTopicID := strings.TrimSpace(rest[0])
	apiURL := resolvePeerAPIURL(*apiFlag, defaultDB)
	if apiURL == "" {
		return fmt.Errorf("missing CLOWDER_API_URL (and no running local clowder daemon found)")
	}

	q := url.Values{}
	if *limit > 0 {
		q.Set("limit", strconv.Itoa(*limit))
	}
	if strings.TrimSpace(*viewerAgent) != "" {
		q.Set("viewerAgentId", strings.TrimSpace(*viewerAgent))
	}
	if strings.TrimSpace(*viewerTopic) != "" {
		q.Set("viewerTopicId", strings.TrimSpace(*viewerTopic))
	}
	endpoint := apiURL + "/api/v1/peers/topics/" + url.PathEscape(targetTopicID)
	if enc := q.Encode(); enc != "" {
		endpoint += "?" + enc
	}

	resp, err := (&http.Client{Timeout: 10 * time.Second}).Get(endpoint)
	if err != nil {
		return fmt.Errorf("peek peer topic: %w", err)
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(io.LimitReader(resp.Body, 2<<20))
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return parsePeerHTTPError("peer peek", resp.StatusCode, body)
	}
	var peek engine.TopicPeek
	if err := json.Unmarshal(body, &peek); err != nil {
		return fmt.Errorf("decode peer topic peek: %w", err)
	}
	dataPath := strings.TrimSpace(os.Getenv("CLOWDER_DATA_PATH"))
	if dataPath == "" {
		dataPath = defaultDB
	}
	return writePeerTopicPeek(peek, dataPath, *asJSON, out)
}

func writePeerTopicPeek(peek engine.TopicPeek, dataPath string, asJSON bool, out io.Writer) error {
	if asJSON {
		enc := json.NewEncoder(out)
		enc.SetIndent("", "  ")
		return enc.Encode(peek)
	}
	title := strings.TrimSpace(peek.Title)
	if title == "" {
		title = "未命名话题"
	}
	fmt.Fprintf(out, "话题「%s」（ID: %s）· 状态: %s\n", title, peek.TopicID, formatTopicStatusCN(peek.Status))
	if len(peek.ProjectPaths) > 0 {
		fmt.Fprintf(out, "项目目录: %s\n", strings.Join(peek.ProjectPaths, ", "))
	}
	if peek.StatusNote != "" {
		fmt.Fprintf(out, "状态说明: %s\n", peek.StatusNote)
	}
	if len(peek.ActiveAgents) > 0 {
		fmt.Fprintln(out, "\n[当前正在干活]")
		now := time.Now().UTC()
		for _, a := range peek.ActiveAgents {
			fmt.Fprintf(out, "- %s (%s)", a.DisplayName, a.AgentID)
			if a.Activity != "" {
				fmt.Fprintf(out, "：%s", a.Activity)
			}
			if silent := engine.FormatSilentDuration(now, a.StartedAt, a.LastEventAt, engine.AgentSilentThreshold); silent != "" {
				fmt.Fprintf(out, " · %s", silent)
			}
			fmt.Fprintln(out)
			if len(a.RecentTools) > 0 {
				fmt.Fprintf(out, "  最近工具: %s\n", strings.Join(a.RecentTools, " -> "))
			}
			if strings.TrimSpace(a.LiveTail) != "" {
				fmt.Fprintf(out, "  实时输出片段: %s\n", strings.Join(strings.Fields(a.LiveTail), " "))
			}
		}
	}
	if len(peek.RecentMessages) == 0 {
		fmt.Fprintln(out, "\n[最近消息] 暂无消息。")
		return nil
	}
	fmt.Fprintf(out, "\n[最近 %d 条消息]\n", len(peek.RecentMessages))
	for _, m := range peek.RecentMessages {
		label := m.Sender
		if m.Channel == store.ChannelDM {
			if m.PeerTopicTitle != "" {
				label = fmt.Sprintf("跨话题私聊 %s (关联「%s」)", m.Sender, m.PeerTopicTitle)
			} else {
				label = "私聊 " + m.Sender
			}
		}
		atts := normalizeSessionAttachments(dataPath, peek.TopicID, "", m.Attachments)
		content := strings.TrimSpace(m.Content)
		switch {
		case content != "" && len(atts) == 0:
			fmt.Fprintf(out, "#%d [%s] %s\n", m.Seq, label, content)
		case content != "" && len(atts) > 0:
			fmt.Fprintf(out, "#%d [%s] %s\n", m.Seq, label, content)
			for _, att := range atts {
				fmt.Fprintf(out, "  %s\n", formatSessionAttachmentLine(att))
			}
		case len(atts) > 0:
			fmt.Fprintf(out, "#%d [%s] %s\n", m.Seq, label, formatSessionAttachmentLine(atts[0]))
			for _, att := range atts[1:] {
				fmt.Fprintf(out, "  %s\n", formatSessionAttachmentLine(att))
			}
		default:
			fmt.Fprintf(out, "#%d [%s]\n", m.Seq, label)
		}
	}
	return nil
}

func runPeerSendCLI(args []string, defaultDB string, stdin io.Reader, out io.Writer) error {
	fs := flag.NewFlagSet("peer send", flag.ContinueOnError)
	fs.SetOutput(out)
	apiFlag := fs.String("api", "", "Clowder API base URL")
	topicID := fs.String("topic", os.Getenv("CLOWDER_TOPIC_ID"), "Target topic ID (defaults to current topic)")
	fromTopicID := fs.String("from-topic", os.Getenv("CLOWDER_TOPIC_ID"), "Origin topic ID (defaults to current topic)")
	fromAgent := fs.String("from", os.Getenv("CLOWDER_AGENT_ID"), "Sender agent ID")

	reordered := reorderFlagsFirst(args, map[string]bool{
		"-api": true, "--api": true, "-topic": true, "--topic": true,
		"-from-topic": true, "--from-topic": true, "-from": true, "--from": true,
	}, map[string]bool{"-h": true, "--help": true})
	if err := fs.Parse(reordered); err != nil {
		return err
	}
	rest := fs.Args()
	if len(rest) < 1 {
		return fmt.Errorf("usage: clowder peer send <toAgent> [--topic <targetTopicId>] <message>")
	}
	toAgent := strings.TrimSpace(rest[0])
	content, err := readPeerSendContent(rest[1:], stdin)
	if err != nil {
		return err
	}
	apiURL := resolvePeerAPIURL(*apiFlag, defaultDB)
	targetTopic := strings.TrimSpace(*topicID)
	originTopic := strings.TrimSpace(*fromTopicID)
	sender := strings.TrimSpace(*fromAgent)
	if apiURL == "" || targetTopic == "" || sender == "" {
		return fmt.Errorf("missing CLOWDER_API_URL, CLOWDER_TOPIC_ID (or --topic), or CLOWDER_AGENT_ID environment variables")
	}
	return postPeerDM(apiURL, targetTopic, originTopic, sender, toAgent, content, out)
}

func readPeerSendContent(args []string, stdin io.Reader) (string, error) {
	var content string
	if len(args) >= 1 && args[0] != "-" {
		content = strings.Join(args, " ")
	} else {
		if stdin == nil {
			stdin = os.Stdin
		}
		b, err := io.ReadAll(io.LimitReader(stdin, 256*1024))
		if err != nil {
			return "", fmt.Errorf("read message from stdin: %w", err)
		}
		content = string(b)
	}
	content = strings.TrimSpace(content)
	if content == "" {
		return "", fmt.Errorf("message content cannot be empty")
	}
	return content, nil
}

func postPeerDM(apiURL, targetTopic, originTopic, sender, toAgent, content string, out io.Writer) error {
	reqBody := map[string]string{"fromAgentId": sender, "toAgentId": toAgent, "content": content}
	if originTopic != "" && originTopic != targetTopic {
		reqBody["fromTopicId"] = originTopic
	}
	payload, err := json.Marshal(reqBody)
	if err != nil {
		return err
	}
	resp, err := (&http.Client{Timeout: 10 * time.Second}).Post(apiURL+"/api/v1/topics/"+url.PathEscape(targetTopic)+"/dm", "application/json", bytes.NewReader(payload))
	if err != nil {
		return fmt.Errorf("send peer DM: %w", err)
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return parsePeerHTTPError("peer DM", resp.StatusCode, body)
	}
	var res struct {
		Delivered  string `json:"delivered"`
		ToAgentID  string `json:"toAgentId"`
		CrossTopic bool   `json:"crossTopic"`
	}
	_ = json.Unmarshal(body, &res)
	targetLabel := "@" + res.ToAgentID
	if res.ToAgentID == "" {
		targetLabel = "@" + toAgent
	}
	if res.CrossTopic {
		targetLabel = fmt.Sprintf("话题 %s 的 %s", targetTopic, targetLabel)
	}
	switch res.Delivered {
	case "steered":
		fmt.Fprintf(out, "已实时注入 %s 当前执行步骤（steered）\n", targetLabel)
	case "queued":
		fmt.Fprintf(out, "本次未能实时注入，已排入 %s 私聊队列（queued；本轮结束后立即处理）\n", targetLabel)
	case "woken":
		fmt.Fprintf(out, "已唤醒空闲中的 %s 处理私聊（woken；仅记录在私聊折叠区，回复默认不回公屏；如需公屏派单请用 handoff）\n", targetLabel)
	default:
		fmt.Fprintf(out, "已发送私聊给 %s\n", targetLabel)
	}
	return nil
}

func parsePeerHTTPError(prefix string, status int, body []byte) error {
	var errResp struct {
		Error string `json:"error"`
	}
	if json.Unmarshal(body, &errResp) == nil && errResp.Error != "" {
		return fmt.Errorf("%s rejected: %s", prefix, errResp.Error)
	}
	return fmt.Errorf("%s HTTP %d: %s", prefix, status, strings.TrimSpace(string(body)))
}

func formatTopicStatusCN(status store.TopicStatus) string {
	switch status {
	case store.TopicWorking:
		return "干活中"
	case store.TopicNeedsReply:
		return "等你回复"
	case store.TopicError:
		return "出错了"
	default:
		return "空闲"
	}
}
