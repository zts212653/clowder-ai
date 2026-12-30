package runtime

import (
	"encoding/json"
	"fmt"
	"path/filepath"
	"sort"
	"strings"
)

type codexItemPayload struct {
	ID                string          `json:"id"`
	Type              string          `json:"type"`
	Text              string          `json:"text"`
	Command           string          `json:"command"`
	Path              string          `json:"path"`
	Server            string          `json:"server"`
	Tool              string          `json:"tool"`
	Arguments         json.RawMessage `json:"arguments"`
	Result            json.RawMessage `json:"result"`
	Error             json.RawMessage `json:"error"`
	AggregatedOutput  string          `json:"aggregatedOutput"`
	ExitCode          *int            `json:"exitCode"`
	Status            string          `json:"status"`
	Prompt            string          `json:"prompt"`
	Model             string          `json:"model"`
	ReasoningEffort   string          `json:"reasoningEffort"`
	ReceiverThreadIDs []string        `json:"receiverThreadIds"`
	AgentsStates      map[string]struct {
		Status  string `json:"status"`
		Message string `json:"message"`
	} `json:"agentsStates"`
	AgentPath     string `json:"agentPath"`
	AgentThreadID string `json:"agentThreadId"`
	Kind          string `json:"kind"`
	Changes       []struct {
		Path string `json:"path"`
		Kind any    `json:"kind"`
		Diff string `json:"diff"`
	} `json:"changes"`
}

func (p *codexAppServerParser) emitToolUseOnce(itemID, toolName, toolInput string, emit func(Event)) {
	if itemID != "" && p.emittedToolIDs[itemID] {
		return
	}
	if itemID != "" {
		p.emittedToolIDs[itemID] = true
	}
	emit(Event{
		Kind:      EventToolUse,
		ToolUseID: itemID,
		ToolName:  toolName,
		ToolInput: toolInput,
	})
}

func codexMCPToolName(server, tool string) string {
	toolName := strings.TrimSpace(tool)
	if srv := strings.TrimSpace(server); srv != "" && toolName != "" {
		toolName = srv + ":" + toolName
	}
	if toolName == "" {
		toolName = "mcp_tool"
	}
	return toolName
}

func (p *codexAppServerParser) handleItemStarted(params json.RawMessage, emit func(Event)) {
	var v struct {
		Item codexItemPayload `json:"item"`
	}
	if json.Unmarshal(params, &v) != nil {
		return
	}
	it := v.Item
	switch it.Type {
	case "commandExecution", "command_execution":
		p.emitToolUseOnce(it.ID, "shell", it.Command, emit)
	case "imageView", "image_view":
		inJSON, _ := json.Marshal(map[string]string{"path": it.Path})
		p.emitToolUseOnce(it.ID, "view_image", string(inJSON), emit)
	case "mcpToolCall", "mcp_tool_call":
		p.emitToolUseOnce(it.ID, codexMCPToolName(it.Server, it.Tool), compactJSONOrEmpty(it.Arguments), emit)
	case "collabAgentToolCall", "collab_agent_tool_call":
		p.emitToolUseOnce(
			it.ID,
			codexCollabToolName(it.Tool),
			buildCodexCollabToolInput(it.Tool, it.Prompt, it.Model, it.ReasoningEffort, it.ReceiverThreadIDs),
			emit,
		)
	case "subAgentActivity", "sub_agent_activity":
		p.emitToolUseOnce(
			it.ID,
			"subagent:activity",
			buildCodexSubAgentActivityInput(it.AgentPath, it.Kind, it.Model, it.ReasoningEffort),
			emit,
		)
	case "contextCompaction", "context_compaction":
		p.activeCompactItemID = firstNonEmptyStr(it.ID, "codex-compaction")
		p.compactedByItem = false
		emit(Event{
			Kind:            EventCompaction,
			CompactionPhase: "start",
		})
	}
}

func (p *codexAppServerParser) handleItemProgress(method string, params json.RawMessage, emit func(Event)) {
	switch method {
	case "item/commandExecution/outputDelta", "item/command_execution/output_delta":
		var v struct {
			ItemID string `json:"itemId"`
			Delta  string `json:"delta"`
		}
		if json.Unmarshal(params, &v) == nil && (v.Delta != "" || v.ItemID != "") {
			emit(Event{
				Kind:              EventToolProgress,
				ToolUseID:         v.ItemID,
				ToolName:          "shell",
				ToolOutput:        v.Delta,
				ToolOutputReplace: false,
			})
		}
	case "item/fileChange/outputDelta", "item/file_change/output_delta":
		var v struct {
			ItemID string `json:"itemId"`
			Delta  string `json:"delta"`
		}
		if json.Unmarshal(params, &v) == nil && (v.Delta != "" || v.ItemID != "") {
			emit(Event{
				Kind:              EventToolProgress,
				ToolUseID:         v.ItemID,
				ToolName:          "file_change",
				ToolOutput:        v.Delta,
				ToolOutputReplace: false,
			})
		}
	case "item/mcpToolCall/progress", "item/mcp_tool_call/progress":
		var v struct {
			ItemID  string `json:"itemId"`
			Message string `json:"message"`
		}
		if json.Unmarshal(params, &v) == nil && (v.Message != "" || v.ItemID != "") {
			out := strings.TrimSpace(v.Message)
			if out != "" {
				out += "\n"
			}
			emit(Event{
				Kind:              EventToolProgress,
				ToolUseID:         v.ItemID,
				ToolOutput:        out,
				ToolOutputReplace: false,
			})
		}
	}
}

func (p *codexAppServerParser) handleItemCompleted(params json.RawMessage, emit func(Event)) {
	var v struct {
		Item codexItemPayload `json:"item"`
	}
	if json.Unmarshal(params, &v) != nil {
		return
	}
	it := v.Item
	switch it.Type {
	case "commandExecution", "command_execution":
		p.handleCompletedCommand(it, emit)
	case "imageView", "image_view":
		p.handleCompletedImageView(it, emit)
	case "mcpToolCall", "mcp_tool_call":
		p.handleCompletedMCPToolCall(it, emit)
	case "fileChange", "file_change":
		p.handleCompletedFileChange(it, emit)
	case "collabAgentToolCall", "collab_agent_tool_call":
		p.handleCompletedCollabAgentToolCall(it, emit)
	case "subAgentActivity", "sub_agent_activity":
		p.handleCompletedSubAgentActivity(it, emit)
	case "contextCompaction", "context_compaction":
		p.activeCompactItemID = ""
		p.compactedByItem = true
		ok := !strings.EqualFold(it.Status, "failed") && !strings.EqualFold(it.Status, "error")
		errMsg := ""
		if !ok {
			errMsg = firstNonEmptyStr(compactJSONOrEmpty(it.Error), "上下文压缩失败")
		}
		emit(Event{
			Kind:              EventCompaction,
			CompactionPhase:   "end",
			CompactionSuccess: ok,
			Err:               errMsg,
		})
	case "agentMessage", "agent_message":
		if it.Text != "" && !p.streamedItems[it.ID] {
			txt := it.Text
			if p.emittedAgentMsg {
				txt = "\n\n" + txt
			}
			p.emittedAgentMsg = true
			emit(Event{Kind: EventTextDelta, Text: txt})
		}
	}
}

func (p *codexAppServerParser) handleCompletedCommand(it codexItemPayload, emit func(Event)) {
	status := "ok"
	if (it.ExitCode != nil && *it.ExitCode != 0) || it.Status == "failed" || it.Status == "declined" {
		status = "error"
	}
	emit(Event{
		Kind:         EventToolResult,
		ToolUseID:    it.ID,
		ToolName:     "shell",
		ToolOutput:   it.AggregatedOutput,
		ToolStatus:   status,
		ToolExitCode: it.ExitCode,
	})
}

func (p *codexAppServerParser) handleCompletedImageView(it codexItemPayload, emit func(Event)) {
	inJSON, _ := json.Marshal(map[string]string{"path": it.Path})
	p.emitToolUseOnce(it.ID, "view_image", string(inJSON), emit)
	var imgs []ToolImage
	if pth := strings.TrimSpace(it.Path); pth != "" {
		imgs = append(imgs, ToolImage{
			Path: pth,
			Name: filepath.Base(pth),
		})
	}
	emit(Event{
		Kind:       EventToolResult,
		ToolUseID:  it.ID,
		ToolName:   "view_image",
		ToolStatus: "ok",
		ToolImages: imgs,
	})
}

func (p *codexAppServerParser) handleCompletedMCPToolCall(it codexItemPayload, emit func(Event)) {
	toolName := codexMCPToolName(it.Server, it.Tool)
	p.emitToolUseOnce(it.ID, toolName, compactJSONOrEmpty(it.Arguments), emit)
	status := "ok"
	if it.Status == "failed" || it.Status == "declined" || it.Status == "error" {
		status = "error"
	}
	out, imgs := extractToolResultTextAndImages(it.Result)
	if status == "error" && out == "" {
		out, _ = extractToolResultTextAndImages(it.Error)
		if out == "" {
			out = compactJSONOrEmpty(it.Error)
		}
	}
	if out == "" && len(imgs) == 0 {
		out = compactJSONOrEmpty(it.Result)
	}
	emit(Event{
		Kind:       EventToolResult,
		ToolUseID:  it.ID,
		ToolName:   toolName,
		ToolOutput: out,
		ToolStatus: status,
		ToolImages: imgs,
	})
}

func (p *codexAppServerParser) handleCompletedFileChange(it codexItemPayload, emit func(Event)) {
	paths := make([]string, 0, len(it.Changes))
	diffs := make([]string, 0, len(it.Changes))
	for _, ch := range it.Changes {
		paths = append(paths, fmt.Sprintf("%v %s", ch.Kind, ch.Path))
		if strings.TrimSpace(ch.Diff) != "" {
			diffs = append(diffs, ch.Diff)
		}
	}
	emit(Event{
		Kind:      EventToolUse,
		ToolUseID: it.ID,
		ToolName:  "file_change",
		ToolInput: strings.Join(paths, ", "),
	})
	status := "ok"
	if it.Status == "failed" || it.Status == "declined" {
		status = "error"
	}
	emit(Event{
		Kind:       EventToolResult,
		ToolUseID:  it.ID,
		ToolName:   "file_change",
		ToolOutput: strings.Join(diffs, "\n\n"),
		ToolStatus: status,
	})
}

func (p *codexAppServerParser) handleCompletedCollabAgentToolCall(it codexItemPayload, emit func(Event)) {
	toolName := codexCollabToolName(it.Tool)
	p.emitToolUseOnce(
		it.ID,
		toolName,
		buildCodexCollabToolInput(it.Tool, it.Prompt, it.Model, it.ReasoningEffort, it.ReceiverThreadIDs),
		emit,
	)
	status := "ok"
	if it.Status == "failed" || it.Status == "interrupted" || it.Status == "error" {
		status = "error"
	}
	var lines []string
	if len(it.AgentsStates) > 0 {
		ids := make([]string, 0, len(it.AgentsStates))
		for id := range it.AgentsStates {
			ids = append(ids, id)
		}
		sortStrings(ids)
		for _, id := range ids {
			st := it.AgentsStates[id]
			shortID := id
			if len(shortID) > 8 {
				shortID = shortID[:8]
			}
			msg := strings.TrimSpace(st.Message)
			if msg != "" {
				lines = append(lines, fmt.Sprintf("%s [%s]: %s", shortID, st.Status, msg))
			} else if st.Status != "" {
				lines = append(lines, fmt.Sprintf("%s [%s]", shortID, st.Status))
			}
		}
	}
	emit(Event{
		Kind:       EventToolResult,
		ToolUseID:  it.ID,
		ToolName:   toolName,
		ToolOutput: strings.Join(lines, "\n"),
		ToolStatus: status,
	})
}

func (p *codexAppServerParser) handleCompletedSubAgentActivity(it codexItemPayload, emit func(Event)) {
	p.emitToolUseOnce(
		it.ID,
		"subagent:activity",
		buildCodexSubAgentActivityInput(it.AgentPath, it.Kind, it.Model, it.ReasoningEffort),
		emit,
	)
	status := "ok"
	if strings.EqualFold(it.Kind, "interrupted") {
		status = "error"
	}
	emit(Event{
		Kind:       EventToolResult,
		ToolUseID:  it.ID,
		ToolName:   "subagent:activity",
		ToolOutput: formatCodexSubAgentActivitySummary(it.AgentPath, it.Kind),
		ToolStatus: status,
	})
}

func sortStrings(ss []string) { sort.Strings(ss) }

func codexCollabToolName(tool string) string {
	t := strings.TrimSpace(tool)
	if t == "" {
		return "subagent"
	}
	return "subagent:" + t
}

func buildCodexCollabToolInput(tool, prompt, model, effort string, receivers []string) string {
	m := map[string]any{}
	if t := strings.TrimSpace(tool); t != "" {
		m["tool"] = t
	}
	if p := strings.TrimSpace(prompt); p != "" {
		m["prompt"] = p
	}
	if md := strings.TrimSpace(model); md != "" {
		m["model"] = md
	}
	if ef := strings.TrimSpace(effort); ef != "" {
		m["reasoningEffort"] = ef
	}
	if len(receivers) > 0 {
		m["receiverThreadIds"] = receivers
	}
	if len(m) == 0 {
		return ""
	}
	b, err := json.Marshal(m)
	if err != nil {
		return ""
	}
	return string(b)
}

func buildCodexSubAgentActivityInput(agentPath, kind, model, effort string) string {
	m := map[string]any{}
	if p := strings.TrimSpace(agentPath); p != "" {
		m["agentPath"] = p
	}
	if k := strings.TrimSpace(kind); k != "" {
		m["kind"] = k
	}
	if md := strings.TrimSpace(model); md != "" {
		m["model"] = md
	}
	if ef := strings.TrimSpace(effort); ef != "" {
		m["reasoningEffort"] = ef
	}
	if len(m) == 0 {
		return ""
	}
	b, err := json.Marshal(m)
	if err != nil {
		return ""
	}
	return string(b)
}

func formatCodexSubAgentActivitySummary(agentPath, kind string) string {
	label := strings.TrimSpace(agentPath)
	if label == "" {
		label = "子代理"
	}
	switch strings.ToLower(strings.TrimSpace(kind)) {
	case "started":
		return label + " 已启动"
	case "interacted":
		return label + " 已交互"
	case "interrupted":
		return label + " 已中断"
	case "completed":
		return label + " 已完成"
	default:
		if k := strings.TrimSpace(kind); k != "" {
			return label + " · " + k
		}
		return label
	}
}
