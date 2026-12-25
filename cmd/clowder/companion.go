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

	"github.com/meow-club/clowder-ai-air/internal/companion"
)

func runCompanionCLI(args []string, defaultDB string, out io.Writer) error {
	if len(args) == 0 || args[0] == "-h" || args[0] == "--help" || args[0] == "help" {
		printCompanionUsage(out)
		return nil
	}
	switch args[0] {
	case "list", "ls", "status":
		return runCompanionListCLI(args[1:], defaultDB, out)
	case "organize", "sync":
		return runCompanionOrganizeCLI(args[1:], defaultDB, out)
	case "memory", "mem":
		return runCompanionMemoryCLI(args[1:], defaultDB, out)
	case "loop", "loops":
		return runCompanionLoopCLI(args[1:], defaultDB, out)
	case "say":
		return runCompanionSayCLI(args[1:], defaultDB, out)
	case "greeting", "greet":
		return runCompanionGreetingCLI(args[1:], defaultDB, out)
	default:
		printCompanionUsage(out)
		return fmt.Errorf("unknown companion subcommand %q (expected: list | organize | memory | loop | say | greeting)", args[0])
	}
}
func formatCLILoopDue(lp companion.OpenLoop) string {
	dueStr := ""
	if strings.TrimSpace(lp.DueAt) != "" {
		if t, err := time.Parse(time.RFC3339, lp.DueAt); err == nil {
			dueStr = t.In(time.Local).Format("2006-01-02 15:04")
		} else {
			dueStr = strings.TrimSpace(lp.DueAt)
		}
	}
	note := strings.TrimSpace(lp.WhenLabel)
	switch {
	case dueStr != "" && note != "":
		return fmt.Sprintf("%s（备注：%s）", dueStr, note)
	case dueStr != "":
		return dueStr
	case note != "":
		return note
	default:
		return "未设定"
	}
}
func printCompanionUsage(w io.Writer) {
	fmt.Fprintln(w, "usage:")
	fmt.Fprintln(w, "  clowder companion list [--json]")
	fmt.Fprintln(w, "  clowder companion organize [--json]")
	fmt.Fprintln(w, "  clowder companion memory set <id> --content <text> [--sources <a,b>] [--expected-version <N>] [--json]")
	fmt.Fprintln(w, "  clowder companion memory clear <id> [--expected-version <N>] [--json]")
	fmt.Fprintln(w, "  clowder companion memory rm <id>... [--api <url>] [--json]")
	fmt.Fprintln(w, "  clowder companion loop add <title> --due <RFC3339|2h|1d|3d|1w> [--when <note>] [--desc <text>] [--topic <topicId>] [--memory <id>] [--json]")
	fmt.Fprintln(w, "  clowder companion loop update <id> [--title <text>] [--desc <text>] [--due <RFC3339|2h|1d|3d|1w>] [--when <note>] [--topic <topicId>] [--json]")
	fmt.Fprintln(w, "  clowder companion loop done <id> [--json]")
	fmt.Fprintln(w, "  clowder companion loop snooze <id> --due <RFC3339|2h|1d|2d|1w> [--when <note>] [--json]")
	fmt.Fprintln(w, "  clowder companion loop rm <id>... [--api <url>] [--json]")
	fmt.Fprintln(w, "  clowder companion say <text> [--cue <label>] [--json]")
	fmt.Fprintln(w, "  clowder companion greeting [show] [--json]")
	fmt.Fprintln(w, "  clowder companion greeting set <text> [--ttl <12h|6h|1d|RFC3339>] [--agent <id>] [--json]")
	fmt.Fprintln(w, "  clowder companion greeting clear [--json]")
}
func companionDoJSON(method, endpoint string, payload any, extraHeaders map[string]string, dst any) error {
	var body io.Reader
	if payload != nil {
		b, err := json.Marshal(payload)
		if err != nil {
			return err
		}
		body = bytes.NewReader(b)
	}
	req, err := http.NewRequest(method, endpoint, body)
	if err != nil {
		return err
	}
	if payload != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	for k, v := range extraHeaders {
		req.Header.Set(k, v)
	}
	client := &http.Client{Timeout: 5 * time.Minute}
	resp, err := client.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(io.LimitReader(resp.Body, 2*1024*1024))
	if resp.StatusCode >= 300 {
		var errObj struct {
			Error string `json:"error"`
		}
		if json.Unmarshal(raw, &errObj) == nil && strings.TrimSpace(errObj.Error) != "" {
			return fmt.Errorf("%s", errObj.Error)
		}
		return fmt.Errorf("HTTP %d: %s", resp.StatusCode, strings.TrimSpace(string(raw)))
	}
	if dst != nil && len(raw) > 0 {
		return json.Unmarshal(raw, dst)
	}
	return nil
}
func runCompanionListCLI(args []string, defaultDB string, out io.Writer) error {
	fs := flag.NewFlagSet("companion list", flag.ContinueOnError)
	fs.SetOutput(out)
	apiFlag := fs.String("api", "", "Clowder API base URL")
	asJSON := fs.Bool("json", false, "Output JSON")
	if err := fs.Parse(args); err != nil {
		return err
	}
	base := resolvePeerAPIURL(*apiFlag, defaultDB)
	var snap companion.Snapshot
	if err := companionDoJSON(http.MethodGet, base+"/api/v1/companion", nil, nil, &snap); err != nil {
		return err
	}
	if *asJSON {
		enc := json.NewEncoder(out)
		enc.SetIndent("", "  ")
		return enc.Encode(snap)
	}
	fmt.Fprintf(out, "主猫: %s · 自动整理: %v（每 %d 小时）· 话题: %s\n",
		snap.Config.MainAgentID, snap.Config.AutoOrganize, snap.Config.IntervalHours, snap.Config.TopicID)
	if g := snap.Config.Greeting; g != nil && strings.TrimSpace(g.Text) != "" {
		author := strings.TrimSpace(g.AgentName)
		if author == "" {
			author = strings.TrimSpace(g.AgentID)
		}
		fmt.Fprintf(out, "迎宾语: 「%s」（%s · 有效期至 %s）\n", g.Text, author, formatCLIGreetingExpiry(g.ExpiresAt))
	}
	fmt.Fprintf(out, "\n记忆 (%d):\n", len(snap.Memories))
	for _, m := range snap.Memories {
		content := strings.TrimSpace(m.Content)
		if content == "" {
			content = "（空）"
		}
		var flags string
		switch {
		case !m.AutoUpdate && m.Pinned:
			flags = " [锁定][固定]"
		case !m.AutoUpdate:
			flags = " [锁定]"
		case m.Pinned:
			flags = " [固定]"
		}
		fmt.Fprintf(out, "- %s (%s%s, v%d, 上限%d字): %s\n", m.ID, m.Title, flags, m.Version, m.MaxChars, content)
	}
	fmt.Fprintf(out, "\n挂念 (%d):\n", len(snap.Loops))
	for _, lp := range snap.Loops {
		fmt.Fprintf(out, "- [%s] %s (%s) %s", lp.Status, lp.ID, formatCLILoopDue(lp), lp.Title)
		if lp.SourceTopicID != "" {
			if lp.SourceTopicTitle != "" {
				fmt.Fprintf(out, " [话题: %s (%s)]", lp.SourceTopicTitle, lp.SourceTopicID)
			} else {
				fmt.Fprintf(out, " [话题: %s]", lp.SourceTopicID)
			}
		}
		if lp.Desc != "" {
			fmt.Fprintf(out, " — %s", lp.Desc)
		}
		fmt.Fprintln(out)
	}
	return nil
}
func runCompanionOrganizeCLI(args []string, defaultDB string, out io.Writer) error {
	fs := flag.NewFlagSet("companion organize", flag.ContinueOnError)
	fs.SetOutput(out)
	apiFlag := fs.String("api", "", "Clowder API base URL")
	asJSON := fs.Bool("json", false, "Output JSON")
	if err := fs.Parse(args); err != nil {
		return err
	}
	base := resolvePeerAPIURL(*apiFlag, defaultDB)
	var res companion.OrganizeResult
	if err := companionDoJSON(http.MethodPost, base+"/api/v1/companion/organize", nil, nil, &res); err != nil {
		return err
	}
	if *asJSON {
		enc := json.NewEncoder(out)
		enc.SetIndent("", "  ")
		return enc.Encode(res)
	}
	if res.Skipped {
		fmt.Fprintf(out, "已跳过：%s\n", res.SkipReason)
		return nil
	}
	fmt.Fprintf(out, "整理完成：%s\n", res.Summary)
	return nil
}
func runCompanionMemoryCLI(args []string, defaultDB string, out io.Writer) error {
	if len(args) == 0 {
		printCompanionUsage(out)
		return fmt.Errorf("missing memory subcommand (expected: set | clear)")
	}
	if isHelpFlag(args[0]) || args[0] == "help" {
		printCompanionUsage(out)
		return nil
	}
	sub := args[0]
	rest := args[1:]
	switch sub {
	case "set":
		fs := flag.NewFlagSet("companion memory set", flag.ContinueOnError)
		fs.SetOutput(out)
		apiFlag := fs.String("api", "", "Clowder API base URL")
		content := fs.String("content", "", "Memory content")
		sourcesRaw := fs.String("sources", "", "Comma-separated source topic titles")
		expectedVersion := fs.Int64("expected-version", -1, "Expected baseline version for optimistic concurrency")
		asJSON := fs.Bool("json", false, "Output JSON")
		var evidenceFlags stringSliceFlag
		fs.Var(&evidenceFlags, "evidence", `Source evidence in "topicId:messageId" form (repeatable)`)
		reordered := reorderFlagsFirst(rest, map[string]bool{
			"-api": true, "--api": true,
			"-content": true, "--content": true,
			"-sources": true, "--sources": true,
			"-expected-version": true, "--expected-version": true,
			"-evidence": true, "--evidence": true,
		}, map[string]bool{
			"-json": true, "--json": true,
			"-h": true, "--help": true,
		})
		if err := fs.Parse(reordered); err != nil {
			return err
		}
		if fs.NArg() < 1 {
			return fmt.Errorf("missing memory id (usage: clowder companion memory set <id> --content \"...\")")
		}
		id := strings.TrimSpace(fs.Arg(0))
		payload := map[string]any{
			"content": *content,
		}
		fs.Visit(func(f *flag.Flag) {
			if f.Name == "expected-version" {
				payload["expectedVersion"] = *expectedVersion
			}
		})
		if strings.TrimSpace(*sourcesRaw) != "" {
			srcs := dedupeNonEmptyStrings(strings.Split(*sourcesRaw, ","))
			payload["sources"] = srcs
		}
		base := resolvePeerAPIURL(*apiFlag, defaultDB)
		if evolutionProposalEnv() != "" {
			cur, err := fetchCompanionMemory(base, id)
			if err != nil {
				return err
			}
			baseVersion := cur.Version
			fs.Visit(func(f *flag.Flag) {
				if f.Name == "expected-version" {
					baseVersion = *expectedVersion
				}
			})
			var srcs []string
			for _, p := range strings.Split(*sourcesRaw, ",") {
				if p = strings.TrimSpace(p); p != "" {
					srcs = append(srcs, p)
				}
			}
			_, err = submitEvolutionDraft(base, evolutionDraft{
				TargetType: "memory", TargetID: id, AfterText: *content,
				BaseVersion: baseVersion, Sources: srcs, Evidences: evidenceFlags,
			}, out, *asJSON)
			return err
		}
		var mem companion.Memory
		if err := companionDoJSON(http.MethodPatch, base+"/api/v1/companion/memories/"+url.PathEscape(id), payload, nil, &mem); err != nil {
			return err
		}
		if *asJSON {
			return json.NewEncoder(out).Encode(mem)
		}
		fmt.Fprintf(out, "已更新记忆 %s（%s）\n", mem.ID, mem.Title)
		return nil

	case "clear":
		fs := flag.NewFlagSet("companion memory clear", flag.ContinueOnError)
		fs.SetOutput(out)
		apiFlag := fs.String("api", "", "Clowder API base URL")
		expectedVersion := fs.Int64("expected-version", -1, "Expected baseline version for optimistic concurrency")
		asJSON := fs.Bool("json", false, "Output JSON")
		var evidenceFlags stringSliceFlag
		fs.Var(&evidenceFlags, "evidence", `Source evidence in "topicId:messageId" form (repeatable)`)
		reordered := reorderFlagsFirst(rest, map[string]bool{
			"-api": true, "--api": true,
			"-expected-version": true, "--expected-version": true,
			"-evidence": true, "--evidence": true,
		}, map[string]bool{"-json": true, "--json": true})
		if err := fs.Parse(reordered); err != nil {
			return err
		}
		if fs.NArg() < 1 {
			return fmt.Errorf("missing memory id")
		}
		id := strings.TrimSpace(fs.Arg(0))
		payload := map[string]any{"content": ""}
		fs.Visit(func(f *flag.Flag) {
			if f.Name == "expected-version" {
				payload["expectedVersion"] = *expectedVersion
			}
		})
		base := resolvePeerAPIURL(*apiFlag, defaultDB)
		if evolutionProposalEnv() != "" {
			cur, err := fetchCompanionMemory(base, id)
			if err != nil {
				return err
			}
			baseVersion := cur.Version
			fs.Visit(func(f *flag.Flag) {
				if f.Name == "expected-version" {
					baseVersion = *expectedVersion
				}
			})
			_, err = submitEvolutionDraft(base, evolutionDraft{
				TargetType: "memory", TargetID: id, AfterText: "",
				BaseVersion: baseVersion, Evidences: evidenceFlags,
			}, out, *asJSON)
			return err
		}
		var mem companion.Memory
		if err := companionDoJSON(http.MethodPatch, base+"/api/v1/companion/memories/"+url.PathEscape(id), payload, nil, &mem); err != nil {
			return err
		}
		if *asJSON {
			return json.NewEncoder(out).Encode(mem)
		}
		fmt.Fprintf(out, "已清空记忆 %s（%s）\n", mem.ID, mem.Title)
		return nil
	case "rm", "remove", "delete", "del":
		return runCompanionMemoryRemoveCLI(rest, defaultDB, out)
	default:
		return fmt.Errorf("unknown memory subcommand %q (expected: set | clear | rm)", sub)
	}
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
	removed := make([]string, 0, len(ids))
	for _, id := range ids {
		if evolutionProposalEnv() != "" {
			cur, err := fetchCompanionMemory(base, id)
			if err != nil {
				return err
			}
			if _, err := submitEvolutionDraft(base, evolutionDraft{
				TargetType: "memory", TargetID: id, BaseVersion: cur.Version, Delete: true, Evidences: evidenceFlags,
			}, out, *asJSON); err != nil {
				return err
			}
		} else if err := companionDoJSON(http.MethodDelete, base+"/api/v1/companion/memories/"+url.PathEscape(id), nil, nil, nil); err != nil {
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
func runCompanionLoopCLI(args []string, defaultDB string, out io.Writer) error {
	if len(args) == 0 {
		printCompanionUsage(out)
		return fmt.Errorf("missing loop subcommand (expected: add | update | done | snooze | rm)")
	}
	if isHelpFlag(args[0]) || args[0] == "help" {
		printCompanionUsage(out)
		return nil
	}
	switch sub, rest := args[0], args[1:]; sub {
	case "add":
		return runCompanionLoopAddCLI(rest, defaultDB, out)
	case "update":
		return runCompanionLoopUpdateCLI(rest, defaultDB, out)
	case "done":
		return runCompanionLoopDoneCLI(rest, defaultDB, out)
	case "snooze":
		return runCompanionLoopSnoozeCLI(rest, defaultDB, out)
	case "rm", "remove", "delete", "del":
		return runCompanionLoopRemoveCLI(rest, defaultDB, out)
	default:
		return fmt.Errorf("unknown loop subcommand %q (expected: add | update | done | snooze | rm)", sub)
	}
}
func runCompanionLoopRemoveCLI(rest []string, defaultDB string, out io.Writer) error {
	fs := flag.NewFlagSet("companion loop rm", flag.ContinueOnError)
	fs.SetOutput(out)
	apiFlag := fs.String("api", "", "Clowder API base URL")
	asJSON := fs.Bool("json", false, "Output JSON")
	reordered := reorderFlagsFirst(rest, map[string]bool{"-api": true, "--api": true}, map[string]bool{"-json": true, "--json": true, "-h": true, "--help": true})
	if err := fs.Parse(reordered); err != nil {
		return err
	}
	ids := dedupeNonEmptyStrings(fs.Args())
	if len(ids) == 0 {
		return fmt.Errorf("usage: clowder companion loop rm <id>... [--api <url>] [--json]")
	}
	base := resolvePeerAPIURL(*apiFlag, defaultDB)
	removed := make([]string, 0, len(ids))
	for _, id := range ids {
		if err := companionDoJSON(http.MethodDelete, base+"/api/v1/companion/loops/"+url.PathEscape(id), nil, nil, nil); err != nil {
			return err
		}
		removed = append(removed, id)
	}
	if *asJSON {
		return encodeIndentedJSON(out, map[string]any{"removed": removed})
	}
	for _, id := range removed {
		fmt.Fprintf(out, cliT("已删除挂念 %s\n", "Deleted open loop %s\n"), id)
	}
	return nil
}
func dedupeNonEmptyStrings(in []string) []string {
	seen := make(map[string]bool, len(in))
	out := make([]string, 0, len(in))
	for _, raw := range in {
		s := strings.TrimSpace(raw)
		if s == "" || seen[s] {
			continue
		}
		seen[s] = true
		out = append(out, s)
	}
	return out
}
func runCompanionLoopAddCLI(rest []string, defaultDB string, out io.Writer) error {
	fs := flag.NewFlagSet("companion loop add", flag.ContinueOnError)
	fs.SetOutput(out)
	apiFlag := fs.String("api", "", "Clowder API base URL")
	when := fs.String("when", "", "Optional display note (does not set schedule time)")
	due := fs.String("due", "24h", "Due timestamp (RFC3339) or relative offset (e.g. 2h, 1d, 3d, 1w)")
	desc := fs.String("desc", "", "Description")
	memID := fs.String("memory", "", "Related memory ID")
	topicID := fs.String("topic", "", "Source topic ID")
	asJSON := fs.Bool("json", false, "Output JSON")
	reordered := reorderFlagsFirst(rest, map[string]bool{
		"-api": true, "--api": true, "-when": true, "--when": true,
		"-due": true, "--due": true, "-desc": true, "--desc": true,
		"-memory": true, "--memory": true, "-topic": true, "--topic": true,
	}, map[string]bool{"-json": true, "--json": true})
	if err := fs.Parse(reordered); err != nil {
		return err
	}
	visited := map[string]bool{}
	fs.Visit(func(f *flag.Flag) { visited[f.Name] = true })
	if visited["due"] && strings.TrimSpace(*due) == "" {
		return fmt.Errorf("--due cannot be empty (expected RFC3339 timestamp or relative offset like 2h, 1d, 3d, 1w)")
	}
	if visited["when"] && !visited["due"] {
		return fmt.Errorf("--when is only an optional note and does not set due time; pass explicit --due (RFC3339 or 2h/1d/3d/1w)")
	}
	title := strings.TrimSpace(strings.Join(fs.Args(), " "))
	if title == "" {
		return fmt.Errorf("missing loop title (usage: clowder companion loop add \"Title\" --due \"24h\")")
	}
	base := resolvePeerAPIURL(*apiFlag, defaultDB)
	var lp companion.OpenLoop
	err := companionDoJSON(http.MethodPost, base+"/api/v1/companion/loops", companion.CreateLoopInput{
		Title: title, Desc: *desc, WhenLabel: *when, DueAt: strings.TrimSpace(*due),
		SourceMemoryID: *memID, SourceTopicID: strings.TrimSpace(*topicID),
	}, nil, &lp)
	if err != nil {
		return err
	}
	if *asJSON {
		return json.NewEncoder(out).Encode(lp)
	}
	fmt.Fprintf(out, "已新增挂念 %s（%s · %s）\n", lp.ID, lp.Title, formatCLILoopDue(lp))
	return nil
}
func runCompanionLoopUpdateCLI(rest []string, defaultDB string, out io.Writer) error {
	fs := flag.NewFlagSet("companion loop update", flag.ContinueOnError)
	fs.SetOutput(out)
	apiFlag := fs.String("api", "", "Clowder API base URL")
	title := fs.String("title", "", "New loop title")
	desc := fs.String("desc", "", "Updated progress or description")
	due := fs.String("due", "", "New due timestamp (RFC3339) or relative offset (e.g. 2h, 1d, 3d, 1w)")
	when := fs.String("when", "", "Optional display note")
	topicID := fs.String("topic", "", "Bind source topic ID (empty string clears binding)")
	asJSON := fs.Bool("json", false, "Output JSON")
	reordered := reorderFlagsFirst(rest, map[string]bool{
		"-api": true, "--api": true, "-title": true, "--title": true,
		"-desc": true, "--desc": true, "-due": true, "--due": true,
		"-when": true, "--when": true, "-topic": true, "--topic": true,
	}, map[string]bool{"-json": true, "--json": true})
	if err := fs.Parse(reordered); err != nil {
		return err
	}
	if fs.NArg() < 1 {
		return fmt.Errorf("missing loop id (usage: clowder companion loop update <id> [--title ...] [--desc ...] [--due ...] [--when ...] [--topic ...])")
	}
	visited := map[string]bool{}
	fs.Visit(func(f *flag.Flag) { visited[f.Name] = true })
	patch := map[string]any{}
	if visited["title"] {
		if strings.TrimSpace(*title) == "" {
			return fmt.Errorf("--title cannot be empty")
		}
		patch["title"] = strings.TrimSpace(*title)
	}
	if visited["desc"] {
		patch["desc"] = strings.TrimSpace(*desc)
	}
	if visited["due"] {
		if strings.TrimSpace(*due) == "" {
			return fmt.Errorf("--due cannot be empty (expected RFC3339 timestamp or relative offset like 2h, 1d, 3d, 1w)")
		}
		patch["dueAt"] = strings.TrimSpace(*due)
	}
	if visited["when"] {
		patch["whenLabel"] = strings.TrimSpace(*when)
	}
	if visited["topic"] {
		patch["sourceTopicId"] = strings.TrimSpace(*topicID)
	}
	if len(patch) == 0 {
		return fmt.Errorf("nothing to update: specify at least one of --title, --desc, --due, --when, --topic")
	}
	id := strings.TrimSpace(fs.Arg(0))
	base := resolvePeerAPIURL(*apiFlag, defaultDB)
	var lp companion.OpenLoop
	if err := companionDoJSON(http.MethodPatch, base+"/api/v1/companion/loops/"+url.PathEscape(id), patch, nil, &lp); err != nil {
		return err
	}
	if *asJSON {
		return json.NewEncoder(out).Encode(lp)
	}
	fmt.Fprintf(out, "已更新挂念 %s（%s）\n", lp.ID, lp.Title)
	return nil
}
func runCompanionLoopDoneCLI(rest []string, defaultDB string, out io.Writer) error {
	fs := flag.NewFlagSet("companion loop done", flag.ContinueOnError)
	fs.SetOutput(out)
	apiFlag := fs.String("api", "", "Clowder API base URL")
	asJSON := fs.Bool("json", false, "Output JSON")
	reordered := reorderFlagsFirst(rest, map[string]bool{"-api": true, "--api": true}, map[string]bool{"-json": true, "--json": true})
	if err := fs.Parse(reordered); err != nil {
		return err
	}
	if fs.NArg() < 1 {
		return fmt.Errorf("missing loop id")
	}
	id := strings.TrimSpace(fs.Arg(0))
	base := resolvePeerAPIURL(*apiFlag, defaultDB)
	var lp companion.OpenLoop
	if err := companionDoJSON(http.MethodPatch, base+"/api/v1/companion/loops/"+url.PathEscape(id), map[string]any{"status": "done"}, nil, &lp); err != nil {
		return err
	}
	if *asJSON {
		return json.NewEncoder(out).Encode(lp)
	}
	fmt.Fprintf(out, "已闭环挂念 %s（%s）\n", lp.ID, lp.Title)
	return nil
}
func runCompanionLoopSnoozeCLI(rest []string, defaultDB string, out io.Writer) error {
	fs := flag.NewFlagSet("companion loop snooze", flag.ContinueOnError)
	fs.SetOutput(out)
	apiFlag := fs.String("api", "", "Clowder API base URL")
	when := fs.String("when", "", "Optional display note (does not set schedule time)")
	due := fs.String("due", "2d", "New due timestamp (RFC3339) or relative offset (e.g. 2h, 1d, 2d, 1w)")
	asJSON := fs.Bool("json", false, "Output JSON")
	reordered := reorderFlagsFirst(rest, map[string]bool{
		"-api": true, "--api": true, "-when": true, "--when": true, "-due": true, "--due": true,
	}, map[string]bool{"-json": true, "--json": true})
	if err := fs.Parse(reordered); err != nil {
		return err
	}
	visited := map[string]bool{}
	fs.Visit(func(f *flag.Flag) { visited[f.Name] = true })
	if visited["due"] && strings.TrimSpace(*due) == "" {
		return fmt.Errorf("--due cannot be empty (expected RFC3339 timestamp or relative offset like 2h, 1d, 2d, 1w)")
	}
	if visited["when"] && !visited["due"] {
		return fmt.Errorf("--when is only an optional note and does not set due time; pass explicit --due (RFC3339 or 2h/1d/2d/1w)")
	}
	if fs.NArg() < 1 {
		return fmt.Errorf("missing loop id")
	}
	id := strings.TrimSpace(fs.Arg(0))
	base := resolvePeerAPIURL(*apiFlag, defaultDB)
	patch := map[string]any{"dueAt": strings.TrimSpace(*due)}
	if visited["when"] {
		patch["whenLabel"] = strings.TrimSpace(*when)
	}
	var lp companion.OpenLoop
	if err := companionDoJSON(http.MethodPatch, base+"/api/v1/companion/loops/"+url.PathEscape(id), patch, nil, &lp); err != nil {
		return err
	}
	if *asJSON {
		return json.NewEncoder(out).Encode(lp)
	}
	fmt.Fprintf(out, "已推迟挂念 %s 至 %s\n", lp.ID, formatCLILoopDue(lp))
	return nil
}
func runCompanionSayCLI(args []string, defaultDB string, out io.Writer) error {
	fs := flag.NewFlagSet("companion say", flag.ContinueOnError)
	fs.SetOutput(out)
	apiFlag := fs.String("api", "", "Clowder API base URL")
	cue := fs.String("cue", "", "Short human-readable source cue (avoid raw internal IDs like loop_xxx)")
	asJSON := fs.Bool("json", false, "Output JSON")
	reordered := reorderFlagsFirst(args, map[string]bool{
		"-api": true, "--api": true,
		"-cue": true, "--cue": true,
	}, map[string]bool{"-json": true, "--json": true})
	if err := fs.Parse(reordered); err != nil {
		return err
	}
	content := strings.TrimSpace(strings.Join(fs.Args(), " "))
	if content == "" {
		return fmt.Errorf("missing message content (usage: clowder companion say \"短消息\" [--cue \"来源\"])")
	}
	base := resolvePeerAPIURL(*apiFlag, defaultDB)
	var res companion.SayResult
	if err := companionDoJSON(http.MethodPost, base+"/api/v1/companion/say", map[string]any{
		"content": content,
		"cue":     *cue,
	}, nil, &res); err != nil {
		return err
	}
	if *asJSON {
		return json.NewEncoder(out).Encode(res)
	}
	if res.Gated {
		fmt.Fprintf(out, "已按门禁静默：%s\n", res.GateReason)
		return nil
	}
	fmt.Fprintf(out, "已主动发送至伙伴对话（topic=%s, msg=%s）\n", res.TopicID, res.MessageID)
	return nil
}
func formatCLIGreetingExpiry(raw string) string {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return "未设定"
	}
	if t, err := time.Parse(time.RFC3339, raw); err == nil {
		return t.In(time.Local).Format("2006-01-02 15:04")
	}
	return raw
}
func runCompanionGreetingCLI(args []string, defaultDB string, out io.Writer) error {
	if len(args) == 0 {
		return runCompanionGreetingShowCLI(nil, defaultDB, out)
	}
	if isHelpFlag(args[0]) || args[0] == "help" {
		printCompanionUsage(out)
		return nil
	}
	switch args[0] {
	case "show", "get":
		return runCompanionGreetingShowCLI(args[1:], defaultDB, out)
	case "set":
		return runCompanionGreetingSetCLI(args[1:], defaultDB, out)
	case "clear", "reset", "rm":
		return runCompanionGreetingClearCLI(args[1:], defaultDB, out)
	default:
		if strings.HasPrefix(args[0], "-") {
			return runCompanionGreetingShowCLI(args, defaultDB, out)
		}
		return fmt.Errorf("unknown greeting subcommand %q (expected: show | set | clear)", args[0])
	}
}
func runCompanionGreetingShowCLI(rest []string, defaultDB string, out io.Writer) error {
	fs := flag.NewFlagSet("companion greeting show", flag.ContinueOnError)
	fs.SetOutput(out)
	apiFlag := fs.String("api", "", "Clowder API base URL")
	asJSON := fs.Bool("json", false, "Output JSON")
	if err := fs.Parse(rest); err != nil {
		return err
	}
	base := resolvePeerAPIURL(*apiFlag, defaultDB)
	var snap companion.Snapshot
	if err := companionDoJSON(http.MethodGet, base+"/api/v1/companion", nil, nil, &snap); err != nil {
		return err
	}
	if *asJSON {
		return encodeIndentedJSON(out, map[string]any{"greeting": snap.Config.Greeting})
	}
	if g := snap.Config.Greeting; g != nil && strings.TrimSpace(g.Text) != "" {
		author := strings.TrimSpace(g.AgentName)
		if author == "" {
			author = strings.TrimSpace(g.AgentID)
		}
		fmt.Fprintf(out, "当前迎宾语：「%s」（%s · 有效期至 %s）\n", g.Text, author, formatCLIGreetingExpiry(g.ExpiresAt))
		return nil
	}
	fmt.Fprintln(out, "当前为默认迎宾语")
	return nil
}
func runCompanionGreetingSetCLI(rest []string, defaultDB string, out io.Writer) error {
	fs := flag.NewFlagSet("companion greeting set", flag.ContinueOnError)
	fs.SetOutput(out)
	apiFlag := fs.String("api", "", "Clowder API base URL")
	ttl := fs.String("ttl", "", "Expiry offset (e.g. 6h, 12h, 1d) or RFC3339 timestamp (default 12h)")
	agentID := fs.String("agent", "", "Authoring agent ID (defaults to CLOWDER_AGENT_ID or main cat)")
	asJSON := fs.Bool("json", false, "Output JSON")
	reordered := reorderFlagsFirst(rest, map[string]bool{
		"-api": true, "--api": true,
		"-ttl": true, "--ttl": true,
		"-agent": true, "--agent": true,
	}, map[string]bool{
		"-json": true, "--json": true,
		"-h": true, "--help": true,
	})
	if err := fs.Parse(reordered); err != nil {
		return err
	}
	text := strings.TrimSpace(strings.Join(fs.Args(), " "))
	if text == "" {
		return fmt.Errorf("missing greeting text (usage: clowder companion greeting set \"单行短句\" [--ttl 12h])")
	}
	authorID := strings.TrimSpace(*agentID)
	if authorID == "" {
		authorID = strings.TrimSpace(os.Getenv("CLOWDER_AGENT_ID"))
	}
	headers := map[string]string{}
	if authorID != "" {
		headers["X-Clowder-Agent-ID"] = authorID
	}
	base := resolvePeerAPIURL(*apiFlag, defaultDB)
	var snap companion.Snapshot
	if err := companionDoJSON(http.MethodPut, base+"/api/v1/companion/greeting", companion.SetGreetingInput{
		Text:    text,
		AgentID: authorID,
		TTL:     strings.TrimSpace(*ttl),
	}, headers, &snap); err != nil {
		return err
	}
	if *asJSON {
		return encodeIndentedJSON(out, map[string]any{"greeting": snap.Config.Greeting})
	}
	if g := snap.Config.Greeting; g != nil {
		author := strings.TrimSpace(g.AgentName)
		if author == "" {
			author = strings.TrimSpace(g.AgentID)
		}
		fmt.Fprintf(out, "已更新新话题迎宾语：「%s」（%s · 有效期至 %s）\n", g.Text, author, formatCLIGreetingExpiry(g.ExpiresAt))
		return nil
	}
	fmt.Fprintln(out, "已更新新话题迎宾语")
	return nil
}
func runCompanionGreetingClearCLI(rest []string, defaultDB string, out io.Writer) error {
	fs := flag.NewFlagSet("companion greeting clear", flag.ContinueOnError)
	fs.SetOutput(out)
	apiFlag := fs.String("api", "", "Clowder API base URL")
	asJSON := fs.Bool("json", false, "Output JSON")
	reordered := reorderFlagsFirst(rest, map[string]bool{
		"-api": true, "--api": true,
	}, map[string]bool{
		"-json": true, "--json": true,
		"-h": true, "--help": true,
	})
	if err := fs.Parse(reordered); err != nil {
		return err
	}
	base := resolvePeerAPIURL(*apiFlag, defaultDB)
	var snap companion.Snapshot
	if err := companionDoJSON(http.MethodDelete, base+"/api/v1/companion/greeting", nil, nil, &snap); err != nil {
		return err
	}
	if *asJSON {
		return encodeIndentedJSON(out, map[string]any{"greeting": snap.Config.Greeting})
	}
	fmt.Fprintln(out, "已恢复默认迎宾语")
	return nil
}
