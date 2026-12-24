package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"strings"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/mcpstdio"
	"github.com/meow-club/clowder-ai-air/internal/memory"
)

const memoryHelp = `clowder memory — 猫咖内置长期记忆（无需安装 MCP）
用法:
  clowder memory status
  clowder memory search [--scope all|global|project|agent] [--kind <kind>] [--limit 10] [--topic <id>] [--agent <id>] [--query <query>] [<query>]
  clowder memory save [--scope global|project|agent] [--kind fact] [--topic <id>] [--agent <id>] <text>
  clowder memory forget [--topic <id>] [--agent <id>] <id>
  clowder memory list [--scope all|global|project|agent] [--topic <id>] [--agent <id>] [--query <query>] [query]
  clowder memory dream [run]
通用参数:
  --api <url>      猫咖服务地址（默认复用 CLOWDER_API_URL 或本机运行中服务）
  --data <path>    数据库路径（用于定位本机服务地址）
  --topic <id>     话题 ID（覆盖 CLOWDER_TOPIC_ID；project 范围需要已绑定项目的话题）
  --agent <id>     成员 ID（覆盖 CLOWDER_AGENT_ID；agent 范围需要成员上下文）
上下文: 自动复用 CLOWDER_TOPIC_ID / CLOWDER_AGENT_ID；未绑定时仅可访问 global。
stdio MCP 桥: clowder mcp memory`

type memoryContextOpts struct {
	topic string
	agent string
}

func (o memoryContextOpts) headers() http.Header {
	h := mcpstdio.ContextHeadersFromEnv()
	if v := strings.TrimSpace(o.topic); v != "" {
		h.Set(memory.HeaderTopicID, v)
	}
	if v := strings.TrimSpace(o.agent); v != "" {
		h.Set(memory.HeaderAgentID, v)
	}
	return h
}

func memoryRequest(client *http.Client, base, method, path string, body any, headers http.Header) ([]byte, error) {
	var reader io.Reader
	if body != nil {
		b, _ := json.Marshal(body)
		reader = bytes.NewReader(b)
	}
	req, err := http.NewRequest(method, strings.TrimRight(base, "/")+path, reader)
	if err != nil {
		return nil, err
	}
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	for k, vals := range headers {
		req.Header[k] = append([]string(nil), vals...)
	}
	resp, err := client.Do(req)
	if err != nil {
		var netErr net.Error
		if errors.Is(err, context.DeadlineExceeded) || (errors.As(err, &netErr) && netErr.Timeout()) {
			return nil, fmt.Errorf("请求本机猫咖服务超时 (%s): %w", base, err)
		}
		return nil, fmt.Errorf("无法连接本机猫咖服务 (%s): %w", base, err)
	}
	defer resp.Body.Close()
	raw, err := io.ReadAll(io.LimitReader(resp.Body, 4<<20))
	if err != nil {
		return nil, err
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		msg := strings.TrimSpace(string(raw))
		var errBody struct {
			Error string `json:"error"`
		}
		if json.Unmarshal(raw, &errBody) == nil && strings.TrimSpace(errBody.Error) != "" {
			msg = strings.TrimSpace(errBody.Error)
		}
		return raw, fmt.Errorf("请求失败 (%d): %s", resp.StatusCode, msg)
	}
	return raw, nil
}

func memoryMCP(client *http.Client, base, tool string, args map[string]any, headers http.Header) (string, error) {
	raw, err := memoryRequest(client, base, http.MethodPost, "/api/v1/memory/mcp", map[string]any{
		"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": map[string]any{"name": tool, "arguments": args},
	}, headers)
	if err != nil {
		return "", err
	}
	var rpc struct {
		Error  *struct{ Message string } `json:"error"`
		Result struct {
			IsError bool                    `json:"isError"`
			Content []struct{ Text string } `json:"content"`
		} `json:"result"`
	}
	if err := json.Unmarshal(raw, &rpc); err != nil {
		return "", err
	}
	if rpc.Error != nil {
		return "", fmt.Errorf("记忆 MCP 错误: %s", rpc.Error.Message)
	}
	if len(rpc.Result.Content) == 0 {
		return "", fmt.Errorf("记忆 MCP 返回为空")
	}
	text := strings.TrimSpace(rpc.Result.Content[0].Text)
	if rpc.Result.IsError {
		return "", fmt.Errorf("%s", text)
	}
	return text, nil
}

func newMemoryFlagSet(sub, usage, note string, out io.Writer) *flag.FlagSet {
	fs := flag.NewFlagSet("memory "+sub, flag.ContinueOnError)
	fs.SetOutput(out)
	fs.Usage = func() {
		fmt.Fprintf(out, "用法: %s\n", usage)
		if note != "" {
			fmt.Fprintf(out, "上下文: %s\n", note)
		}
		hasFlags := false
		fs.VisitAll(func(*flag.Flag) { hasFlags = true })
		if hasFlags {
			fmt.Fprintln(out, "参数:")
			fs.PrintDefaults()
		}
	}
	return fs
}

func bindMemoryContextFlags(fs *flag.FlagSet, base memoryContextOpts) (*string, *string) {
	topic := fs.String("topic", base.topic, "话题 ID（覆盖 CLOWDER_TOPIC_ID；scope=project 时需指向已绑定项目的话题）")
	agent := fs.String("agent", base.agent, "成员 ID（覆盖 CLOWDER_AGENT_ID；scope=agent 时必需）")
	return topic, agent
}

func parseMemoryFlags(fs *flag.FlagSet, args []string, values ...string) (bool, error) {
	vf := map[string]bool{}
	for _, n := range values {
		vf["--"+n], vf["-"+n] = true, true
	}
	bf := map[string]bool{"-h": true, "--help": true, "-help": true}
	err := fs.Parse(reorderFlagsFirst(args, vf, bf))
	if errors.Is(err, flag.ErrHelp) {
		return true, nil
	}
	return false, err
}

func runMemoryCLI(args []string, defaultDB string, out io.Writer) error {
	if len(args) == 0 || args[0] == "-h" || args[0] == "--help" || args[0] == "help" {
		fmt.Fprintln(out, memoryHelp)
		return nil
	}
	global := flag.NewFlagSet("memory", flag.ContinueOnError)
	global.SetOutput(out)
	apiURL := global.String("api", "", "")
	dataPath := global.String("data", defaultDB, "")
	topicFlag := global.String("topic", "", "")
	agentFlag := global.String("agent", "", "")
	_ = global.Bool("json", false, "")
	globalValueFlags := map[string]bool{"--api": true, "-api": true, "--data": true, "-data": true, "--topic": true, "-topic": true, "--agent": true, "-agent": true}
	beforeDD := args
	var afterDD []string
	hasDD := false
	for i := 0; i < len(args); i++ {
		if args[i] == "--" {
			beforeDD = args[:i]
			afterDD = args[i+1:]
			hasDD = true
			break
		}
		// Bind the query before global flag reordering can consume its value (e.g. --json).
		if (args[i] == "--query" || args[i] == "-query") && i+1 < len(args) {
			args = append(append(args[:i:i], args[i]+"="+args[i+1]), args[i+2:]...)
			beforeDD = args
		} else if globalValueFlags[args[i]] && i+1 < len(args) {
			i++
		}
	}
	if err := global.Parse(reorderFlagsFirst(beforeDD,
		globalValueFlags,
		map[string]bool{"--json": true, "-json": true})); err != nil {
		if err == flag.ErrHelp {
			fmt.Fprintln(out, memoryHelp)
			return nil
		}
		return err
	}
	rest := global.Args()
	if hasDD {
		if len(rest) == 0 {
			rest = afterDD
		} else {
			merged := make([]string, 0, len(rest)+1+len(afterDD))
			merged = append(merged, rest...)
			merged = append(merged, "--")
			merged = append(merged, afterDD...)
			rest = merged
		}
	}
	if len(rest) == 0 {
		fmt.Fprintln(out, memoryHelp)
		return nil
	}
	sub, rest := rest[0], rest[1:]
	base := resolveBrowserAPIURL(*apiURL, *dataPath)
	return dispatchMemorySubcommand(sub, rest, base, memoryContextOpts{topic: *topicFlag, agent: *agentFlag}, out)
}

func dispatchMemorySubcommand(sub string, rest []string, base string, ctxOpts memoryContextOpts, out io.Writer) error {
	client := &http.Client{Timeout: 30 * time.Second}
	emit := func(method, path string, headers http.Header) error {
		raw, err := memoryRequest(client, base, method, path, nil, headers)
		if err == nil {
			fmt.Fprintln(out, strings.TrimSpace(string(raw)))
		}
		return err
	}
	call := func(tool string, args map[string]any, opts memoryContextOpts) error {
		text, err := memoryMCP(client, base, tool, args, opts.headers())
		if err == nil {
			fmt.Fprintln(out, text)
		}
		return err
	}
	switch sub {
	case "status":
		fs := newMemoryFlagSet(sub, "clowder memory status", "", out)
		if helped, err := parseMemoryFlags(fs, rest); helped || err != nil {
			return err
		}
		return emit(http.MethodGet, "/api/v1/memory/status", nil)
	case "search":
		return runMemorySearchSubcommand(rest, ctxOpts, out, call)
	case "save":
		return runMemorySaveSubcommand(rest, ctxOpts, out, call)
	case "forget":
		return runMemoryForgetSubcommand(rest, ctxOpts, out, call)
	case "list":
		return runMemoryListSubcommand(rest, ctxOpts, out, emit)
	case "dream":
		fs := newMemoryFlagSet(sub, "clowder memory dream [run]", "", out)
		if helped, err := parseMemoryFlags(fs, rest); helped || err != nil {
			return err
		}
		method := http.MethodGet
		if len(fs.Args()) > 0 && fs.Args()[0] == "run" {
			method = http.MethodPost
			client.Timeout = 5 * time.Minute
		}
		return emit(method, "/api/v1/memory/dreams", nil)
	default:
		return fmt.Errorf("unknown memory subcommand %q (run `clowder memory --help`)", sub)
	}
}

func runMemorySearchSubcommand(rest []string, ctxOpts memoryContextOpts, out io.Writer, call func(string, map[string]any, memoryContextOpts) error) error {
	fs := newMemoryFlagSet("search", "clowder memory search [--scope all|global|project|agent] [--kind <kind>] [--limit 10] [--topic <id>] [--agent <id>] [--query <query>] [<query>]",
		"默认复用 CLOWDER_TOPIC_ID / CLOWDER_AGENT_ID；未绑定上下文时仅返回 global 记忆。--query 可传以 - 开头的关键词（如 --query=--effort）。", out)
	kind := fs.String("kind", "", "按类型过滤（profile|preference|rule|reference|fact|procedure|episode）")
	scope := fs.String("scope", "all", "按作用域过滤（all|global|project|agent）")
	limit := fs.Int("limit", 10, "最大返回条数（1-50）")
	queryFlag := fs.String("query", "", "搜索关键词（以 - 开头的词也可用 --query=--effort 传入）")
	topic, agent := bindMemoryContextFlags(fs, ctxOpts)
	if helped, err := parseMemoryFlags(fs, rest, "kind", "scope", "limit", "topic", "agent", "query"); helped || err != nil {
		return err
	}
	if *limit < 1 || *limit > 50 {
		return fmt.Errorf("--limit 需要 1-50 的整数")
	}
	query, err := memoryQueryFromArgs(fs.Args(), *queryFlag)
	if err != nil {
		return err
	}
	args := map[string]any{"query": query, "scope": strings.TrimSpace(*scope), "limit": *limit}
	if v := strings.TrimSpace(*kind); v != "" {
		args["kind"] = v
	}
	return call("memory_search", args, memoryContextOpts{topic: *topic, agent: *agent})
}

// memoryQueryFromArgs resolves either --query or positional words, rejecting
// both at once so a typo cannot silently drop one side.
func memoryQueryFromArgs(positional []string, queryFlag string) (string, error) {
	pos := strings.TrimSpace(strings.Join(positional, " "))
	flagVal := strings.TrimSpace(queryFlag)
	if flagVal != "" && pos != "" {
		return "", fmt.Errorf("search/list 关键词只能传一种：位置参数或 --query，不能同时传")
	}
	if flagVal != "" {
		return flagVal, nil
	}
	return pos, nil
}

func runMemorySaveSubcommand(rest []string, ctxOpts memoryContextOpts, out io.Writer, call func(string, map[string]any, memoryContextOpts) error) error {
	fs := newMemoryFlagSet("save", "clowder memory save [--scope global|project|agent] [--kind fact] [--topic <id>] [--agent <id>] <text>",
		"默认复用 CLOWDER_TOPIC_ID / CLOWDER_AGENT_ID；--scope project 需要已绑定项目的话题，--scope agent 需要成员上下文。", out)
	kind := fs.String("kind", "fact", "记忆类型（profile|preference|rule|reference|fact|procedure|episode）")
	scope := fs.String("scope", "", "作用域（global|project|agent；省略时按上下文自动推断）")
	topic, agent := bindMemoryContextFlags(fs, ctxOpts)
	if helped, err := parseMemoryFlags(fs, rest, "kind", "scope", "topic", "agent"); helped || err != nil {
		return err
	}
	body := strings.TrimSpace(strings.Join(fs.Args(), " "))
	if body == "" {
		return fmt.Errorf("用法: clowder memory save [--scope global|project|agent] [--kind fact] [--topic <id>] [--agent <id>] <text>")
	}
	args := map[string]any{"text": body, "kind": *kind}
	if v := strings.TrimSpace(*scope); v != "" {
		args["scope"] = v
	}
	return call("memory_save", args, memoryContextOpts{topic: *topic, agent: *agent})
}

func runMemoryForgetSubcommand(rest []string, ctxOpts memoryContextOpts, out io.Writer, call func(string, map[string]any, memoryContextOpts) error) error {
	fs := newMemoryFlagSet("forget", "clowder memory forget [--topic <id>] [--agent <id>] <id>",
		"默认复用 CLOWDER_TOPIC_ID / CLOWDER_AGENT_ID；仅可遗忘当前上下文有权访问的条目。", out)
	topic, agent := bindMemoryContextFlags(fs, ctxOpts)
	if helped, err := parseMemoryFlags(fs, rest, "topic", "agent"); helped || err != nil {
		return err
	}
	if len(fs.Args()) == 0 {
		return fmt.Errorf("用法: clowder memory forget [--topic <id>] [--agent <id>] <id>")
	}
	return call("memory_forget", map[string]any{"id": fs.Args()[0]}, memoryContextOpts{topic: *topic, agent: *agent})
}

func runMemoryListSubcommand(rest []string, ctxOpts memoryContextOpts, out io.Writer, emit func(string, string, http.Header) error) error {
	fs := newMemoryFlagSet("list", "clowder memory list [--scope all|global|project|agent] [--topic <id>] [--agent <id>] [--query <query>] [query]",
		"默认复用 CLOWDER_TOPIC_ID / CLOWDER_AGENT_ID；未绑定上下文时仅返回 global 记忆。--query 可传以 - 开头的关键词。", out)
	scope := fs.String("scope", "all", "按作用域过滤（all|global|project|agent）")
	queryFlag := fs.String("query", "", "搜索关键词（以 - 开头的词也可用 --query=--effort 传入）")
	topic, agent := bindMemoryContextFlags(fs, ctxOpts)
	if helped, err := parseMemoryFlags(fs, rest, "scope", "topic", "agent", "query"); helped || err != nil {
		return err
	}
	query, err := memoryQueryFromArgs(fs.Args(), *queryFlag)
	if err != nil {
		return err
	}
	q := url.Values{}
	if query != "" {
		q.Set("q", query)
	}
	if v := strings.TrimSpace(*scope); v != "" && v != "all" {
		q.Set("scope", v)
	}
	path := "/api/v1/memory/items"
	if enc := q.Encode(); enc != "" {
		path += "?" + enc
	}
	headers := (memoryContextOpts{topic: *topic, agent: *agent}).headers()
	headers.Set("X-Clowder-CLI", "1")
	return emit(http.MethodGet, path, headers)
}
