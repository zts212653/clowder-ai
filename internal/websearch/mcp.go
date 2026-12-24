package websearch

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"strings"

	"github.com/meow-club/clowder-ai-air/internal/mcpstdio"
)

const mcpInstructions = `Clowder Web Search provides keyless web search (reusing local Codex subscription search with zero model-token cost, falling back to keyless search engines or optional configured APIs) and web_fetch for reading web pages as clean Markdown.`

// Tools returns the MCP tool definitions for web_search and web_fetch.
func (s *Service) Tools() []map[string]any {
	defCount := s.Config().DefaultCount
	return []map[string]any{
		{
			"name":        "web_search",
			"title":       "Web search",
			"description": "Search the web and return titles, URLs, and concise snippets. Supports optional recency and domain filters.",
			"inputSchema": map[string]any{
				"type": "object",
				"properties": map[string]any{
					"query": map[string]any{
						"type":        "string",
						"description": "What to search for",
					},
					"count": map[string]any{
						"type":        "integer",
						"minimum":     1,
						"maximum":     MaxCount,
						"default":     defCount,
						"description": fmt.Sprintf("Number of results to return (1-%d, default %d)", MaxCount, defCount),
					},
					"recency_days": map[string]any{
						"type":        "integer",
						"minimum":     1,
						"description": "Only return results from the past N days (when supported by backend)",
					},
					"allowed_domains": map[string]any{
						"type":        "array",
						"items":       map[string]any{"type": "string"},
						"description": "Restrict results to these domains",
					},
					"blocked_domains": map[string]any{
						"type":        "array",
						"items":       map[string]any{"type": "string"},
						"description": "Exclude results from these domains",
					},
				},
				"required": []string{"query"},
			},
			"annotations": map[string]any{
				"readOnlyHint":  true,
				"openWorldHint": true,
			},
		},
		{
			"name":        "web_fetch",
			"title":       "Web fetch",
			"description": "Fetch a public http(s) URL and return its readable text (HTML converted to Markdown with links). Long pages can be paginated using offset.",
			"inputSchema": map[string]any{
				"type": "object",
				"properties": map[string]any{
					"url": map[string]any{
						"type":        "string",
						"description": "The http:// or https:// URL to fetch",
					},
					"max_chars": map[string]any{
						"type":        "integer",
						"description": fmt.Sprintf("Maximum characters to return (default %d, max %d)", defaultFetchChars, maxFetchChars),
					},
					"offset": map[string]any{
						"type":        "integer",
						"description": "Character offset to continue reading a long page (default 0)",
					},
				},
				"required": []string{"url"},
			},
			"annotations": map[string]any{
				"readOnlyHint":  true,
				"openWorldHint": true,
			},
		},
	}
}

// ServeMCP handles Streamable HTTP MCP JSON-RPC requests at POST /api/v1/web-search/mcp.
func (s *Service) ServeMCP(w http.ResponseWriter, r *http.Request) {
	mcpstdio.ServeHTTP(w, r, mcpstdio.HTTPServerOptions{
		ServiceName: "web search MCP",
		Dispatch: func(ctx context.Context, _ *http.Request, rpc mcpstdio.RPCRequest) mcpstdio.RPCResponse {
			switch rpc.Method {
			case "initialize":
				return mcpstdio.OK(rpc.ID, map[string]any{
					"protocolVersion": mcpstdio.NegotiateProtocolVersion(rpc.Params),
					"capabilities":    map[string]any{"tools": map[string]any{}},
					"serverInfo":      map[string]any{"name": "clowder-web-search", "version": "0.1.0"},
					"instructions":    mcpInstructions,
				})
			case "ping":
				return mcpstdio.OK(rpc.ID, map[string]any{})
			case "tools/list":
				return mcpstdio.OK(rpc.ID, map[string]any{"tools": s.Tools()})
			case "tools/call":
				return s.handleMCPToolCall(ctx, rpc)
			default:
				return mcpstdio.Fail(rpc.ID, -32601, fmt.Sprintf("method not found: %s", rpc.Method))
			}
		},
	})
}

func (s *Service) handleMCPToolCall(ctx context.Context, rpc mcpstdio.RPCRequest) mcpstdio.RPCResponse {
	var params struct {
		Name      string          `json:"name"`
		Arguments json.RawMessage `json:"arguments"`
	}
	if err := json.Unmarshal(rpc.Params, &params); err != nil || params.Name == "" {
		return mcpstdio.Fail(rpc.ID, -32602, "invalid tools/call params")
	}

	switch params.Name {
	case "web_search":
		var args SearchRequest
		if err := json.Unmarshal(params.Arguments, &args); err != nil {
			return mcpstdio.Fail(rpc.ID, -32602, err.Error())
		}
		res, err := s.Search(ctx, args)
		if err != nil {
			return mcpstdio.OK(rpc.ID, mcpstdio.ToolError(err.Error()))
		}
		return mcpstdio.OK(rpc.ID, mcpstdio.ToolText(FormatSearchText(res)))
	case "web_fetch":
		var args FetchRequest
		if err := json.Unmarshal(params.Arguments, &args); err != nil {
			return mcpstdio.Fail(rpc.ID, -32602, err.Error())
		}
		res, err := s.Fetch(ctx, args)
		if err != nil {
			return mcpstdio.OK(rpc.ID, mcpstdio.ToolError(err.Error()))
		}
		return mcpstdio.OK(rpc.ID, mcpstdio.ToolText(FormatFetchText(res)))
	default:
		return mcpstdio.Fail(rpc.ID, -32602, fmt.Sprintf("unknown tool %q", params.Name))
	}
}

func FormatSearchText(res SearchResponse) string {
	var sb strings.Builder
	sb.WriteString(fmt.Sprintf("Search results for %q (%d hits via %s):\n\n", res.Query, len(res.Results), res.Source))
	for i, r := range res.Results {
		sb.WriteString(fmt.Sprintf("%d. %s\n   %s\n", i+1, r.Title, r.URL))
		if r.Snippet != "" {
			sb.WriteString("   ")
			sb.WriteString(r.Snippet)
			sb.WriteByte('\n')
		}
		sb.WriteByte('\n')
	}
	return strings.TrimSpace(sb.String())
}

func FormatFetchText(res FetchResponse) string {
	var sb strings.Builder
	sb.WriteString(fmt.Sprintf("URL: %s\n", res.URL))
	if res.NextOffset > 0 {
		sb.WriteString(fmt.Sprintf("(Showing chars %d-%d of %d; pass offset=%d to read more)\n\n", res.Offset, res.NextOffset, res.TotalChars, res.NextOffset))
	} else {
		sb.WriteByte('\n')
	}
	sb.WriteString(res.Text)
	return strings.TrimSpace(sb.String())
}
