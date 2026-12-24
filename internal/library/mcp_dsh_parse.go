package library

import (
	"encoding/json"
	"strconv"
	"strings"

	"gopkg.in/yaml.v3"
)

// ============================================================================
// DeepSeek Harness (dsh) cordis.patch.yml reader using gopkg.in/yaml.v3
// ============================================================================

func readDshMCPServersParsed(raw string) []parsedMCPServer {
	var root yaml.Node
	if err := yaml.Unmarshal([]byte(raw), &root); err != nil || len(root.Content) == 0 {
		return nil
	}
	seq := root.Content[0]
	if seq.Kind != yaml.SequenceNode {
		return nil
	}
	var out []parsedMCPServer
	for _, entry := range seq.Content {
		if entry.Kind != yaml.MappingNode {
			continue
		}
		insertNode := yamlMapValue(entry, "insert")
		if insertNode == nil || insertNode.Kind != yaml.SequenceNode {
			continue
		}
		for _, plugin := range insertNode.Content {
			if parsed, ok := parseDshPluginNode(plugin); ok {
				out = append(out, parsed)
			}
		}
	}
	return out
}

func parseDshMCPItem(item []string) (parsedMCPServer, bool) {
	srvs := readDshMCPServersParsed(strings.Join(item, "\n"))
	if len(srvs) == 0 {
		return parsedMCPServer{}, false
	}
	return srvs[0], true
}

func parseDshPluginNode(plugin *yaml.Node) (parsedMCPServer, bool) {
	var p parsedMCPServer
	if plugin == nil || plugin.Kind != yaml.MappingNode {
		return p, false
	}
	nameNode := yamlMapValue(plugin, "name")
	if nameNode == nil || nameNode.Value != "@deepseek-ai/dsh-mcp-client" {
		return p, false
	}
	cfg := yamlMapValue(plugin, "config")
	if cfg == nil || cfg.Kind != yaml.MappingNode {
		return p, false
	}
	srv := &p.Server
	if n := yamlMapValue(cfg, "serverName"); n != nil {
		srv.Name = strings.TrimSpace(n.Value)
	}
	if n := yamlMapValue(cfg, "transport"); n != nil {
		switch strings.ToLower(strings.TrimSpace(n.Value)) {
		case "streamable-http", "http":
			srv.Transport = "http"
		case "sse":
			srv.Transport = "sse"
		default:
			srv.Transport = "stdio"
		}
	}
	if n := yamlMapValue(cfg, "command"); n != nil {
		srv.Command = n.Value
	}
	if n := yamlMapValue(cfg, "url"); n != nil {
		srv.URL = n.Value
	}
	if n := yamlMapValue(cfg, "args"); n != nil {
		if n.Kind != yaml.SequenceNode {
			p.ParseIncomplete = true
		} else {
			for _, a := range n.Content {
				if a.Kind != yaml.ScalarNode || a.Tag == "!!js" {
					p.ParseIncomplete = true
					continue
				}
				srv.Args = append(srv.Args, a.Value)
			}
		}
	}
	if n := yamlMapValue(cfg, "toolCallTimeoutMs"); n != nil {
		if ms, err := strconv.Atoi(strings.TrimSpace(n.Value)); err == nil && ms >= 0 {
			srv.CallTimeout = ms / 1000
		} else {
			p.ParseIncomplete = true
		}
	}
	if n := yamlMapValue(cfg, "env"); n != nil {
		if mp, inc := yamlKVMap(n); inc {
			p.ParseIncomplete = true
		} else if len(mp) > 0 {
			srv.Env = mp
		}
	}
	if n := yamlMapValue(cfg, "headers"); n != nil {
		if mp, inc := yamlKVMap(n); inc {
			p.ParseIncomplete = true
		} else if len(mp) > 0 {
			srv.Headers = mp
		}
	}
	if srv.Name == "" || (srv.Command == "" && srv.URL == "") {
		return p, false
	}
	if srv.Transport == "" {
		srv.Transport = normalizeTransport(*srv)
	}
	return p, true
}

func yamlMapValue(mp *yaml.Node, key string) *yaml.Node {
	if mp == nil || mp.Kind != yaml.MappingNode {
		return nil
	}
	for i := 0; i+1 < len(mp.Content); i += 2 {
		if mp.Content[i].Value == key {
			return mp.Content[i+1]
		}
	}
	return nil
}

func yamlKVMap(node *yaml.Node) (map[string]string, bool) {
	if node == nil || node.Kind != yaml.MappingNode {
		return nil, true
	}
	out := make(map[string]string, len(node.Content)/2)
	inc := false
	for i := 0; i+1 < len(node.Content); i += 2 {
		k := node.Content[i].Value
		vn := node.Content[i+1]
		if vn.Tag == "!!js" {
			if decoded, ok := decodeDshJSExpr(vn.Value); ok {
				out[k] = decoded
				continue
			}
			inc = true
			continue
		}
		if vn.Kind != yaml.ScalarNode {
			inc = true
			continue
		}
		out[k] = vn.Value
	}
	return out, inc
}

// decodeDshJSExpr strictly reverses dshYAMLValNode for:
//   - process.env.VAR
//   - "lit" + (process.env.VAR ?? "") + ...
//
// Any other JS expression returns ("", false) so ParseIncomplete stays true.
func decodeDshJSExpr(expr string) (string, bool) {
	s := strings.TrimSpace(expr)
	if varName, ok := strings.CutPrefix(s, "process.env."); ok && isSimpleEnvIdent(varName) {
		return "${" + varName + "}", true
	}
	var out strings.Builder
	hasEnvRef := false
	i := 0
	for {
		for i < len(s) && (s[i] == ' ' || s[i] == '\t' || s[i] == '\n' || s[i] == '\r') {
			i++
		}
		if i >= len(s) {
			return "", false
		}
		switch s[i] {
		case '"':
			end := i + 1
			escaped := false
			for end < len(s) {
				c := s[end]
				if escaped {
					escaped = false
					end++
					continue
				}
				if c == '\\' {
					escaped = true
					end++
					continue
				}
				if c == '"' {
					break
				}
				end++
			}
			if end >= len(s) || s[end] != '"' {
				return "", false
			}
			var lit string
			if err := json.Unmarshal([]byte(s[i:end+1]), &lit); err != nil {
				return "", false
			}
			out.WriteString(lit)
			i = end + 1
		case '(':
			closeIdx := strings.IndexByte(s[i:], ')')
			if closeIdx < 0 {
				return "", false
			}
			inner := strings.TrimSpace(s[i+1 : i+closeIdx])
			rest, ok := strings.CutPrefix(inner, "process.env.")
			if !ok {
				return "", false
			}
			lhs, rhs, ok := strings.Cut(rest, "??")
			if !ok || strings.TrimSpace(rhs) != `""` {
				return "", false
			}
			varName := strings.TrimSpace(lhs)
			if !isSimpleEnvIdent(varName) {
				return "", false
			}
			out.WriteString("${")
			out.WriteString(varName)
			out.WriteByte('}')
			hasEnvRef = true
			i += closeIdx + 1
		default:
			return "", false
		}
		for i < len(s) && (s[i] == ' ' || s[i] == '\t' || s[i] == '\n' || s[i] == '\r') {
			i++
		}
		if i == len(s) {
			break
		}
		if s[i] != '+' {
			return "", false
		}
		i++
	}
	if !hasEnvRef {
		return "", false
	}
	return out.String(), true
}

func isSimpleEnvIdent(s string) bool {
	if s == "" {
		return false
	}
	for i := 0; i < len(s); i++ {
		c := s[i]
		isAlpha := (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || c == '_'
		isDigit := c >= '0' && c <= '9'
		if i == 0 && !isAlpha {
			return false
		}
		if !isAlpha && !isDigit {
			return false
		}
	}
	return true
}
