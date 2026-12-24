package library

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"

	"gopkg.in/yaml.v3"
)

// ============================================================================
// DeepSeek Harness (dsh) cordis.patch.yml surgical block editor
// ============================================================================

func yamlStrNode(v string) *yaml.Node {
	return &yaml.Node{Kind: yaml.ScalarNode, Tag: "!!str", Value: v}
}

func dshYAMLValNode(v string) *yaml.Node {
	if m := envRefWhole.FindStringSubmatch(v); m != nil {
		return &yaml.Node{Kind: yaml.ScalarNode, Tag: "!!js", Value: "process.env." + m[1]}
	}
	if envRefAny.MatchString(v) {
		var parts []string
		last := 0
		for _, loc := range envRefAny.FindAllStringSubmatchIndex(v, -1) {
			if loc[0] > last {
				lit, _ := json.Marshal(v[last:loc[0]])
				parts = append(parts, string(lit))
			}
			varName := v[loc[2]:loc[3]]
			parts = append(parts, "(process.env."+varName+` ?? "")`)
			last = loc[1]
		}
		if last < len(v) {
			lit, _ := json.Marshal(v[last:])
			parts = append(parts, string(lit))
		}
		return &yaml.Node{Kind: yaml.ScalarNode, Tag: "!!js", Value: strings.Join(parts, " + ")}
	}
	return yamlStrNode(v)
}

func yamlKVMapNode(m map[string]string) *yaml.Node {
	mp := &yaml.Node{Kind: yaml.MappingNode}
	for _, k := range sortedKeys(m) {
		mp.Content = append(mp.Content, yamlStrNode(k), dshYAMLValNode(m[k]))
	}
	return mp
}

func dshPluginNodeMeta(plugin, entry *yaml.Node) (serverName string, isMCPClient, managed bool) {
	if plugin == nil || plugin.Kind != yaml.MappingNode {
		return "", false, false
	}
	nameNode := yamlMapValue(plugin, "name")
	if nameNode == nil || nameNode.Value != "@deepseek-ai/dsh-mcp-client" {
		return "", false, false
	}
	if cfg := yamlMapValue(plugin, "config"); cfg != nil && cfg.Kind == yaml.MappingNode {
		if sn := yamlMapValue(cfg, "serverName"); sn != nil {
			serverName = strings.TrimSpace(sn.Value)
		}
	}
	if idNode := yamlMapValue(plugin, "id"); idNode != nil {
		idVal := strings.TrimSpace(idNode.Value)
		if strings.HasPrefix(idVal, "clowder-mcp-") || strings.HasPrefix(idVal, "magpie-mcp-") {
			managed = true
		}
	}
	comments := plugin.HeadComment + "\n"
	if entry != nil {
		comments += entry.HeadComment
	}
	if strings.Contains(comments, "# clowder") || strings.Contains(comments, "# magpie") {
		managed = true
	}
	return serverName, true, managed
}

func renderDshPluginNode(s MCPServer) (*yaml.Node, error) {
	if err := validateMCPForFormat(fmtDsh, s); err != nil {
		return nil, err
	}
	cfg := &yaml.Node{
		Kind: yaml.MappingNode,
		Content: []*yaml.Node{
			yamlStrNode("serverName"), yamlStrNode(s.Name),
		},
	}
	if s.Remote() {
		cfg.Content = append(cfg.Content,
			yamlStrNode("transport"), yamlStrNode("streamable-http"),
			yamlStrNode("url"), yamlStrNode(s.URL),
		)
		if len(s.Headers) > 0 {
			cfg.Content = append(cfg.Content, yamlStrNode("headers"), yamlKVMapNode(s.Headers))
		}
	} else {
		argsNode := &yaml.Node{Kind: yaml.SequenceNode, Style: yaml.FlowStyle}
		for _, a := range s.Args {
			argsNode.Content = append(argsNode.Content, yamlStrNode(a))
		}
		cfg.Content = append(cfg.Content,
			yamlStrNode("transport"), yamlStrNode("stdio"),
			yamlStrNode("command"), yamlStrNode(s.Command),
			yamlStrNode("args"), argsNode,
		)
		if len(s.Env) > 0 {
			cfg.Content = append(cfg.Content, yamlStrNode("env"), yamlKVMapNode(s.Env))
		}
	}
	if s.CallTimeout > 0 {
		cfg.Content = append(cfg.Content,
			yamlStrNode("toolCallTimeoutMs"),
			&yaml.Node{Kind: yaml.ScalarNode, Tag: "!!int", Value: strconv.Itoa(s.CallTimeout * 1000)},
		)
	}
	return &yaml.Node{
		Kind:        yaml.MappingNode,
		HeadComment: "# clowder",
		Content: []*yaml.Node{
			yamlStrNode("id"), yamlStrNode("clowder-mcp-" + s.Name),
			yamlStrNode("name"), yamlStrNode("@deepseek-ai/dsh-mcp-client"),
			yamlStrNode("config"), cfg,
		},
	}, nil
}

func newDshInsertEntry(plugin *yaml.Node) *yaml.Node {
	return &yaml.Node{
		Kind: yaml.MappingNode,
		Content: []*yaml.Node{
			{Kind: yaml.ScalarNode, Value: "insert"},
			{Kind: yaml.SequenceNode, Content: []*yaml.Node{plugin}},
		},
	}
}

func (m *Manager) collectDshUnmanagedNames(seq *yaml.Node, opts mcpSyncOpts) map[string]bool {
	unmanaged := map[string]bool{}
	if opts.allowOverwriteUnmanaged || seq == nil {
		return unmanaged
	}
	for _, entry := range seq.Content {
		if entry.Kind != yaml.MappingNode {
			continue
		}
		insertNode := yamlMapValue(entry, "insert")
		if insertNode == nil || insertNode.Kind != yaml.SequenceNode {
			continue
		}
		for _, plugin := range insertNode.Content {
			srvName, isMCP, managed := dshPluginNodeMeta(plugin, entry)
			if !isMCP || srvName == "" || managed || strings.EqualFold(srvName, RouterEntryName) {
				continue
			}
			if isBuiltinMCPName(srvName) {
				if parsed, ok := parseDshPluginNode(plugin); ok && m.isBuiltinMCPResidual(parsed.Server) {
					continue
				}
			}
			unmanaged[srvName] = true
		}
	}
	return unmanaged
}

func (m *Manager) detectDshUnmanagedConflicts(path string, desired map[string]MCPServer) []unmanagedMCPConflict {
	raw, err := os.ReadFile(path)
	if err != nil || strings.TrimSpace(string(raw)) == "" {
		return nil
	}
	var doc yaml.Node
	if err := yaml.Unmarshal(raw, &doc); err != nil || len(doc.Content) == 0 || doc.Content[0].Kind != yaml.SequenceNode {
		return nil
	}
	unmanaged := m.collectDshUnmanagedNames(doc.Content[0], mcpSyncOpts{})
	if len(unmanaged) == 0 {
		return nil
	}
	names := make([]string, 0, len(desired))
	for n := range desired {
		names = append(names, n)
	}
	sort.Strings(names)
	var conflicts []unmanagedMCPConflict
	for _, n := range names {
		if !unmanaged[n] {
			continue
		}
		if validateMCPForFormat(fmtDsh, desired[n]) != nil {
			continue
		}
		conflicts = append(conflicts, unmanagedMCPConflict{name: n, path: path})
	}
	return conflicts
}

func (m *Manager) syncDshMCPFile(path string, desired map[string]MCPServer, owned map[string]bool, opts mcpSyncOpts) (mcpFileSyncResult, error) {
	raw, err := os.ReadFile(path)
	existed := err == nil
	if err != nil && !os.IsNotExist(err) {
		return mcpFileSyncResult{}, err
	}
	if !existed && len(desired) == 0 {
		return mcpFileSyncResult{}, nil
	}

	orig := string(raw)
	var doc yaml.Node
	if strings.TrimSpace(orig) != "" {
		if err := yaml.Unmarshal([]byte(orig), &doc); err != nil {
			return mcpFileSyncResult{}, err
		}
	}
	if len(doc.Content) == 0 {
		doc.Kind = yaml.DocumentNode
		doc.Content = []*yaml.Node{{Kind: yaml.SequenceNode}}
	}
	seq := doc.Content[0]
	if seq.Kind != yaml.SequenceNode {
		return mcpFileSyncResult{}, fmt.Errorf("parse %s: expected YAML sequence", path)
	}

	unmanaged := m.collectDshUnmanagedNames(seq, opts)
	desiredNodes := map[string]*yaml.Node{}
	var written []string
	var conflicts []unmanagedMCPConflict
	names := make([]string, 0, len(desired))
	for n := range desired {
		names = append(names, n)
	}
	sort.Strings(names)
	for _, n := range names {
		node, rerr := renderDshPluginNode(desired[n])
		if rerr != nil {
			continue
		}
		if unmanaged[n] {
			conflicts = append(conflicts, unmanagedMCPConflict{name: n, path: path})
			continue
		}
		desiredNodes[n] = node
		written = append(written, n)
	}

	placed := map[string]bool{}
	didChange := false
	keptEntries := make([]*yaml.Node, 0, len(seq.Content)+len(written))

	for _, entry := range seq.Content {
		if entry.Kind != yaml.MappingNode {
			keptEntries = append(keptEntries, entry)
			continue
		}
		insertNode := yamlMapValue(entry, "insert")
		if insertNode == nil || insertNode.Kind != yaml.SequenceNode {
			keptEntries = append(keptEntries, entry)
			continue
		}
		nextPlugins := make([]*yaml.Node, 0, len(insertNode.Content))
		for _, plugin := range insertNode.Content {
			srvName, isMCP, managed := dshPluginNodeMeta(plugin, entry)
			if !isMCP {
				nextPlugins = append(nextPlugins, plugin)
				continue
			}
			if wantNode, ok := desiredNodes[srvName]; ok {
				if !placed[srvName] {
					nextPlugins = append(nextPlugins, wantNode)
					placed[srvName] = true
				}
				didChange = true
				continue
			}
			if (managed || opts.allowOverwriteUnmanaged) && owned[srvName] {
				didChange = true
				continue
			}
			nextPlugins = append(nextPlugins, plugin)
		}
		if len(nextPlugins) == 0 {
			didChange = true
			continue
		}
		insertNode.Content = nextPlugins
		keptEntries = append(keptEntries, entry)
	}

	for _, n := range written {
		if !placed[n] {
			keptEntries = append(keptEntries, newDshInsertEntry(desiredNodes[n]))
			didChange = true
		}
	}

	if !didChange {
		return mcpFileSyncResult{written: written, conflicts: conflicts}, nil
	}
	seq.Content = keptEntries

	var next string
	if len(keptEntries) == 0 && existed {
		next = "[]\n"
	} else {
		outBytes, merr := yaml.Marshal(&doc)
		if merr != nil {
			return mcpFileSyncResult{}, merr
		}
		next = string(outBytes)
	}

	if next == orig {
		return mcpFileSyncResult{written: written, conflicts: conflicts}, nil
	}
	if existed {
		if err := m.runMCPBackup(path, opts); err != nil {
			return mcpFileSyncResult{}, err
		}
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		return mcpFileSyncResult{}, err
	}
	if err := atomicWriteFile(path, []byte(next), 0o600); err != nil {
		return mcpFileSyncResult{}, err
	}
	return mcpFileSyncResult{written: written, changed: true, conflicts: conflicts}, nil
}
