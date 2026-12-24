package main

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"strings"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/accounts"
)

func runAccountsCLI(args []string, defaultDB string, out io.Writer) error {
	fs := flag.NewFlagSet("accounts", flag.ContinueOnError)
	fs.SetOutput(io.Discard)
	dataPath := fs.String("data", defaultDB, "SQLite database path")
	asJSON := fs.Bool("json", false, "output JSON")

	// Extract optional global flags before or after subcommand.
	var rest []string
	for i := 0; i < len(args); i++ {
		a := args[i]
		if a == "--json" {
			*asJSON = true
			continue
		}
		if a == "--data" && i+1 < len(args) {
			*dataPath = args[i+1]
			i++
			continue
		}
		if strings.HasPrefix(a, "--data=") {
			*dataPath = strings.TrimPrefix(a, "--data=")
			continue
		}
		if a == "-h" || a == "--help" || a == "help" {
			printAccountsHelp(out)
			return nil
		}
		rest = append(rest, a)
	}

	mgr := accounts.NewManager(accounts.DefaultVaultPathForDB(*dataPath))
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()

	sub := "list"
	if len(rest) > 0 {
		sub = strings.ToLower(strings.TrimSpace(rest[0]))
		rest = rest[1:]
	}

	switch sub {
	case "list", "ls":
		return runAccountsListCLI(ctx, mgr, *asJSON, out)
	case "switch", "use":
		return runAccountsSwitchCLI(ctx, mgr, rest, *dataPath, *asJSON, out)
	case "import-magpie":
		res, err := mgr.ImportFromMagpie(ctx)
		if err != nil {
			return err
		}
		if *asJSON {
			return json.NewEncoder(out).Encode(res)
		}
		fmt.Fprintf(out, "✓ 已从 Magpie 导入 %d 个账号，跳过 %d 个已存在账号\n", res.Imported, res.Skipped)
		return nil
	case "auto-switch":
		return runAccountsAutoSwitchCLI(mgr, rest, *dataPath, *asJSON, out)
	default:
		printAccountsHelp(out)
		return fmt.Errorf("未知子命令 %q", sub)
	}
}

func runAccountsListCLI(ctx context.Context, mgr *accounts.Manager, asJSON bool, out io.Writer) error {
	snap := mgr.List(ctx)
	if asJSON {
		enc := json.NewEncoder(out)
		enc.SetIndent("", "  ")
		return enc.Encode(snap)
	}
	if len(snap.Accounts) == 0 && len(snap.Providers) == 0 {
		fmt.Fprintln(out, "暂无已记住的账号或 API 服务商。")
		return nil
	}
	for _, a := range snap.Accounts {
		mark := " "
		if a.Active {
			mark = "*"
		} else if a.Lapsed != "" {
			mark = "!"
		}
		plan := ""
		if a.Plan != "" {
			plan = " [" + a.Plan + "]"
		}
		extra := ""
		if a.Email != "" && a.Alias != a.Email {
			extra = " (" + a.Email + ")"
		}
		if a.Lapsed != "" {
			extra += " — 需重新登录"
		}
		fmt.Fprintf(out, "%s %-11s %s%s%s\n", mark, a.Adapter, a.Alias, plan, extra)
	}
	if len(snap.Providers) > 0 {
		if len(snap.Accounts) > 0 {
			fmt.Fprintln(out, "")
		}
		fmt.Fprintln(out, "API 服务商:")
		for _, p := range snap.Providers {
			var targets []string
			for t, on := range p.Targets {
				if on {
					targets = append(targets, t)
				}
			}
			syncInfo := "未同步"
			if len(targets) > 0 {
				syncInfo = "→ " + strings.Join(targets, ",")
			}
			fmt.Fprintf(out, "  %-14s %d 把 Key  %s\n", p.Name, len(p.Keys), syncInfo)
		}
	}
	return nil
}

func runAccountsSwitchCLI(ctx context.Context, mgr *accounts.Manager, rest []string, dataPath string, asJSON bool, out io.Writer) error {
	if len(rest) < 2 {
		return errors.New(cliT("用法: clowder accounts switch <cli> <备注|邮箱|ID>", "Usage: clowder accounts switch <cli> <label|email|id>"))
	}
	query := strings.Join(rest[1:], " ")
	if base := resolvePeerAPIURL("", dataPath); base != "" {
		var resp struct {
			Account accounts.AccountView `json:"account"`
		}
		if apiErr := companionDoJSON("POST", base+"/api/v1/accounts/switch", map[string]string{
			"adapter": rest[0],
			"query":   query,
		}, nil, &resp); apiErr == nil && resp.Account.ID != "" {
			if asJSON {
				return json.NewEncoder(out).Encode(resp.Account)
			}
			fmt.Fprintf(out, "✓ %s 已切换至 %s (%s)\n", resp.Account.Adapter, resp.Account.Alias, resp.Account.User)
			return nil
		}
	}
	view, err := mgr.SwitchByAdapter(ctx, rest[0], query)
	if err != nil {
		return err
	}
	if asJSON {
		return json.NewEncoder(out).Encode(view)
	}
	fmt.Fprintf(out, "✓ %s 已切换至 %s (%s)\n", view.Adapter, view.Alias, view.User)
	return nil
}

func runAccountsAutoSwitchCLI(mgr *accounts.Manager, rest []string, dataPath string, asJSON bool, out io.Writer) error {
	if len(rest) < 2 {
		return errors.New(cliT("用法: clowder accounts auto-switch <cli> <on|off>", "Usage: clowder accounts auto-switch <cli> <on|off>"))
	}
	on := strings.EqualFold(rest[1], "on") || strings.EqualFold(rest[1], "true") || rest[1] == "1"
	stateStr := "已关闭"
	if on {
		stateStr = "已开启"
	}
	if base := resolvePeerAPIURL("", dataPath); base != "" {
		var resp struct {
			AutoSwitch map[string]bool `json:"autoSwitch"`
		}
		if apiErr := companionDoJSON("PUT", base+"/api/v1/accounts/auto-switch", map[string]any{
			"adapter": rest[0],
			"enabled": on,
		}, nil, &resp); apiErr == nil && resp.AutoSwitch != nil {
			if asJSON {
				return json.NewEncoder(out).Encode(resp.AutoSwitch)
			}
			fmt.Fprintf(out, "✓ %s 额度耗尽自动切下一个：%s\n", rest[0], stateStr)
			return nil
		}
	}
	auto, err := mgr.SetAutoSwitch(rest[0], on)
	if err != nil {
		return err
	}
	if asJSON {
		return json.NewEncoder(out).Encode(auto)
	}
	fmt.Fprintf(out, "✓ %s 额度耗尽自动切下一个：%s\n", rest[0], stateStr)
	return nil
}

func printAccountsHelp(out io.Writer) {
	fmt.Fprint(out, cliT(`clowder accounts — 管理全量内置 CLI 的多账号保险库

用法:
  clowder accounts [list] [--json]               列出全部已记住账号与当前活跃状态
  clowder accounts switch <cli> <备注|邮箱|ID>   单持有者原子切换账号
  clowder accounts import-magpie                 从本机 Magpie logins.json 导入账号
  clowder accounts auto-switch <cli> on|off      开关「额度耗尽自动切下一个」
`, `clowder accounts — Manage multi-account vault for all built-in CLIs

Usage:
  clowder accounts [list] [--json]               List all saved accounts and active status
  clowder accounts switch <cli> <label|email|id> Atomically switch the active account
  clowder accounts import-magpie                 Import accounts from local Magpie logins.json
  clowder accounts auto-switch <cli> on|off      Toggle auto-switch on quota exhaustion
`))
}
