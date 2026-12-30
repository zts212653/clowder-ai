package main

import (
	"flag"
	"fmt"
	"io"
	"slices"
	"strings"

	"github.com/meow-club/clowder-ai-air/internal/library"
)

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
	if err := fs.Parse(reorderFlagsFirst(rest, nil, flagPairSet("json", "cleanup-external"))); err != nil {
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
	if !*asJSON {
		return printMCPCleanupResult(out, *res.Cleanup, false)
	}
	if len(res.Cleanup.Failed) > 0 {
		return fmt.Errorf("cleanup %q failed on %d agent(s)", name, len(res.Cleanup.Failed))
	}
	return nil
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
	if idx := slices.Index(rest, "--"); idx >= 0 {
		beforeDD = rest[:idx]
		afterDD = rest[idx+1:]
	}
	reordered := reorderFlagsFirst(beforeDD, flagPairSet("agents", "transport", "note", "env", "header"), flagPairSet("local"))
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
		srv.Transport = "http"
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
