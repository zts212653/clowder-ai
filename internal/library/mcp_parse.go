package library

import (
	"encoding/json"
	"errors"
	"maps"
	"math"
	"os"
	"slices"
	"strings"

	"github.com/BurntSushi/toml"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

type parsedMCPServer struct {
	Server          MCPServer
	ParseIncomplete bool
}

func readTargetMCPServersParsed(t *Target, path string) []parsedMCPServer {
	if t == nil {
		return nil
	}
	if t.ReadMCPHook != nil {
		if srvs, handled, err := t.ReadMCPHook(path); handled {
			if err != nil {
				return nil
			}
			out := make([]parsedMCPServer, 0, len(srvs))
			for _, srv := range srvs {
				if strings.TrimSpace(srv.Name) == "" {
					continue
				}
				srv.Transport = normalizeTransport(srv)
				out = append(out, parsedMCPServer{Server: srv})
			}
			return out
		}
	}
	return readAgentMCPServersParsedWithKeyPath(path, t.MCPFormat, t.MCPKeyPath)
}

func readAgentMCPServersParsed(path string, format mcpFormat) []parsedMCPServer {
	return readAgentMCPServersParsedWithKeyPath(path, format, nil)
}

func readAgentMCPServersParsedWithKeyPath(path string, format mcpFormat, keyPath []string) []parsedMCPServer {
	raw, err := os.ReadFile(path)
	if err != nil || len(raw) == 0 {
		return nil
	}
	switch format {
	case fmtCodex, fmtGrok:
		return readTOMLMCPServersParsed(string(raw))
	case fmtDsh:
		return readDshMCPServersParsed(string(raw))
	default:
		return readJSONMCPServersParsed(raw, format, keyPath)
	}
}

func readJSONMCPServersParsed(raw []byte, format mcpFormat, keyPathOverride []string) []parsedMCPServer {
	var root map[string]any
	if err := json.Unmarshal(runtime.StripJSONC(raw), &root); err != nil {
		return nil
	}
	var cur any = root
	for _, k := range jsonMCPKeyPathFor(format, keyPathOverride) {
		mp, ok := cur.(map[string]any)
		if !ok {
			return nil
		}
		cur = mp[k]
	}
	servers, ok := cur.(map[string]any)
	if !ok {
		return nil
	}
	var out []parsedMCPServer
	for name, val := range servers {
		if item, ok := parseJSONMCPServerEntry(name, val, format); ok {
			out = append(out, item)
		}
	}
	return out
}

func parseJSONMCPServerEntry(name string, val any, format mcpFormat) (parsedMCPServer, bool) {
	mp, ok := val.(map[string]any)
	if !ok {
		return parsedMCPServer{}, false
	}
	item := parsedMCPServer{Server: MCPServer{Name: name}}
	srv := &item.Server
	if u := firstString(mp, "serverUrl", "httpUrl", "url"); u != "" {
		srv.URL = u
		t := strings.ToLower(firstString(mp, "type", "transport"))
		if t == "sse" || ((format == fmtGemini || format == fmtQwen) && mp["httpUrl"] == nil && mp["url"] != nil && t != "http") {
			srv.Transport = "sse"
		} else {
			srv.Transport = "http"
		}
		if rawHdr, exists := mp["headers"]; exists {
			hdr, inc := toStringMapChecked(rawHdr)
			srv.Headers = hdr
			if inc {
				item.ParseIncomplete = true
			}
		}
	} else {
		srv.Transport = "stdio"
		if cmdList, ok := mp["command"].([]any); ok && len(cmdList) > 0 {
			if c, ok := cmdList[0].(string); ok {
				srv.Command = c
			} else {
				item.ParseIncomplete = true
			}
			for _, a := range cmdList[1:] {
				if as, ok := a.(string); ok {
					srv.Args = append(srv.Args, as)
				} else {
					item.ParseIncomplete = true
				}
			}
		} else {
			srv.Command = firstString(mp, "command")
			if rawArgs, exists := mp["args"]; exists {
				args, inc := toStringSliceChecked(rawArgs)
				srv.Args = args
				if inc {
					item.ParseIncomplete = true
				}
			}
		}
		envKey := "env"
		if _, ok := mp["env"]; !ok {
			if _, ok2 := mp["environment"]; ok2 {
				envKey = "environment"
			}
		}
		if rawEnv, exists := mp[envKey]; exists {
			env, inc := toStringMapChecked(rawEnv)
			if len(env) > 0 {
				srv.Env = env
			}
			if inc {
				item.ParseIncomplete = true
			}
		}
	}
	if srv.Command == "" && srv.URL == "" {
		return parsedMCPServer{}, false
	}
	return item, true
}

func toStringSliceChecked(v any) ([]string, bool) {
	if v == nil {
		return nil, false
	}
	arr, ok := v.([]any)
	if !ok {
		return nil, true
	}
	var out []string
	inc := false
	for _, item := range arr {
		if s, ok := item.(string); ok {
			out = append(out, s)
		} else {
			inc = true
		}
	}
	return out, inc
}

func toStringMapChecked(v any) (map[string]string, bool) {
	if v == nil {
		return nil, false
	}
	mp, ok := v.(map[string]any)
	if !ok {
		return nil, true
	}
	out := make(map[string]string, len(mp))
	inc := false
	for k, val := range mp {
		if s, ok := val.(string); ok {
			out[k] = s
		} else {
			inc = true
		}
	}
	return out, inc
}

// ============================================================================
// TOML MCP Reader (Codex / Grok) using github.com/BurntSushi/toml
// ============================================================================

func readTOMLMCPServersParsed(raw string) []parsedMCPServer {
	raw = strings.TrimPrefix(raw, "\xef\xbb\xbf")
	var root map[string]any
	md, err := toml.Decode(raw, &root)
	if err != nil {
		return nil
	}
	servers, ok := root["mcp_servers"].(map[string]any)
	if !ok || len(servers) == 0 {
		return nil
	}

	seen := make(map[string]bool, len(servers))
	order := make([]string, 0, len(servers))
	for _, key := range md.Keys() {
		if len(key) >= 2 && key[0] == "mcp_servers" && !seen[key[1]] {
			seen[key[1]] = true
			order = append(order, key[1])
		}
	}
	if len(order) < len(servers) {
		for _, name := range slices.Sorted(maps.Keys(servers)) {
			if !seen[name] {
				order = append(order, name)
			}
		}
	}

	out := make([]parsedMCPServer, 0, len(order))
	for _, name := range order {
		if item, ok := parseTOMLMCPServerEntry(name, servers[name]); ok {
			out = append(out, item)
		}
	}
	return out
}

func parseTOMLMCPServerEntry(name string, val any) (parsedMCPServer, bool) {
	mp, ok := val.(map[string]any)
	if !ok {
		return parsedMCPServer{}, false
	}
	item := parsedMCPServer{Server: MCPServer{Name: name}}
	srv := &item.Server
	for _, k := range slices.Sorted(maps.Keys(mp)) {
		applyTOMLMCPValue(k, mp[k], srv, &item)
	}
	if srv.Command == "" && srv.URL == "" {
		return parsedMCPServer{}, false
	}
	return item, true
}

func applyTOMLMCPValue(k string, v any, srv *MCPServer, item *parsedMCPServer) {
	switch k {
	case "command":
		if s, ok := v.(string); ok {
			srv.Command = s
			srv.Transport = "stdio"
		} else {
			item.ParseIncomplete = true
		}
	case "url":
		if s, ok := v.(string); ok {
			srv.URL = s
			srv.Transport = "http"
		} else {
			item.ParseIncomplete = true
		}
	case "args":
		if arr, inc := toStringSliceChecked(v); inc {
			item.ParseIncomplete = true
		} else {
			srv.Args = arr
		}
	case "env":
		tbl, inc := toStringMapChecked(v)
		if inc {
			item.ParseIncomplete = true
		}
		mergeStringMap(&srv.Env, tbl, false)
	case "env_vars":
		arr, inc := toStringSliceChecked(v)
		if inc {
			item.ParseIncomplete = true
		}
		if len(arr) > 0 {
			dst := ensureMap(&srv.Env)
			for _, ev := range arr {
				if _, exists := dst[ev]; !exists {
					dst[ev] = "${" + ev + "}"
				}
			}
		}
	case "headers", "http_headers":
		tbl, inc := toStringMapChecked(v)
		if inc {
			item.ParseIncomplete = true
		}
		mergeStringMap(&srv.Headers, tbl, false)
	case "env_http_headers":
		tbl, inc := toStringMapChecked(v)
		if inc {
			item.ParseIncomplete = true
		}
		mergeStringMap(&srv.Headers, tbl, true)
	case "bearer_token_env_var":
		if envName, ok := v.(string); ok && envName != "" {
			ensureMap(&srv.Headers)["Authorization"] = "Bearer ${" + envName + "}"
		} else {
			item.ParseIncomplete = true
		}
	case "startup_timeout_sec":
		if n, ok := toNonNegInt(v); ok {
			srv.StartupTimeout = n
		} else {
			item.ParseIncomplete = true
		}
	case "tool_timeout_sec":
		if n, ok := toNonNegInt(v); ok {
			srv.CallTimeout = n
		} else {
			item.ParseIncomplete = true
		}
	default:
		// Unknown TOML fields/subtables would be dropped when syncTOMLMCPFile replaces the section.
		item.ParseIncomplete = true
	}
}

func ensureMap(dst *map[string]string) map[string]string {
	if *dst == nil {
		*dst = map[string]string{}
	}
	return *dst
}

func mergeStringMap(dst *map[string]string, src map[string]string, wrapEnvRef bool) {
	if len(src) == 0 {
		return
	}
	target := ensureMap(dst)
	for k, v := range src {
		if wrapEnvRef {
			target[k] = "${" + v + "}"
		} else {
			target[k] = v
		}
	}
}

func toNonNegInt(v any) (int, bool) {
	n, ok := v.(int64)
	if !ok || n < 0 || n > int64(math.MaxInt) {
		return 0, false
	}
	return int(n), true
}

func prepareMCPServerForUpsert(srv MCPServer) (MCPServer, error) {
	srv.Name = strings.TrimSpace(srv.Name)
	if err := validateServerName(srv.Name); err != nil {
		return MCPServer{}, err
	}
	if err := store.CheckMaxRunes("note", srv.Note, store.MaxSummaryRunes); err != nil {
		return MCPServer{}, err
	}
	if err := store.CheckMaxRunes("command", srv.Command, store.MaxSummaryRunes); err != nil {
		return MCPServer{}, err
	}
	if err := store.CheckMaxRunes("url", srv.URL, store.MaxSummaryRunes); err != nil {
		return MCPServer{}, err
	}
	transport, err := parseTransport(srv)
	if err != nil {
		return MCPServer{}, err
	}
	srv.Transport = transport
	if srv.Remote() {
		srv.URL = strings.TrimSpace(srv.URL)
		if err := validateMCPURL(srv.URL); err != nil {
			return MCPServer{}, err
		}
		srv.Command = ""
		srv.Args = nil
		srv.Env = nil
	} else {
		srv.Command = strings.TrimSpace(srv.Command)
		if srv.Command == "" {
			return MCPServer{}, errors.New("command is required for stdio MCP server")
		}
		srv.URL = ""
		srv.Headers = nil
	}
	if normRoute, err := NormalizeRouteMode(srv.RouteMode); err != nil {
		return MCPServer{}, err
	} else {
		srv.RouteMode = normRoute
	}
	srv.Agents = resourceAgents(srv.Agents, srv.AllAgents)
	if err := rejectRedactedPlaceholders(srv); err != nil {
		return MCPServer{}, err
	}
	return srv, nil
}
