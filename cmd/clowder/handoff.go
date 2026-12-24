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
	"strings"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/store"
)

func runHandoffCLI(args []string, defaultDB string, stdin io.Reader, out io.Writer) error {
	fs := flag.NewFlagSet("handoff", flag.ContinueOnError)
	fs.SetOutput(out)
	apiFlag := fs.String("api", "", "Clowder API base URL")
	topicID := fs.String("topic", os.Getenv("CLOWDER_TOPIC_ID"), "Topic ID")
	fromAgent := fs.String("from", os.Getenv("CLOWDER_AGENT_ID"), "Sender agent ID")
	effort := fs.String("effort", "", "Optional single-turn reasoning effort override (e.g. low, medium, high)")
	thenNotify := fs.String("then", "", "After target(s) finish, return to <agentId|human> (parallel defaults to sender; pass human to stop for user review)")
	title := fs.String("title", "", "Optional topic title update")
	parallel := fs.Bool("parallel", false, "Dispatch target(s) in parallel mode")

	reordered := reorderFlagsFirst(args, map[string]bool{
		"-api": true, "--api": true, "-topic": true, "--topic": true, "-from": true, "--from": true,
		"-effort": true, "--effort": true, "-then": true, "--then": true, "-title": true, "--title": true,
	}, map[string]bool{"-parallel": true, "--parallel": true, "-h": true, "--help": true})
	if err := fs.Parse(reordered); err != nil {
		return err
	}

	targets, goal, err := parseHandoffTargetsAndGoal(fs.Args(), stdin)
	if err != nil {
		return err
	}
	apiURL := resolvePeerAPIURL(*apiFlag, defaultDB)
	topic := strings.TrimSpace(*topicID)
	sender := strings.TrimSpace(*fromAgent)
	if apiURL == "" || topic == "" || sender == "" {
		return fmt.Errorf("missing CLOWDER_API_URL, CLOWDER_TOPIC_ID, or CLOWDER_AGENT_ID environment variables")
	}

	payload, err := json.Marshal(map[string]any{
		"fromAgentId": sender, "targets": targets, "goal": goal,
		"effort": strings.TrimSpace(*effort), "thenNotify": strings.TrimSpace(*thenNotify),
		"title": strings.TrimSpace(*title), "parallel": *parallel,
	})
	if err != nil {
		return err
	}

	resp, err := (&http.Client{Timeout: 10 * time.Second}).Post(apiURL+"/api/v1/topics/"+url.PathEscape(topic)+"/handoff", "application/json", bytes.NewReader(payload))
	if err != nil {
		return fmt.Errorf("queue handoff: %w", err)
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return parsePeerHTTPError("handoff", resp.StatusCode, body)
	}

	var res struct {
		Action         store.ActionIntent `json:"action"`
		AddedTargets   []string           `json:"addedTargets"`
		UpdatedTargets []string           `json:"updatedTargets"`
	}
	_ = json.Unmarshal(body, &res)
	writeHandoffSummary(out, res.Action, res.AddedTargets, res.UpdatedTargets, targets, goal, strings.TrimSpace(*effort))
	return nil
}

func parseHandoffTargetsAndGoal(rest []string, stdin io.Reader) ([]string, string, error) {
	if len(rest) < 1 {
		return nil, "", fmt.Errorf("usage: clowder handoff <target[,target2]> [goal] [--effort <level>] [--then <agentId|human>] [--title <title>] [--parallel]")
	}
	var targets []string
	for _, t := range strings.Split(strings.TrimSpace(rest[0]), ",") {
		if clean := strings.TrimSpace(t); clean != "" {
			targets = append(targets, clean)
		}
	}
	if len(targets) == 0 {
		return nil, "", fmt.Errorf("handoff target cannot be empty")
	}
	var goal string
	if len(rest) >= 2 && rest[1] != "-" {
		goal = strings.Join(rest[1:], " ")
	} else if len(rest) == 2 && rest[1] == "-" {
		if stdin == nil {
			stdin = os.Stdin
		}
		b, err := io.ReadAll(io.LimitReader(stdin, 64*1024))
		if err != nil {
			return nil, "", fmt.Errorf("read goal from stdin: %w", err)
		}
		goal = string(b)
	}
	return targets, strings.TrimSpace(goal), nil
}

func formatHandoffTargetLabels(ids []string) string {
	labels := make([]string, 0, len(ids))
	for _, id := range ids {
		labels = append(labels, "@"+id)
	}
	return strings.Join(labels, "、")
}

func writeHandoffSummary(out io.Writer, action store.ActionIntent, added, updated, fallbackTargets []string, submittedGoal, submittedEffort string) {
	allTargets := action.Targets
	if len(allTargets) == 0 {
		allTargets = fallbackTargets
	}
	allLabels := formatHandoffTargetLabels(allTargets)
	isUpdate := len(updated) > 0
	isAppend := len(added) > 0 && len(allTargets) > len(added)

	switch {
	case isUpdate && len(added) > 0:
		fmt.Fprintf(out, "已追加 %s 并更新 %s 的交接内容（本轮共登记 %d 位并行目标：%s，回复结束后自动派发）",
			formatHandoffTargetLabels(added), formatHandoffTargetLabels(updated), len(allTargets), allLabels)
	case isUpdate && len(allTargets) > 1:
		fmt.Fprintf(out, "已更新对 %s 的交接内容（本轮共登记 %d 位并行目标：%s，回复结束后自动派发）",
			formatHandoffTargetLabels(updated), len(allTargets), allLabels)
	case isUpdate:
		fmt.Fprintf(out, "已更新对 %s 的交接内容（覆盖本轮先前的登记，回复结束后自动唤醒）",
			formatHandoffTargetLabels(updated))
	case isAppend:
		fmt.Fprintf(out, "已追加交接给 %s（本轮共登记 %d 位并行目标：%s，回复结束后自动派发）",
			formatHandoffTargetLabels(added), len(allTargets), allLabels)
	case action.Action == "parallel":
		fmt.Fprintf(out, "已登记并行交接给 %s（本轮回复结束后自动派发）", allLabels)
	default:
		fmt.Fprintf(out, "已登记交接给 %s（本轮回复结束后自动唤醒）", allLabels)
	}

	displayGoal, displayEffort := action.Goal, action.Effort
	if len(action.Dispatches) > 0 {
		displayGoal = submittedGoal
		displayEffort = submittedEffort
		probeID := ""
		if len(added) > 0 {
			probeID = added[0]
		} else if len(updated) > 0 {
			probeID = updated[0]
		}
		if probeID != "" {
			if g, ef := action.DispatchFor(probeID); g != "" || ef != "" {
				displayGoal, displayEffort = g, ef
			}
		}
	}
	if displayEffort != "" {
		fmt.Fprintf(out, " [档位: %s]", displayEffort)
	}
	if strings.EqualFold(action.ThenNotify, "human") {
		fmt.Fprintf(out, " [完成后停给人类查看，不自动唤醒成员]")
	} else if action.ThenNotify != "" {
		fmt.Fprintf(out, " [完成后交回 @%s]", action.ThenNotify)
	}
	if displayGoal != "" {
		fmt.Fprintf(out, "：%s", displayGoal)
	}
	fmt.Fprintln(out)
}
