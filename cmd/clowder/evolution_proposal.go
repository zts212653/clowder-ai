package main

import (
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"github.com/meow-club/clowder-ai-air/internal/companion"
	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/store"
	"io"
	"net/http"
	"net/url"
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

func createEvolutionProposal(apiBase string, d evolutionDraft) (store.Approval, error) {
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
	created, err := postApprovalRequest(apiBase, map[string]any{
		"topicId": topicID, "sourceMessageId": strings.TrimSpace(os.Getenv("CLOWDER_MESSAGE_ID")),
		"fromAgentId": strings.TrimSpace(os.Getenv("CLOWDER_AGENT_ID")),
		"kind":        store.ApprovalKindAction, "actionType": engine.ActionEvolutionApply, "payload": payload,
	})
	if err != nil {
		return store.Approval{}, err
	}
	return created, nil
}

func submitEvolutionDraft(apiBase string, d evolutionDraft, out io.Writer, asJSON bool) (store.Approval, error) {
	created, err := createEvolutionProposal(apiBase, d)
	if err != nil {
		if status, ok := evolutionSkipStatus(err); ok {
			if asJSON {
				enc := json.NewEncoder(out)
				enc.SetIndent("", "  ")
				_ = enc.Encode(map[string]any{"skipped": true, "status": status, "message": err.Error()})
			} else {
				fmt.Fprintln(out, formatEvolutionSkippedResult(status, err))
			}
			return store.Approval{}, nil
		}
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

func evolutionSkipStatus(err error) (int, bool) {
	var statusErr *apiStatusError
	if !errors.As(err, &statusErr) {
		return 0, false
	}
	switch statusErr.Status {
	case http.StatusForbidden, http.StatusConflict, http.StatusLocked:
		return statusErr.Status, true
	default:
		return 0, false
	}
}

type apiStatusError struct {
	Status  int
	Code    string
	Message string
}

func (e *apiStatusError) Error() string {
	if e == nil {
		return ""
	}
	return e.Message
}

func formatEvolutionSkippedResult(status int, err error) string {
	var statusErr *apiStatusError
	if errors.As(err, &statusErr) {
		switch statusErr.Code {
		case "evolution_locked", "evolution_pinned":
			return fmt.Sprintf("已锁定，已跳过：%s", err.Error())
		}
	}
	return fmt.Sprintf("已跳过：%s", err.Error())
}

func formatApprovalProposalResult(created store.Approval) string {
	if created.Status == store.ApprovalApproved && created.ExecStatus == store.ApprovalExecSucceeded {
		if created.ExecSummary != "" {
			return fmt.Sprintf("已自动应用进化提案（id=%s）：%s", created.ID, created.ExecSummary)
		}
		return fmt.Sprintf("已自动应用进化提案（id=%s）", created.ID)
	}
	if created.Status == store.ApprovalApproved && created.ExecStatus == store.ApprovalExecFailed {
		if created.ExecSummary != "" {
			return fmt.Sprintf("自动进化执行失败（id=%s）：%s", created.ID, created.ExecSummary)
		}
		return fmt.Sprintf("自动进化执行失败（id=%s）", created.ID)
	}
	if created.Status == store.ApprovalPending {
		return fmt.Sprintf("已提交审批授权卡（id=%s, action=%s, status=%s）：%s（等待人类批准）", created.ID, created.ActionType, created.Status, created.Title)
	}
	return fmt.Sprintf("未应用（id=%s, action=%s, status=%s）：%s", created.ID, created.ActionType, created.Status, created.Title)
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

func submitAgentProfileProposals(apiBase, agentID string, current store.Agent, patch store.AgentProfilePatch, evidences []string, asJSON bool, out io.Writer) error {
	baseVersion := current.Profile.Version
	if patch.ExpectedVersion != nil {
		baseVersion = *patch.ExpectedVersion
	}
	var sources []string
	if patch.Sources != nil {
		sources = *patch.Sources
	}
	type fieldPair struct {
		name string
		val  *string
	}
	fields := []fieldPair{
		{"summary", patch.Summary}, {"strengths", patch.Strengths}, {"cautions", patch.Cautions},
		{"personality", patch.Personality}, {"moments", patch.Moments},
	}
	nonEmpty := fields[:0]
	for _, f := range fields {
		if f.val != nil {
			nonEmpty = append(nonEmpty, f)
		}
	}
	if len(nonEmpty) == 0 {
		return fmt.Errorf("Agent 更新画像至少需要指定一个可进化字段")
	}
	for _, f := range nonEmpty {
		created, err := submitEvolutionDraft(apiBase, evolutionDraft{
			TargetType: "profile", TargetID: agentID, Field: f.name, AfterText: *f.val,
			BaseVersion: baseVersion, Sources: sources, Evidences: evidences,
		}, out, asJSON)
		if err != nil {
			return err
		}
		if v := approvedAfterVersion(created); v > 0 {
			baseVersion = v
		}
	}
	return nil
}

func submitAgentProfileClearProposals(apiBase, agentID string, current store.Agent, expectedVersion *int64, evidences []string, asJSON bool, out io.Writer) error {
	baseVersion := current.Profile.Version
	if expectedVersion != nil {
		baseVersion = *expectedVersion
	}
	fields := []struct{ name, val string }{
		{"summary", current.Profile.Summary}, {"strengths", current.Profile.Strengths},
		{"cautions", current.Profile.Cautions}, {"personality", current.Profile.Personality},
		{"moments", current.Profile.Moments},
	}
	nonEmpty := make([]struct{ name, val string }, 0, len(fields))
	for _, f := range fields {
		if strings.TrimSpace(f.val) != "" {
			nonEmpty = append(nonEmpty, f)
		}
	}
	if len(nonEmpty) == 0 {
		fmt.Fprintf(out, "%s 的猫猫画像已为空\n", current.DisplayName)
		return nil
	}
	for _, f := range nonEmpty {
		created, err := submitEvolutionDraft(apiBase, evolutionDraft{
			TargetType: "profile", TargetID: agentID, Field: f.name, AfterText: "",
			BaseVersion: baseVersion, Evidences: evidences,
		}, out, asJSON)
		if err != nil {
			return err
		}
		if v := approvedAfterVersion(created); v > 0 {
			baseVersion = v
		}
	}
	if !asJSON && len(nonEmpty) > 1 {
		fmt.Fprintf(out, "本次已逐项处理 %d 项独立字段更新。\n", len(nonEmpty))
	}
	return nil
}

func submitCompanionMemoryProposal(apiBase, id string, baseVersion int64, afterText string, sources []string, deleteMode bool, evidences []string, asJSON bool, out io.Writer) error {
	_, err := submitEvolutionDraft(apiBase, evolutionDraft{
		TargetType: "memory", TargetID: id, AfterText: afterText, BaseVersion: baseVersion,
		Sources: sources, Delete: deleteMode, Evidences: evidences,
	}, out, asJSON)
	return err
}

func runCompanionMemoryRemoveCLI(rest []string, defaultDB string, out io.Writer) error {
	fs := flag.NewFlagSet("companion memory rm", flag.ContinueOnError)
	fs.SetOutput(out)
	apiFlag := fs.String("api", "", "Clowder API base URL")
	asJSON := fs.Bool("json", false, "Output JSON")
	var evidenceFlags stringSliceFlag
	fs.Var(&evidenceFlags, "evidence", `Source evidence in "topicId:messageId" form (repeatable)`)
	reordered := reorderFlagsFirst(rest, map[string]bool{"-api": true, "--api": true, "-evidence": true, "--evidence": true}, map[string]bool{"-json": true, "--json": true, "-h": true, "--help": true})
	if err := fs.Parse(reordered); err != nil {
		return err
	}
	ids := dedupeNonEmptyStrings(fs.Args())
	if len(ids) == 0 {
		return fmt.Errorf("usage: clowder companion memory rm <id>... [--api <url>] [--json]")
	}
	base := resolvePeerAPIURL(*apiFlag, defaultDB)
	if evolutionProposalEnv() != "" {
		type skippedItem struct {
			ID      string `json:"id"`
			Status  int    `json:"status"`
			Message string `json:"message"`
		}
		proposals := make([]store.Approval, 0, len(ids))
		skipped := make([]skippedItem, 0)
		for _, id := range ids {
			cur, err := fetchCompanionMemory(base, id)
			if err != nil {
				return err
			}
			created, err := createEvolutionProposal(base, evolutionDraft{
				TargetType: "memory", TargetID: id, BaseVersion: cur.Version, Delete: true, Evidences: evidenceFlags,
			})
			if err != nil {
				if status, ok := evolutionSkipStatus(err); ok {
					if !*asJSON {
						fmt.Fprintln(out, formatEvolutionSkippedResult(status, err))
					}
					skipped = append(skipped, skippedItem{ID: id, Status: status, Message: err.Error()})
					continue
				}
				return err
			}
			proposals = append(proposals, created)
		}
		if *asJSON {
			if len(proposals) == 1 && len(skipped) == 0 {
				return encodeIndentedJSON(out, proposals[0])
			}
			return encodeIndentedJSON(out, map[string]any{"proposals": proposals, "skipped": skipped})
		}
		for _, created := range proposals {
			fmt.Fprintln(out, formatApprovalProposalResult(created))
		}
		return nil
	}
	removed := make([]string, 0, len(ids))
	for _, id := range ids {
		if err := companionDoJSON(http.MethodDelete, base+"/api/v1/companion/memories/"+url.PathEscape(id), nil, nil, nil); err != nil {
			return err
		}
		removed = append(removed, id)
	}
	if *asJSON {
		return encodeIndentedJSON(out, map[string]any{"removed": removed})
	}
	for _, id := range removed {
		fmt.Fprintf(out, cliT("已删除记忆 %s\n", "Deleted memory %s\n"), id)
	}
	return nil
}
