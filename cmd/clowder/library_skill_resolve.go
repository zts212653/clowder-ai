package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"io"
	"strings"

	"github.com/meow-club/clowder-ai-air/internal/library"
)

func runLibrarySkill(mgr *library.Manager, args []string, out io.Writer) error {
	if len(args) == 0 || args[0] == "list" || args[0] == "ls" {
		view, err := mgr.View()
		if err != nil {
			return err
		}
		for _, sk := range view.Skills {
			fmt.Fprintf(out, "%-24s agents=[%s]\n", sk.Name, resourceScope(sk.Agents, sk.AllAgents))
		}
		return nil
	}
	sub, rest := args[0], args[1:]
	if libraryHelpRequested(sub, rest, out, "agents", "how", "mode") {
		return nil
	}
	switch sub {
	case "add", "install", "import":
		return runLibrarySkillAdd(mgr, rest, out)
	case "agents":
		if len(rest) < 2 {
			return fmt.Errorf("usage: clowder library skill agents <name> <a,b...|all|none>")
		}
		agents, all := resourceSelection(rest[1])
		res, err := mgr.SetSkillAgents(rest[0], agents, all)
		return finishSync(out, res, err)
	case "how", "mode":
		if len(rest) < 1 {
			return fmt.Errorf("usage: clowder library skill how <link|copy>")
		}
		res, err := mgr.SetSkillMode(rest[0])
		return finishSync(out, res, err)
	case "resolve":
		return runLibrarySkillResolve(mgr, rest, out)
	case "rm", "delete":
		fs := flag.NewFlagSet("library skill rm", flag.ContinueOnError)
		noBackup := fs.Bool("no-backup", false, "Delete without backup")
		if err := fs.Parse(reorderFlagsFirst(rest, nil, flagPairSet("no-backup"))); err != nil {
			return err
		}
		if fs.NArg() < 1 {
			return fmt.Errorf("usage: clowder library skill rm <name> [--no-backup]")
		}
		res, err := mgr.DeleteSkill(fs.Arg(0), *noBackup)
		return finishSync(out, res, err)
	default:
		return fmt.Errorf("unknown skill subcommand %q", sub)
	}
}

func runLibrarySkillAdd(mgr *library.Manager, rest []string, out io.Writer) error {
	fs := flag.NewFlagSet("library skill add", flag.ContinueOnError)
	agentsFlag := fs.String("agents", "all", "Comma-separated agents, all, or none")
	replaceFlag := fs.String("replace", "", "Comma-separated existing skill names to back up and replace")
	if err := fs.Parse(reorderFlagsFirst(rest, flagPairSet("agents", "replace"), nil)); err != nil {
		return err
	}
	if fs.NArg() < 1 {
		return fmt.Errorf("usage: clowder library skill add <local-dir | owner/repo | git-url> [--agents a,b...|all] [--replace name1,name2]")
	}
	agents, all := resourceSelection(*agentsFlag)
	var replaceNames []string
	if raw := strings.TrimSpace(*replaceFlag); raw != "" {
		replaceNames = explicitAgentIDs(raw)
	}
	imported, res, err := mgr.ImportSkillsWithReplace(context.Background(), fs.Arg(0), agents, all, replaceNames)
	if err != nil {
		var existsErr *library.SkillExistsError
		if errors.As(err, &existsErr) {
			joined := strings.Join(existsErr.Existing, ",")
			return fmt.Errorf("库内已存在同名技能: %s（本批尚未导入）。如需先备份再覆盖并保留原分发范围，请加参数 --replace %s", joined, joined)
		}
		return err
	}
	var names []string
	for _, sk := range imported {
		names = append(names, sk.Name)
	}
	fmt.Fprintf(out, "已导入 %d 个技能: %s\n", len(imported), strings.Join(names, ", "))
	return printSyncResult(out, res, false)
}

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
	reordered := reorderFlagsFirst(args[1:], flagPairSet("agents"), flagPairSet("all", "json"))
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
			return writeJSONOut(out, skillResolveOutput{Action: action, Results: []library.SkillConflictResolution{}})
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
		return writeJSONOut(out, skillResolveOutput{Action: action, Backups: backups, Results: results, Sync: res})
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
