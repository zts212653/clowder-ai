package main

import (
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"strings"

	"github.com/meow-club/clowder-ai-air/internal/library"
)

type skillResolveOutput struct {
	Action  string                            `json:"action"`
	Backups []library.SkillBackup             `json:"backups,omitempty"`
	Results []library.SkillConflictResolution `json:"results"`
	Sync    library.SyncResult                `json:"sync"`
}

func runLibrarySkillResolve(mgr *library.Manager, args []string, out io.Writer) error {
	if len(args) == 0 {
		return fmt.Errorf("usage: clowder library skill resolve <takeover|stop> <--all | name...> [--agents a,b] [--json]")
	}
	action := strings.TrimSpace(args[0])
	if action != library.SkillResolveActionTakeover && action != library.SkillResolveActionStop {
		return fmt.Errorf("unknown resolve action %q (expected takeover or stop)", action)
	}
	fs := flag.NewFlagSet("library skill resolve", flag.ContinueOnError)
	fs.SetOutput(out)
	allFlag := fs.Bool("all", false, "Resolve all current unmanaged skill conflicts")
	agentsFlag := fs.String("agents", "", "Comma-separated target agent IDs")
	asJSON := fs.Bool("json", false, "Output JSON")
	reordered := reorderFlagsFirst(
		args[1:],
		map[string]bool{"--agents": true, "-agents": true},
		map[string]bool{"--all": true, "-all": true, "--json": true, "-json": true},
	)
	if err := fs.Parse(reordered); err != nil {
		return err
	}
	agentsProvided := false
	fs.Visit(func(f *flag.Flag) {
		if f.Name == "agents" {
			agentsProvided = true
		}
	})

	items, err := buildSkillResolveItems(mgr, *allFlag, fs.Args(), *agentsFlag, agentsProvided)
	if err != nil {
		return err
	}
	if len(items) == 0 {
		if *asJSON {
			enc := json.NewEncoder(out)
			enc.SetIndent("", "  ")
			return enc.Encode(skillResolveOutput{Action: action, Results: []library.SkillConflictResolution{}})
		}
		fmt.Fprintln(out, "没有待处理的未托管同名技能冲突。")
		return nil
	}

	backups, results, res, err := mgr.ResolveSkillConflicts(action, items)
	if err != nil {
		return err
	}
	if err := printSkillResolveOutput(out, action, backups, results, res, *asJSON); err != nil {
		return err
	}
	failedCount := 0
	for _, r := range results {
		if r.Status == library.SkillResolveStatusFailed {
			failedCount++
		}
	}
	if failedCount > 0 {
		return fmt.Errorf("%d conflict(s) failed to resolve", failedCount)
	}
	return nil
}

func buildSkillResolveItems(mgr *library.Manager, all bool, names []string, agentsRaw string, agentsProvided bool) ([]library.SkillConflictItem, error) {
	if all && len(names) > 0 {
		return nil, fmt.Errorf("cannot combine --all with explicit skill name(s)")
	}
	var filterAgents []string
	if agentsProvided {
		filterAgents = explicitAgentIDs(agentsRaw)
		if len(filterAgents) == 0 {
			return nil, fmt.Errorf("--agents requires at least one agent ID (cannot be empty or \"none\")")
		}
	}
	if all {
		conflicts, err := mgr.ListUnmanagedSkillConflicts()
		if err != nil {
			return nil, err
		}
		if !agentsProvided {
			return conflicts, nil
		}
		filterSet := make(map[string]bool, len(filterAgents))
		for _, id := range filterAgents {
			filterSet[id] = true
		}
		filtered := make([]library.SkillConflictItem, 0, len(conflicts))
		for _, item := range conflicts {
			var matched []string
			for _, id := range item.Agents {
				if filterSet[id] {
					matched = append(matched, id)
				}
			}
			if len(matched) > 0 {
				filtered = append(filtered, library.SkillConflictItem{Name: item.Name, Agents: matched})
			}
		}
		return filtered, nil
	}
	if len(names) == 0 {
		return nil, fmt.Errorf("specify skill name(s) or pass --all")
	}
	if len(filterAgents) == 0 {
		return nil, fmt.Errorf("specify --agents a,b or pass --all")
	}
	items := make([]library.SkillConflictItem, 0, len(names))
	for _, name := range names {
		items = append(items, library.SkillConflictItem{Name: strings.TrimSpace(name), Agents: filterAgents})
	}
	return items, nil
}

func printSkillResolveOutput(
	out io.Writer,
	action string,
	backups []library.SkillBackup,
	results []library.SkillConflictResolution,
	res library.SyncResult,
	asJSON bool,
) error {
	if asJSON {
		enc := json.NewEncoder(out)
		enc.SetIndent("", "  ")
		return enc.Encode(skillResolveOutput{Action: action, Backups: backups, Results: results, Sync: res})
	}
	okCount, failCount, skipCount := 0, 0, 0
	for _, r := range results {
		switch r.Status {
		case library.SkillResolveStatusOK:
			okCount++
		case library.SkillResolveStatusFailed:
			failCount++
		case library.SkillResolveStatusSkipped:
			skipCount++
		}
	}
	label := "已备份并覆盖"
	if action == library.SkillResolveActionStop {
		label = "已停止分发"
	}
	fmt.Fprintf(out, "%s %d 个目录 · 失败 %d · 跳过 %d（同步变更 %d 处）\n", label, okCount, failCount, skipCount, res.Changed)
	if len(backups) > 0 {
		fmt.Fprintf(out, "备份数量: %d，示例路径: %s\n", len(backups), backups[0].Path)
	}
	for _, r := range results {
		if r.Status == library.SkillResolveStatusFailed {
			fmt.Fprintf(out, "  ! [失败] %s (%s): %s\n", r.Name, strings.Join(r.Agents, "/"), r.Error)
		} else if r.Status == library.SkillResolveStatusSkipped {
			fmt.Fprintf(out, "  - [跳过] %s (%s): %s\n", r.Name, strings.Join(r.Agents, "/"), r.Error)
		}
	}
	return nil
}

func libraryHelpRequested(sub string, rest []string, out io.Writer, handParsed ...string) bool {
	if isHelpFlag(sub) || sub == "help" {
		printLibraryHelp(out)
		return true
	}
	if !hasHelpFlag(rest) {
		return false
	}
	for _, name := range handParsed {
		if sub == name {
			printLibraryHelp(out)
			return true
		}
	}
	return false
}
