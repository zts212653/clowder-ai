package memory

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strings"

	"github.com/meow-club/clowder-ai-air/internal/mcpstdio"
)

func identityOf(a Actor, requested string) (Actor, error) {
	a, err := normalizeActor(a)
	if err == nil {
		err = checkIdentity(a, requested)
	}
	if err != nil {
		return Actor{}, err
	}
	return a, nil
}

func (s *Service) ServeMCP(w http.ResponseWriter, r *http.Request, actor Actor) {
	mcpstdio.ServeHTTP(w, r, mcpstdio.HTTPServerOptions{
		ServiceName:    "memory MCP",
		StrictJSONRPC:  true,
		JSONHTTPErrors: true,
		Dispatch: func(ctx context.Context, _ *http.Request, req mcpstdio.RPCRequest) mcpstdio.RPCResponse {
			return s.mcpDispatch(ctx, actor, req.Method, req.Params, req.ID)
		},
	})
}

func (s *Service) mcpDispatch(ctx context.Context, actor Actor, method string, params json.RawMessage, id json.RawMessage) mcpstdio.RPCResponse {
	switch method {
	case "initialize":
		ver := mcpstdio.NegotiateProtocolVersion(params)
		return mcpstdio.OK(id, map[string]any{
			"protocolVersion": ver,
			"capabilities":    map[string]any{"tools": map[string]any{}},
			"serverInfo":      map[string]any{"name": "clowder-memory", "version": "1.0.0"},
			"instructions":    "Clowder memory provides isolated global/project/agent long-term memories: memory_search, memory_save, memory_forget and memory_context.",
		})
	case "ping":
		return mcpstdio.OK(id, map[string]any{})
	case "tools/list":
		return mcpstdio.OK(id, map[string]any{"tools": s.Tools()})
	case "tools/call":
		return s.mcpToolsCall(ctx, actor, params, id)
	default:
		return mcpstdio.Fail(id, -32601, fmt.Sprintf("method not found: %s", method))
	}
}

func (s *Service) Tools() []map[string]any {
	str := map[string]any{"type": "string"}
	kind := map[string]any{"type": "string", "enum": Kinds}
	schema := func(props map[string]any, required string) map[string]any {
		m := map[string]any{"type": "object", "properties": props, "additionalProperties": false}
		if required != "" {
			m["required"] = []string{required}
		}
		return m
	}
	return []map[string]any{
		{"name": "memory_search", "description": "Search long-term memories visible to the current agent and project. 中文关键词可用空格分隔。", "inputSchema": schema(map[string]any{"query": str, "kind": kind, "scope": str, "project": str, "limit": map[string]any{"type": "integer"}}, "")},
		{"name": "memory_save", "description": "Save a durable fact, source or index for on-demand verification. Keep project facts project-scoped. Never save private chats, secrets or personal data. Write in the user's language by default (keep code symbols, commands, file paths and proper nouns verbatim). 按需查证事实、来源或索引，项目事实留在本项目。禁存私聊、凭证和个人隐私。默认沿用用户语言撰写，保留代码符号、命令、文件路径与专有名词原文。", "inputSchema": schema(map[string]any{"text": str, "kind": kind, "scope": str, "project": str, "key": str}, "text")},
		{"name": "memory_forget", "description": "Forget one visible memory by id.", "inputSchema": schema(map[string]any{"id": str}, "id")},
		{"name": "memory_context", "description": "Return trusted identity and memory scope rules.", "inputSchema": schema(map[string]any{"project": str}, "")},
	}
}

func mcpText(v any, isErr bool) map[string]any {
	b, _ := json.Marshal(v)
	return map[string]any{"content": []map[string]string{{"type": "text", "text": string(b)}}, "isError": isErr}
}

func mcpToolError(err error) map[string]any {
	switch {
	case errors.Is(err, ErrContextRequired):
		return mcpText(map[string]string{"error": ContextErrorMessage(err)}, true)
	case errors.Is(err, ErrDenied):
		return mcpText(map[string]string{"error": "access denied"}, true)
	case errors.Is(err, ErrInvalid):
		return mcpText(map[string]string{"error": "invalid input"}, true)
	case errors.Is(err, ErrNotFound):
		return mcpText(map[string]string{"error": "not found"}, true)
	default:
		return mcpText(map[string]string{"error": "internal error"}, true)
	}
}

func toolResult(id json.RawMessage, v any, err error) mcpstdio.RPCResponse {
	if err != nil {
		return mcpstdio.OK(id, mcpToolError(err))
	}
	return mcpstdio.OK(id, mcpText(v, false))
}

type toolArgs struct {
	ID      string `json:"id"`
	Text    string `json:"text"`
	Kind    string `json:"kind"`
	Scope   string `json:"scope"`
	Project string `json:"project"`
	Key     string `json:"key"`
	Query   string `json:"query"`
	Limit   *int   `json:"limit"`
}

func (s *Service) mcpToolsCall(ctx context.Context, actor Actor, params json.RawMessage, id json.RawMessage) mcpstdio.RPCResponse {
	bad := func() mcpstdio.RPCResponse { return mcpstdio.Fail(id, -32602, "invalid params") }
	var call struct {
		Name string   `json:"name"`
		Args toolArgs `json:"arguments"`
	}
	if json.Unmarshal(params, &call) != nil || call.Name == "" {
		return bad()
	}
	a := call.Args
	switch call.Name {
	case "memory_search":
		if (a.Kind != "" && !validKind(a.Kind)) || (a.Scope != "" && a.Scope != "all" && !validScope(a.Scope)) {
			return bad()
		}
		q := Query{Query: a.Query, Kind: a.Kind, Scope: a.Scope, Project: a.Project, Limit: 10}
		if q.Scope == "" {
			q.Scope = "all"
		}
		if a.Limit != nil {
			q.Limit = *a.Limit
		}
		identity, err := identityOf(actor, q.Project)
		if err != nil {
			return toolResult(id, nil, err)
		}
		memories, err := s.Search(ctx, identity, q)
		return toolResult(id, memories, err)
	case "memory_save":
		text := strings.TrimSpace(a.Text)
		if a.Kind == "" {
			a.Kind = KindFact
		}
		if text == "" || len(text) > 4096 || !validKind(a.Kind) || (a.Scope != "" && !validScope(a.Scope)) {
			return bad()
		}
		identity, err := identityOf(actor, a.Project)
		if err != nil {
			return toolResult(id, nil, err)
		}
		m, err := s.Save(ctx, identity, Input{Text: text, Kind: a.Kind, Scope: a.Scope, Key: a.Key})
		return toolResult(id, m, err)
	case "memory_forget":
		idArg := strings.TrimSpace(a.ID)
		if idArg == "" {
			return bad()
		}
		return toolResult(id, map[string]any{"ok": true, "id": idArg, "forgotten": true}, s.Forget(ctx, actor, idArg))
	case "memory_context":
		identity, err := identityOf(actor, a.Project)
		if err != nil {
			return toolResult(id, nil, err)
		}
		defaults := map[string]string{KindProfile: ScopeGlobal, KindPreference: ScopeGlobal, KindRule: ScopeGlobal, KindReference: ScopeProject, KindFact: ScopeProject, KindProcedure: ScopeProject, KindEpisode: ScopeProject}
		return mcpstdio.OK(id, mcpText(map[string]any{
			"identity": identity, "scopes": map[string]string{"global": "Visible to every actor.", "project": "Visible to actors bound to the same project.", "agent": "Visible only to the same agent."},
			"defaultScopeByKind": defaults, "defaultSearchScope": "all",
		}, false))
	default:
		return mcpstdio.Fail(id, -32602, "unknown tool")
	}
}
