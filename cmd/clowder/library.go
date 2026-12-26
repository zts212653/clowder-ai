package main

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"

	"github.com/meow-club/clowder-ai-air/internal/i18n"
	"github.com/meow-club/clowder-ai-air/internal/library"
)

func runLibraryCLI(args []string, defaultDB string, in io.Reader, out io.Writer) error {
	// Extract optional leading --data / --dir flags
	dataPath := defaultDB
	libDir := ""
	var rest []string
	for i := 0; i < len(args); i++ {
		a := args[i]
		if (a == "--data" || a == "-data") && i+1 < len(args) {
			dataPath = args[i+1]
			i++
			continue
		}
		if strings.HasPrefix(a, "--data=") {
			dataPath = strings.TrimPrefix(a, "--data=")
			continue
		}
		if (a == "--dir" || a == "-dir") && i+1 < len(args) {
			libDir = args[i+1]
			i++
			continue
		}
		if strings.HasPrefix(a, "--dir=") {
			libDir = strings.TrimPrefix(a, "--dir=")
			continue
		}
		rest = append(rest, a)
	}

	if len(rest) > 0 && (rest[0] == "-h" || rest[0] == "--help" || rest[0] == "help") {
		printLibraryHelp(out)
		return nil
	}

	if libDir == "" {
		absDB, err := filepath.Abs(dataPath)
		if err != nil {
			absDB = dataPath
		}
		libDir = library.DefaultDirForDB(absDB)
	}
	mgr := library.NewManager(libDir)
	mgr.SetLocaleResolver(i18n.DetectCLILocale)
	return runLibraryWithManager(mgr, rest, in, out)
}

func runLibraryWithManager(mgr *library.Manager, args []string, in io.Reader, out io.Writer) error {
	if len(args) == 0 {
		return runLibraryStatus(mgr, nil, out)
	}
	sub := args[0]
	rest := args[1:]
	switch sub {
	case "-h", "--help", "help":
		printLibraryHelp(out)
		return nil
	case "status", "ls", "list":
		return runLibraryStatus(mgr, rest, out)
	case "--json":
		return runLibraryStatus(mgr, args, out)
	case "sync":
		return runLibrarySync(mgr, rest, out)
	case "targets":
		return runLibraryTargets(mgr, rest, out)
	case "import-magpie", "import":
		return runLibraryImportMagpie(mgr, rest, out)
	case "instructions", "instr":
		return runLibraryInstructions(mgr, rest, in, out)
	case "mcp":
		return runLibraryMCP(mgr, rest, out)
	case "skill", "skills":
		return runLibrarySkill(mgr, rest, out)
	case "project", "projects":
		return runLibraryProject(mgr, rest, in, out)
	default:
		printLibraryHelp(out)
		return fmt.Errorf("unknown library subcommand %q", sub)
	}
}

func printLibraryHelp(w io.Writer) {
	fmt.Fprintln(w, cliT(`clowder library — 统一管理所有本机 Agent 的指令集、Skills、MCP 与项目级配置

用法:
  clowder library [status] [--json]                        查看资源库总览
  clowder library sync [--json]                            全量同步到已安装 Agent 与项目
  clowder library targets [--json]                         查看已检测到的本机 Agent 与路径
  clowder library import-magpie [--from ~/.config/magpie] [--dry-run] [--takeover] [--json]
                                                           从 Magpie 无损导入并接管

指令集 (instructions):
  clowder library instructions                             列出/查看指令集
  clowder library instructions set <file|-> [--set default|<id>] [--name "名称"]
  clowder library instructions add <名称> [--file <file>|-] [--agents a,b...|all]
  clowder library instructions toggle <id> <on|off>
  clowder library instructions agents <a,b...|all|none> [--set <id>]
  clowder library instructions restore <user-profile|commons-db>
  clowder library instructions rm <id>

MCP 服务器 (mcp):
  clowder library mcp                                      列出 MCP 服务器
  clowder library mcp add <name> <url | command args...> [--agents a,b...|all] [--env K=V] [--header K=V] [--note "..."] [--local]
  clowder library mcp show <name>
  clowder library mcp agents <name> <a,b...|all|none>
  clowder library mcp on|off <name> [--cleanup-external] [--json]
  clowder library mcp cleanup <name> [--json]
  clowder library mcp rm <name> [--cleanup-external] [--json]

技能库 (skill):
  clowder library skill                                    列出技能
  clowder library skill add <local-dir | owner/repo | git-url> [--agents a,b...|all]
  clowder library skill agents <name> <a,b...|all|none>
  clowder library skill how <link|copy>
  clowder library skill resolve <takeover|stop> <--all|name...> [--agents a,b] [--json]
  clowder library skill rm <name> [--no-backup]

项目级配置 (project):
  clowder library project [list]
  clowder library project add|rm <dir>
  clowder library project instructions <dir> [--file <file>|-|<text>] [--agents a,b...|all|none]
  clowder library project skill <dir> <skill> <a,b...|all|none>
  clowder library project mcp <dir> <server> <a,b...|all|none>`, `clowder library — Manage shared instructions, Skills, MCP servers, and project overrides

Usage:
  clowder library [status] [--json]                        Show library overview
  clowder library sync [--json]                            Sync everything to installed agents and projects
  clowder library targets [--json]                         List detected local agents and config paths
  clowder library import-magpie [--from ~/.config/magpie] [--dry-run] [--takeover] [--json]
                                                           Import and take over from Magpie

Instructions:
  clowder library instructions                             List/view instruction sets
  clowder library instructions set <file|-> [--set default|<id>] [--name "Name"]
  clowder library instructions add <name> [--file <file>|-] [--agents a,b...|all]
  clowder library instructions toggle <id> <on|off>
  clowder library instructions agents <a,b...|all|none> [--set <id>]
  clowder library instructions restore <user-profile|commons-db>
  clowder library instructions rm <id>

MCP Servers:
  clowder library mcp                                      List MCP servers
  clowder library mcp add <name> <url | command args...> [--agents a,b...|all] [--env K=V] [--header K=V] [--note "..."] [--local]
  clowder library mcp show <name>
  clowder library mcp agents <name> <a,b...|all|none>
  clowder library mcp on|off <name> [--cleanup-external] [--json]
  clowder library mcp cleanup <name> [--json]
  clowder library mcp rm <name> [--cleanup-external] [--json]

Skills:
  clowder library skill                                    List skills
  clowder library skill add <local-dir | owner/repo | git-url> [--agents a,b...|all]
  clowder library skill agents <name> <a,b...|all|none>
  clowder library skill how <link|copy>
  clowder library skill resolve <takeover|stop> <--all|name...> [--agents a,b] [--json]
  clowder library skill rm <name> [--no-backup]

Project Overrides:
  clowder library project [list]
  clowder library project add|rm <dir>
  clowder library project instructions <dir> [--file <file>|-|<text>] [--agents a,b...|all|none]
  clowder library project skill <dir> <skill> <a,b...|all|none>
  clowder library project mcp <dir> <server> <a,b...|all|none>`))
}

func resourceSelection(raw string) ([]string, bool) {
	if strings.EqualFold(strings.TrimSpace(raw), "all") {
		return []string{}, true
	}
	return explicitAgentIDs(strings.TrimSpace(raw)), false
}

func resourceScope(ids []string, all bool) string {
	if all {
		return "all"
	}
	return formatAgentList(ids)
}

func resolveAgentArg(mgr *library.Manager, raw string, kind string) ([]string, error) {
	raw = strings.TrimSpace(raw)
	if strings.EqualFold(raw, "all") {
		view, err := mgr.View()
		if err != nil {
			return nil, err
		}
		var out []string
		for _, t := range view.Targets {
			switch kind {
			case "instructions":
				if t.CanInstructions {
					out = append(out, t.ID)
				}
			case "mcp":
				if t.CanMCP {
					out = append(out, t.ID)
				}
			case "skill":
				if t.CanSkills {
					out = append(out, t.ID)
				}
			default:
				out = append(out, t.ID)
			}
		}
		return out, nil
	}
	return explicitAgentIDs(raw), nil
}

func explicitAgentIDs(raw string) []string {
	if strings.EqualFold(raw, "none") || raw == "-" {
		return []string{}
	}
	parts := strings.Split(raw, ",")
	var out []string
	for _, p := range parts {
		p = strings.TrimSpace(p)
		if p != "" {
			out = append(out, p)
		}
	}
	return out
}

func finishSync(out io.Writer, res library.SyncResult, err error) error {
	if err != nil {
		return err
	}
	return printSyncResult(out, res, false)
}

func printSyncResult(out io.Writer, res library.SyncResult, asJSON bool) error {
	if asJSON {
		return writeJSONOut(out, res)
	}
	fmt.Fprintf(out, "已同步（变更 %d 处，异常 %d 项）\n", res.Changed, len(res.Problems))
	for _, p := range res.Problems {
		if p.Code == library.ProblemCodeSkillUnmanaged {
			target := p.Path
			if target == "" {
				target = p.Item
			}
			fmt.Fprintf(out, "  ! [%s/%s] %s: 已有未托管同名技能（原文件已保留：%s）。可在资源库界面处理，或运行 clowder library skill resolve takeover|stop --all。\n", p.Scope, p.Kind, p.Item, target)
			continue
		}
		fmt.Fprintf(out, "  ! [%s/%s] %s: %s\n", p.Scope, p.Kind, p.Item, p.Error)
	}
	return nil
}

func runLibraryStatus(mgr *library.Manager, args []string, out io.Writer) error {
	fs := flag.NewFlagSet("library status", flag.ContinueOnError)
	fs.SetOutput(out)
	asJSON := fs.Bool("json", false, "output JSON")
	if err := fs.Parse(args); err != nil {
		return err
	}
	view, err := mgr.View()
	if err != nil {
		return err
	}
	if *asJSON {
		return writeJSONOut(out, view)
	}

	fmt.Fprintf(out, "Clowder 资源库 (%s)\n", view.Dir)
	var targetNames []string
	for _, t := range view.Targets {
		targetNames = append(targetNames, t.ID)
	}
	fmt.Fprintf(out, "已检测 Agent (%d): %s\n", len(view.Targets), strings.Join(targetNames, ", "))

	fmt.Fprintf(out, "\n指令集 (%d) → %s\n", len(view.InstrSets), formatAgentList(view.InstrAgents))
	for _, s := range view.InstrSets {
		state := "开"
		if !s.On {
			state = "关"
		}
		scope := "全部开启的 Agent"
		if s.Picked {
			scope = formatAgentList(s.Agents)
		}
		fmt.Fprintf(out, "  [%s] %s (%s) · %d 行 · %s\n", state, s.Name, s.ID, s.Lines, scope)
	}

	fmt.Fprintf(out, "\nMCP 服务器 (%d)\n", len(view.MCP))
	for _, s := range view.MCP {
		target := s.Command
		if s.Remote() {
			target = s.URL
		} else if len(s.Args) > 0 {
			target += " " + strings.Join(s.Args, " ")
		}
		flagStr := ""
		if s.Disabled {
			flagStr = " [已停用]"
		}
		fmt.Fprintf(out, "  %s (%s)%s %s → %s\n", s.Name, s.Transport, flagStr, target, resourceScope(s.Agents, s.AllAgents))
	}
	if len(view.DiscoveredMCP) > 0 {
		var disc []string
		for _, d := range view.DiscoveredMCP {
			disc = append(disc, fmt.Sprintf("%s (%s)", d.Name, d.AgentID))
		}
		fmt.Fprintf(out, "  未入库（本机 Agent 已有）: %s\n", strings.Join(disc, ", "))
	}

	fmt.Fprintf(out, "\nSkills (%d, 模式: %s)\n", len(view.Skills), view.SkillMode)
	for _, sk := range view.Skills {
		fmt.Fprintf(out, "  %s → %s\n", sk.Name, resourceScope(sk.Agents, sk.AllAgents))
	}

	if len(view.Projects) > 0 {
		fmt.Fprintf(out, "\n项目级配置 (%d)\n", len(view.Projects))
		for _, p := range view.Projects {
			fmt.Fprintf(out, "  %s (指令:%d人 Skills:%d MCP:%d)\n", p.Dir, len(p.InstrAgents), len(p.Skills), len(p.Servers))
		}
	}
	return nil
}

func formatAgentList(a []string) string {
	if len(a) == 0 {
		return "无"
	}
	return strings.Join(a, ", ")
}

func runLibrarySync(mgr *library.Manager, args []string, out io.Writer) error {
	fs := flag.NewFlagSet("library sync", flag.ContinueOnError)
	fs.SetOutput(out)
	asJSON := fs.Bool("json", false, "output JSON")
	if err := fs.Parse(args); err != nil {
		return err
	}
	res, err := mgr.Sync()
	if err != nil {
		return err
	}
	return printSyncResult(out, res, *asJSON)
}

func writeJSONOut(out io.Writer, v any) error {
	enc := json.NewEncoder(out)
	enc.SetIndent("", "  ")
	return enc.Encode(v)
}

func runLibraryTargets(mgr *library.Manager, args []string, out io.Writer) error {
	fs := flag.NewFlagSet("library targets", flag.ContinueOnError)
	fs.SetOutput(out)
	asJSON := fs.Bool("json", false, "output JSON")
	if err := fs.Parse(args); err != nil {
		return err
	}
	view, err := mgr.View()
	if err != nil {
		return err
	}
	if *asJSON {
		return writeJSONOut(out, view.Targets)
	}
	for _, t := range view.Targets {
		fmt.Fprintf(out, "%-12s %-18s instr=%s | mcp=%s (%s) | skills=%s\n", t.ID, t.Name, t.InstructionsPath, t.MCPPath, t.MCPFormat, t.SkillsDir)
	}
	return nil
}

func runLibraryImportMagpie(mgr *library.Manager, args []string, out io.Writer) error {
	fs := flag.NewFlagSet("library import-magpie", flag.ContinueOnError)
	fs.SetOutput(out)
	from := fs.String("from", "", "Magpie config dir (default ~/.config/magpie)")
	dryRun := fs.Bool("dry-run", false, "Preview without writing")
	takeover := fs.Bool("takeover", false, "Immediately sync to replace Magpie markers/symlinks")
	asJSON := fs.Bool("json", false, "Output JSON")
	if err := fs.Parse(args); err != nil {
		return err
	}
	res, err := mgr.ImportFromMagpie(*from, *dryRun, *takeover)
	if err != nil {
		return err
	}
	if *asJSON {
		return writeJSONOut(out, res)
	}
	mode := "已导入"
	if res.DryRun {
		mode = "预演（未写入）"
	}
	fmt.Fprintf(out, "%s（来源 %s）：指令集 %d 套，MCP %d 个，Skills %d 个，项目 %d 个\n",
		mode, res.SourceDir, res.SetsImported, res.MCPImported, res.SkillsImported, res.ProjectsImported)
	if len(res.Skipped) > 0 {
		fmt.Fprintf(out, "跳过: %s\n", strings.Join(res.Skipped, "; "))
	}
	if *takeover && !res.DryRun {
		return printSyncResult(out, res.Sync, false)
	}
	return nil
}

func runLibraryInstructions(mgr *library.Manager, args []string, in io.Reader, out io.Writer) error {
	if len(args) == 0 {
		view, err := mgr.View()
		if err != nil {
			return err
		}
		for _, s := range view.InstrSets {
			fmt.Fprintf(out, "=== %s (%s) [on=%v] ===\n%s\n\n", s.Name, s.ID, s.On, s.Text)
		}
		return nil
	}
	sub, rest := args[0], args[1:]
	if libraryHelpRequested(sub, rest, out, "toggle", "restore", "rm", "delete") {
		return nil
	}
	switch sub {
	case "set":
		return runLibraryInstrSet(mgr, rest, in, out)
	case "add":
		return runLibraryInstrAdd(mgr, rest, in, out)
	case "toggle":
		if len(rest) < 2 {
			return fmt.Errorf("usage: clowder library instructions toggle <id> <on|off>")
		}
		on := rest[1] == "on" || rest[1] == "true" || rest[1] == "1"
		res, err := mgr.UpdateInstructionSet(rest[0], library.UpdateInstrSetInput{On: &on})
		return finishSync(out, res, err)
	case "agents":
		return runLibraryInstrAgents(mgr, rest, out)
	case "restore":
		if len(rest) < 1 {
			return fmt.Errorf("usage: clowder library instructions restore <user-profile|commons-db>")
		}
		restored, res, err := mgr.RestoreBuiltinInstructionSet(rest[0])
		if err != nil {
			return err
		}
		fmt.Fprintf(out, "已恢复内置指令集: %s (%s)\n", restored.Name, restored.ID)
		return printSyncResult(out, res, false)
	case "router":
		return runLibraryMCPRouter(mgr, rest, out)
	case "rm", "delete":
		if len(rest) < 1 {
			return fmt.Errorf("usage: clowder library instructions rm <id>")
		}
		res, err := mgr.DeleteInstructionSet(rest[0])
		return finishSync(out, res, err)
	default:
		return fmt.Errorf("unknown instructions subcommand %q", sub)
	}
}

func runLibraryInstrSet(mgr *library.Manager, rest []string, in io.Reader, out io.Writer) error {
	fs := flag.NewFlagSet("library instructions set", flag.ContinueOnError)
	setID := fs.String("set", library.DefaultSetID, "Instruction set ID")
	name := fs.String("name", "", "Optional display name")
	reordered := reorderFlagsFirst(rest, map[string]bool{"--set": true, "-set": true, "--name": true, "-name": true}, nil)
	if err := fs.Parse(reordered); err != nil {
		return err
	}
	if fs.NArg() < 1 {
		return fmt.Errorf("usage: clowder library instructions set <file|-> [--set <id>] [--name <title>]")
	}
	text, err := readFileOrStdin(fs.Arg(0), in)
	if err != nil {
		return err
	}
	upd := library.UpdateInstrSetInput{Text: &text}
	if *name != "" {
		upd.Name = name
	}
	res, err := mgr.UpdateInstructionSet(*setID, upd)
	return finishSync(out, res, err)
}

func runLibraryInstrAdd(mgr *library.Manager, rest []string, in io.Reader, out io.Writer) error {
	fs := flag.NewFlagSet("library instructions add", flag.ContinueOnError)
	file := fs.String("file", "", "File path or - for stdin")
	agentsFlag := fs.String("agents", "", "Comma-separated agents or all")
	reordered := reorderFlagsFirst(rest, map[string]bool{"--file": true, "-file": true, "--agents": true, "-agents": true}, nil)
	if err := fs.Parse(reordered); err != nil {
		return err
	}
	if fs.NArg() < 1 {
		return fmt.Errorf("usage: clowder library instructions add <name> [--file <file>|-] [--agents a,b...]")
	}
	var text string
	if *file != "" {
		var err error
		text, err = readFileOrStdin(*file, in)
		if err != nil {
			return err
		}
	}
	var agents []string
	if *agentsFlag != "" {
		var err error
		agents, err = resolveAgentArg(mgr, *agentsFlag, "instructions")
		if err != nil {
			return err
		}
	}
	created, res, err := mgr.CreateInstructionSet(fs.Arg(0), text, agents, true)
	if err != nil {
		return err
	}
	fmt.Fprintf(out, "已创建指令集 %s (%s)\n", created.Name, created.ID)
	return printSyncResult(out, res, false)
}

func runLibraryInstrAgents(mgr *library.Manager, rest []string, out io.Writer) error {
	fs := flag.NewFlagSet("library instructions agents", flag.ContinueOnError)
	setID := fs.String("set", "", "Optional specific instruction set ID")
	reordered := reorderFlagsFirst(rest, map[string]bool{"--set": true, "-set": true}, nil)
	if err := fs.Parse(reordered); err != nil {
		return err
	}
	if fs.NArg() < 1 {
		return fmt.Errorf("usage: clowder library instructions agents <a,b...|all|none> [--set <id>]")
	}
	agents, err := resolveAgentArg(mgr, fs.Arg(0), "instructions")
	if err != nil {
		return err
	}
	if *setID != "" {
		picked := true
		if strings.EqualFold(fs.Arg(0), "all") {
			picked = false
			agents = nil
		}
		res, err := mgr.UpdateInstructionSet(*setID, library.UpdateInstrSetInput{Agents: &agents, Picked: &picked})
		return finishSync(out, res, err)
	}
	res, err := mgr.SetInstructionAgents(agents)
	return finishSync(out, res, err)
}

type kvSliceFlag map[string]string

func (k kvSliceFlag) String() string { return "" }
func (k kvSliceFlag) Set(val string) error {
	key, v, ok := strings.Cut(val, "=")
	if !ok || strings.TrimSpace(key) == "" {
		return fmt.Errorf("expected KEY=VALUE, got %q", val)
	}
	k[strings.TrimSpace(key)] = v
	return nil
}

func runLibraryMCP(mgr *library.Manager, args []string, out io.Writer) error {
	if len(args) == 0 || args[0] == "list" || args[0] == "ls" {
		view, err := mgr.View()
		if err != nil {
			return err
		}
		for _, s := range view.MCP {
			if view.MCPRouter.Enabled {
				fmt.Fprintf(out, "%-20s %-6s %-7s agents=[%s]\n", s.Name, s.Transport, s.EffectiveRouteMode(), resourceScope(s.Agents, s.AllAgents))
			} else {
				fmt.Fprintf(out, "%-20s %-6s agents=[%s]\n", s.Name, s.Transport, resourceScope(s.Agents, s.AllAgents))
			}
		}
		return nil
	}
	sub, rest := args[0], args[1:]
	if libraryHelpRequested(sub, rest, out, "show", "agents", "on", "off", "rm", "delete", "cleanup") {
		return nil
	}
	switch sub {
	case "add":
		return runLibraryMCPAdd(mgr, rest, out)
	case "show":
		if len(rest) < 1 {
			return fmt.Errorf("usage: clowder library mcp show <name>")
		}
		s, ok, err := mgr.GetMCP(rest[0])
		if err != nil {
			return err
		}
		if !ok {
			return fmt.Errorf("MCP server %q not found", rest[0])
		}
		return writeJSONOut(out, s)
	case "agents":
		if len(rest) < 2 {
			return fmt.Errorf("usage: clowder library mcp agents <name> <a,b...|all|none>")
		}
		agents, all := resourceSelection(rest[1])
		res, err := mgr.SetMCPAgents(rest[0], agents, all)
		return finishSync(out, res, err)
	case "on", "off", "cleanup", "rm", "delete":
		return runLibraryMCPAction(mgr, sub, rest, out)
	case "router":
		return runLibraryMCPRouter(mgr, rest, out)
	default:
		return fmt.Errorf("unknown mcp subcommand %q", sub)
	}
}

func runLibraryMCPAction(mgr *library.Manager, sub string, rest []string, out io.Writer) error {
	fs := flag.NewFlagSet("library mcp "+sub, flag.ContinueOnError)
	fs.SetOutput(out)
	ext := fs.Bool("cleanup-external", false, "Backup and remove matching external configs")
	asJSON := fs.Bool("json", false, "Output JSON")
	if err := fs.Parse(reorderFlagsFirst(rest, nil, map[string]bool{"--json": true, "-json": true, "--cleanup-external": true, "-cleanup-external": true})); err != nil {
		return err
	}
	if fs.NArg() < 1 {
		return fmt.Errorf("usage: clowder library mcp %s <name> [--cleanup-external] [--json]", sub)
	}
	name := fs.Arg(0)
	if sub == "cleanup" {
		cr, err := mgr.CleanupLibraryMCP(name)
		if err != nil {
			return err
		}
		return printMCPCleanupResult(out, cr, *asJSON)
	}
	var res library.SyncResult
	var err error
	if sub == "on" || sub == "off" {
		res, err = mgr.ToggleMCP(name, sub == "on", sub == "off" && *ext)
	} else {
		res, err = mgr.DeleteMCP(name, *ext)
	}
	if err != nil {
		return err
	}
	if serr := printSyncResult(out, res, *asJSON); serr != nil {
		return serr
	}
	if res.Cleanup == nil {
		return nil
	}
	if *asJSON {
		if len(res.Cleanup.Failed) > 0 {
			return fmt.Errorf("cleanup %q failed on %d agent(s)", name, len(res.Cleanup.Failed))
		}
		return nil
	}
	return printMCPCleanupResult(out, *res.Cleanup, false)
}

func printMCPCleanupResult(out io.Writer, r library.MCPCleanupResult, asJSON bool) error {
	if asJSON {
		if err := writeJSONOut(out, r); err != nil {
			return err
		}
	} else {
		fmt.Fprintf(out, "已清理「%s」（移除 %d，失败 %d）\n", r.Name, len(r.Removed), len(r.Failed))
		for _, p := range r.BackupPaths {
			fmt.Fprintf(out, "  备份: %s\n", p)
		}
		for s, msg := range r.Failed {
			fmt.Fprintf(out, "  失败 [%s]: %s\n", s, msg)
		}
	}
	if len(r.Failed) > 0 {
		return fmt.Errorf("cleanup %q failed on %d agent(s)", r.Name, len(r.Failed))
	}
	return nil
}

func runLibraryMCPAdd(mgr *library.Manager, rest []string, out io.Writer) error {
	fs := flag.NewFlagSet("library mcp add", flag.ContinueOnError)
	agentsFlag := fs.String("agents", "all", "Comma-separated agents, all, or none")
	transport := fs.String("transport", "", "stdio | http | sse (auto-detected)")
	note := fs.String("note", "", "Note")
	local := fs.Bool("local", false, "Local-only server")
	envMap := kvSliceFlag{}
	headerMap := kvSliceFlag{}
	fs.Var(envMap, "env", "Environment variable KEY=VALUE (repeatable)")
	fs.Var(headerMap, "header", "HTTP header KEY=VALUE (repeatable)")

	// Split at "--" so command flags aren't parsed as CLI flags
	beforeDD := rest
	var afterDD []string
	for i, a := range rest {
		if a == "--" {
			beforeDD = rest[:i]
			afterDD = rest[i+1:]
			break
		}
	}
	reordered := reorderFlagsFirst(beforeDD, map[string]bool{
		"--agents": true, "-agents": true, "--transport": true, "-transport": true,
		"--note": true, "-note": true, "--env": true, "-env": true, "--header": true, "-header": true,
	}, map[string]bool{"--local": true, "-local": true})
	if err := fs.Parse(reordered); err != nil {
		return err
	}
	pos := append(fs.Args(), afterDD...)
	if len(pos) < 2 {
		return fmt.Errorf("usage: clowder library mcp add <name> <url | command args...> [--agents a,b...]")
	}
	agents, all := resourceSelection(*agentsFlag)
	srv := library.MCPServer{
		Name: pos[0], Agents: agents, AllAgents: all, Note: *note, Local: *local,
		Env: map[string]string(envMap), Headers: map[string]string(headerMap),
	}
	target := pos[1]
	if strings.HasPrefix(target, "http://") || strings.HasPrefix(target, "https://") {
		srv.URL = target
		if *transport == "sse" {
			srv.Transport = "sse"
		} else {
			srv.Transport = "http"
		}
	} else {
		srv.Transport = "stdio"
		srv.Command = target
		srv.Args = pos[2:]
	}
	if *transport != "" {
		srv.Transport = *transport
	}
	res, err := mgr.UpsertMCP(srv)
	return finishSync(out, res, err)
}

func runLibraryMCPRouter(mgr *library.Manager, args []string, out io.Writer) error {
	const usage = "usage: clowder library mcp router [status|on|off|server <name> <router|direct>|agent <id> <ondemand|passthrough|direct|default>|reset]"
	if len(args) > 0 && (isHelpFlag(args[0]) || args[0] == "help") {
		fmt.Fprintln(out, usage)
		return nil
	}
	if len(args) == 0 || args[0] == "status" {
		view, err := mgr.View()
		if err != nil {
			return err
		}
		state := map[bool]string{true: "on", false: "off"}[view.MCPRouter.Enabled]
		fmt.Fprintf(out, "MCP Router: %s (entry: %s)\n", state, view.MCPRouter.EntryName)
		for _, t := range view.Targets {
			if t.Installed && t.CanMCP {
				fmt.Fprintf(out, "  agent %-12s mode=%s\n", t.ID, view.MCPRouter.Agents[t.ID])
			}
		}
		return nil
	}
	var res library.SyncResult
	var err error
	switch args[0] {
	case "on", "off":
		res, err = mgr.SetMCPRouter(args[0] == "on")
	case "server":
		if len(args) < 3 {
			return fmt.Errorf("usage: clowder library mcp router server <name> <router|direct>")
		}
		res, err = mgr.SetMCPRouterServerMode(args[1], args[2])
	case "agent":
		if len(args) < 3 {
			return fmt.Errorf("usage: clowder library mcp router agent <agentId> <ondemand|passthrough|direct|default>")
		}
		res, err = mgr.SetMCPRouterAgentMode(args[1], args[2])
	case "reset":
		res, err = mgr.ResetMCPRouterAgentModes()
	default:
		return fmt.Errorf("%s", usage)
	}
	return finishSync(out, res, err)
}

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
	sub := args[0]
	rest := args[1:]
	if libraryHelpRequested(sub, rest, out, "agents", "how", "mode") {
		return nil
	}
	switch sub {
	case "add", "install", "import":
		fs := flag.NewFlagSet("library skill add", flag.ContinueOnError)
		agentsFlag := fs.String("agents", "all", "Comma-separated agents, all, or none")
		replaceFlag := fs.String("replace", "", "Comma-separated existing skill names to back up and replace")
		reordered := reorderFlagsFirst(rest, map[string]bool{
			"--agents": true, "-agents": true,
			"--replace": true, "-replace": true,
		}, nil)
		if err := fs.Parse(reordered); err != nil {
			return err
		}
		if fs.NArg() < 1 {
			return fmt.Errorf("usage: clowder library skill add <local-dir | owner/repo | git-url> [--agents a,b...|all] [--replace name1,name2]")
		}
		agents, all := resourceSelection(*agentsFlag)
		var replaceNames []string
		if strings.TrimSpace(*replaceFlag) != "" {
			replaceNames = explicitAgentIDs(*replaceFlag)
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
	case "router":
		return runLibraryMCPRouter(mgr, rest, out)
	case "resolve":
		return runLibrarySkillResolve(mgr, rest, out)
	case "rm", "delete":
		fs := flag.NewFlagSet("library skill rm", flag.ContinueOnError)
		noBackup := fs.Bool("no-backup", false, "Delete without backup")
		reordered := reorderFlagsFirst(rest, nil, map[string]bool{"--no-backup": true, "-no-backup": true})
		if err := fs.Parse(reordered); err != nil {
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

func runLibraryProject(mgr *library.Manager, args []string, in io.Reader, out io.Writer) error {
	if len(args) == 0 || args[0] == "list" || args[0] == "ls" {
		view, err := mgr.View()
		if err != nil {
			return err
		}
		for _, p := range view.Projects {
			fmt.Fprintf(out, "%s (instr=%d skills=%d mcp=%d git=%v)\n", p.Dir, len(p.InstrAgents), len(p.Skills), len(p.Servers), p.InGit)
		}
		return nil
	}
	sub := args[0]
	rest := args[1:]
	if libraryHelpRequested(sub, rest, out, "add", "rm", "remove", "delete", "skill", "mcp", "server") {
		return nil
	}
	switch sub {
	case "add":
		if len(rest) < 1 {
			return fmt.Errorf("usage: clowder library project add <dir>")
		}
		p, res, err := mgr.AddProject(rest[0])
		if err != nil {
			return err
		}
		fmt.Fprintf(out, "已添加项目 %s\n", p.Dir)
		return printSyncResult(out, res, false)
	case "rm", "remove", "delete":
		if len(rest) < 1 {
			return fmt.Errorf("usage: clowder library project rm <dir>")
		}
		res, err := mgr.RemoveProject(rest[0])
		return finishSync(out, res, err)
	case "instructions", "instr":
		fs := flag.NewFlagSet("library project instructions", flag.ContinueOnError)
		file := fs.String("file", "", "Read project instructions from file or -")
		agentsFlag := fs.String("agents", "claude,codex", "Agents to write project instructions for")
		reordered := reorderFlagsFirst(rest, map[string]bool{"--file": true, "-file": true, "--agents": true, "-agents": true}, nil)
		if err := fs.Parse(reordered); err != nil {
			return err
		}
		if fs.NArg() < 1 {
			return fmt.Errorf("usage: clowder library project instructions <dir> [--file <f>|-|<text>] [--agents a,b...]")
		}
		dir := fs.Arg(0)
		var text string
		if *file != "" {
			var err error
			text, err = readFileOrStdin(*file, in)
			if err != nil {
				return err
			}
		} else if fs.NArg() >= 2 {
			text = strings.Join(fs.Args()[1:], " ")
		}
		agents, err := resolveAgentArg(mgr, *agentsFlag, "instructions")
		if err != nil {
			return err
		}
		res, err := mgr.SetProjectInstructions(dir, text, agents)
		return finishSync(out, res, err)
	case "skill":
		if len(rest) < 3 {
			return fmt.Errorf("usage: clowder library project skill <dir> <skill> <a,b...|all|none>")
		}
		agents, err := resolveAgentArg(mgr, rest[2], "skill")
		if err != nil {
			return err
		}
		res, err := mgr.SetProjectSkill(rest[0], rest[1], agents)
		return finishSync(out, res, err)
	case "mcp", "server":
		if len(rest) < 3 {
			return fmt.Errorf("usage: clowder library project mcp <dir> <server> <a,b...|all|none>")
		}
		agents, err := resolveAgentArg(mgr, rest[2], "mcp")
		if err != nil {
			return err
		}
		res, err := mgr.SetProjectMCP(rest[0], rest[1], agents)
		return finishSync(out, res, err)
	default:
		return fmt.Errorf("unknown project subcommand %q", sub)
	}
}

func readFileOrStdin(arg string, in io.Reader) (string, error) {
	if arg == "-" {
		b, err := io.ReadAll(io.LimitReader(in, 2*1024*1024))
		return string(b), err
	}
	b, err := os.ReadFile(arg)
	return string(b), err
}
