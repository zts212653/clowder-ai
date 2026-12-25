package main

import (
	"encoding/json"
	"fmt"
	"github.com/meow-club/clowder-ai-air/internal/companion"
	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/store"
	"io"
	"os"
	"strings"
)

type evolutionDraft struct {
	TargetType, TargetID, Field, AfterText string
	BaseVersion                            int64
	Delete                                 bool
	Sources, Evidences                     []string
}

func evolutionProposalEnv() string { return strings.TrimSpace(os.Getenv("CLOWDER_AGENT_ID")) }

func submitEvolutionDraft(apiBase string, d evolutionDraft, out io.Writer, asJSON bool) (store.Approval, error) {
	topicID := strings.TrimSpace(os.Getenv("CLOWDER_TOPIC_ID"))
	if topicID == "" {
		return store.Approval{}, fmt.Errorf("Agent 写入必须携带 CLOWDER_TOPIC_ID 以提交 evolution.apply 提案")
	}
	payload := map[string]any{"targetType": d.TargetType, "targetId": d.TargetID, "baseVersion": d.BaseVersion}
	if d.Field != "" {
		payload["field"] = d.Field
	}
	if d.Delete {
		payload["delete"] = true
	} else {
		payload["afterText"] = d.AfterText
	}
	if len(d.Sources) > 0 {
		payload["sources"] = d.Sources
	}
	evidences := make([]map[string]any, 0, len(d.Evidences))
	for _, raw := range d.Evidences {
		topic, message, ok := strings.Cut(strings.TrimSpace(raw), ":")
		if !ok || strings.TrimSpace(topic) == "" || strings.TrimSpace(message) == "" {
			return store.Approval{}, fmt.Errorf("--evidence 需为 <topicId>:<messageId> 形式")
		}
		evidences = append(evidences, map[string]any{"topicId": strings.TrimSpace(topic), "messageId": strings.TrimSpace(message)})
	}
	if len(evidences) > 0 {
		payload["evidence"] = evidences
	}
	if scope := dedupeNonEmptyStrings(strings.Split(os.Getenv("CLOWDER_EVIDENCE_TOPICS"), ",")); len(scope) > 0 {
		payload["scopeTopics"] = scope
		if since := strings.TrimSpace(os.Getenv("CLOWDER_EVIDENCE_SINCE")); since != "" {
			payload["evidenceSince"] = since
		}
	}
	created, err := postApprovalRequest(apiBase, map[string]any{
		"topicId": topicID, "fromAgentId": strings.TrimSpace(os.Getenv("CLOWDER_AGENT_ID")),
		"kind": store.ApprovalKindAction, "actionType": engine.ActionEvolutionApply, "payload": payload,
	})
	if err != nil {
		return store.Approval{}, err
	}
	if asJSON {
		enc := json.NewEncoder(out)
		enc.SetIndent("", "  ")
		return created, enc.Encode(created)
	}
	fmt.Fprintln(out, formatApprovalProposalResult(created))
	return created, nil
}
func formatApprovalProposalResult(created store.Approval) string {
	if created.Status == store.ApprovalApproved && created.ExecStatus == store.ApprovalExecSucceeded {
		if created.ExecSummary != "" {
			return fmt.Sprintf("已自动应用进化提案（id=%s）：%s", created.ID, created.ExecSummary)
		}
		return fmt.Sprintf("已自动应用进化提案（id=%s）", created.ID)
	}
	if created.Status == store.ApprovalApproved && created.ExecStatus == store.ApprovalExecFailed {
		return fmt.Sprintf("自动进化执行失败（id=%s）", created.ID)
	}
	return fmt.Sprintf("已提交审批提案（id=%s, action=%s, status=%s）：%s（等待人类批准）", created.ID, created.ActionType, created.Status, created.Title)
}
func fetchAgentByID(apiBase, id string) (store.Agent, error) {
	var resp struct {
		Agents []store.Agent `json:"agents"`
	}
	if err := companionDoJSON("GET", apiBase+"/api/v1/agents", nil, nil, &resp); err != nil {
		return store.Agent{}, err
	}
	for _, a := range resp.Agents {
		if a.ID == id {
			return a, nil
		}
	}
	return store.Agent{}, fmt.Errorf("agent %q not found", id)
}
func fetchCompanionMemory(apiBase, id string) (companion.Memory, error) {
	var snap companion.Snapshot
	if err := companionDoJSON("GET", apiBase+"/api/v1/companion", nil, nil, &snap); err != nil {
		return companion.Memory{}, err
	}
	for _, m := range snap.Memories {
		if m.ID == id {
			return m, nil
		}
	}
	return companion.Memory{}, fmt.Errorf("memory %q not found", id)
}
func approvedAfterVersion(created store.Approval) int64 {
	if created.Status != store.ApprovalApproved {
		return 0
	}
	var result struct {
		AfterVersion int64 `json:"afterVersion"`
	}
	_ = json.Unmarshal([]byte(created.ExecResultJSON), &result)
	return result.AfterVersion
}
