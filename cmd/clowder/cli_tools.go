package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strings"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/cliupdate"
	"github.com/meow-club/clowder-ai-air/internal/plugins"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/server"
)

func runCLIToolsCommand(args []string, out io.Writer) error {
	return runCLIToolsCommandWithDB(args, "", out)
}

func runCLIToolsCommandWithDB(args []string, defaultDB string, out io.Writer) error {
	asJSON := false
	updateAll := false
	refresh := false
	apiFlag := ""
	dataPath := defaultDB
	var rest []string
	for i := 0; i < len(args); i++ {
		a := args[i]
		switch {
		case a == "--json":
			asJSON = true
		case a == "--all" || a == "-a":
			updateAll = true
		case a == "--refresh":
			refresh = true
		case (a == "--api" || a == "-api") && i+1 < len(args):
			i++
			apiFlag = args[i]
		case strings.HasPrefix(a, "--api="):
			apiFlag = strings.TrimPrefix(a, "--api=")
		case strings.HasPrefix(a, "-api="):
			apiFlag = strings.TrimPrefix(a, "-api=")
		case a == "--data" && i+1 < len(args):
			i++
			dataPath = args[i]
		case strings.HasPrefix(a, "--data="):
			dataPath = strings.TrimPrefix(a, "--data=")
		case a == "-h" || a == "--help" || a == "help":
			printCLIToolsHelp(out)
			return nil
		default:
			rest = append(rest, a)
		}
	}

	sub := "status"
	if len(rest) > 0 {
		sub = strings.ToLower(strings.TrimSpace(rest[0]))
		rest = rest[1:]
	}

	if strings.TrimSpace(dataPath) != "" {
		pm := plugins.NewManager(plugins.DefaultPluginsDir(dataPath), nil)
		server.AttachPluginRegistries(pm)
		pm.Reload()
	}

	if sub == "models" || sub == "model" {
		return runCLIToolsModels(rest, dataPath, apiFlag, refresh, asJSON, out)
	}

	mgr := cliupdate.NewManager(cliupdate.Options{})
	switch sub {
	case "status", "list", "ls", "check":
		return runCLIToolsStatus(mgr, asJSON, out)
	case "install", "add":
		return runCLIToolsInstall(mgr, rest, asJSON, out)
	case "update", "upgrade":
		return runCLIToolsUpdate(mgr, rest, updateAll, asJSON, out)
	default:
		printCLIToolsHelp(out)
		return fmt.Errorf("未知子命令 %q", sub)
	}
}

func runCLIToolsModels(filters []string, defaultDB, apiFlag string, refresh, asJSON bool, out io.Writer) error {
	var harnesses []runtime.DetectedHarness
	base := resolvePeerAPIURL(apiFlag, defaultDB)
	if base != "" {
		endpoint := base + "/api/v1/harnesses"
		if refresh {
			endpoint += "?refresh=1"
		}
		var resp struct {
			Harnesses []runtime.DetectedHarness `json:"harnesses"`
		}
		if err := companionDoJSON(http.MethodGet, endpoint, nil, nil, &resp); err != nil {
			return err
		}
		harnesses = resp.Harnesses
	} else {
		ctx, cancel := context.WithTimeout(context.Background(), 25*time.Second)
		defer cancel()
		harnesses = runtime.DetectLocalHarnesses(ctx)
	}

	if len(filters) > 0 {
		want := make([]string, 0, len(filters))
		for _, f := range filters {
			if t := strings.ToLower(strings.TrimSpace(f)); t != "" {
				want = append(want, t)
			}
		}
		matched := make([]runtime.DetectedHarness, 0, len(want))
		for _, h := range harnesses {
			id := strings.ToLower(h.ID)
			label := strings.ToLower(h.Label)
			for _, w := range want {
				if id == w || label == w {
					matched = append(matched, h)
					break
				}
			}
		}
		if len(matched) == 0 {
			avail := make([]string, 0, len(harnesses))
			for _, h := range harnesses {
				avail = append(avail, h.ID)
			}
			return fmt.Errorf(cliT(
				"未找到匹配适配器 %q（可选：%s）",
				"unknown CLI adapter %q (available: %s)",
			), strings.Join(filters, ", "), strings.Join(avail, ", "))
		}
		harnesses = matched
	}

	if asJSON {
		return encodeIndentedJSON(out, map[string]any{"harnesses": harnesses})
	}

	for i, h := range harnesses {
		if i > 0 {
			fmt.Fprintln(out)
		}
		icon := "·"
		state := cliT("已安装", "installed")
		if !h.Installed {
			icon = "✗"
			state = cliT("未安装", "not installed")
		} else {
			switch h.AuthStatus {
			case "logged_in":
				icon = "✓"
				if h.AuthAccount != "" {
					state = fmt.Sprintf("%s · %s", cliT("已登录", "logged in"), h.AuthAccount)
				} else {
					state = cliT("已登录", "logged in")
				}
			case "logged_out":
				icon = "!"
				state = cliT("未登录", "logged out")
			}
		}
		fmt.Fprintf(out, "%s %-12s (%s)  [%s]\n", icon, h.ID, h.Label, state)

		if h.DefaultModel != "" || h.DefaultEffort != "" {
			def := h.DefaultModel
			if def == "" {
				def = cliT("默认", "default")
			}
			if h.DefaultEffort != "" {
				def = fmt.Sprintf("%s (effort: %s)", def, h.DefaultEffort)
			}
			fmt.Fprintf(out, cliT("  默认模型: %s\n", "  Default:  %s\n"), def)
		}
		if len(h.DefaultEffortLevels) > 0 {
			fmt.Fprintf(out, cliT("  思考强度: %s\n", "  Efforts:  %s\n"), strings.Join(h.DefaultEffortLevels, ", "))
		}
		modelSummary := formatHarnessModelsSummary(h)
		if modelSummary != "" {
			srcTag := ""
			if h.ModelsSource != "" {
				srcTag = " [" + h.ModelsSource + "]"
			}
			fmt.Fprintf(out, cliT("  可选模型%s: %s\n", "  Models%s: %s\n"), srcTag, modelSummary)
		}
	}
	return nil
}

func formatHarnessModelsSummary(h runtime.DetectedHarness) string {
	if len(h.ModelOptions) > 0 {
		parts := make([]string, 0, len(h.ModelOptions))
		for _, opt := range h.ModelOptions {
			id := strings.TrimSpace(opt.ID)
			if id == "" {
				continue
			}
			if len(opt.EffortLevels) > 0 {
				parts = append(parts, fmt.Sprintf("%s [%s]", id, strings.Join(opt.EffortLevels, "/")))
			} else {
				parts = append(parts, id)
			}
		}
		if len(parts) > 0 {
			return strings.Join(parts, ", ")
		}
	}
	if len(h.Models) > 0 {
		return strings.Join(h.Models, ", ")
	}
	return ""
}

func runCLIToolsStatus(mgr *cliupdate.Manager, asJSON bool, out io.Writer) error {
	ctx, cancel := context.WithTimeout(context.Background(), 45*time.Second)
	defer cancel()
	snap := mgr.CheckAll(ctx, true)
	if asJSON {
		enc := json.NewEncoder(out)
		enc.SetIndent("", "  ")
		return enc.Encode(snap)
	}
	for _, c := range snap.CLIs {
		if !c.Installed {
			fmt.Fprintf(out, "  %-14s 未安装  (%s)\n", c.Label, c.InstallHint)
			continue
		}
		ver := c.Version
		if ver == "" {
			ver = "unknown"
		}
		switch {
		case c.UpdateAvailable:
			fmt.Fprintf(out, "↑ %-14s %-10s → %-10s [%s]  %s\n", c.Label, ver, c.Latest, c.ViaLabel, c.Command)
		case c.Via == "unknown" || c.Via == "":
			fmt.Fprintf(out, "· %-14s %-10s [需手动更新]\n", c.Label, ver)
		case c.Latest == "" || c.Version == "":
			fmt.Fprintf(out, "· %-14s %-10s [%s]  可执行 %s\n", c.Label, ver, c.ViaLabel, c.Command)
		default:
			fmt.Fprintf(out, "✓ %-14s %-10s [%s]  已最新\n", c.Label, ver, c.ViaLabel)
		}
	}
	if snap.UpdatableCount > 0 {
		fmt.Fprintf(out, "\n发现 %d 个 CLI 可升级，运行 `clowder cli update --all` 或 `clowder cli update <id>` 升级。\n", snap.UpdatableCount)
	}
	return nil
}

func runCLIToolsInstall(mgr *cliupdate.Manager, rest []string, asJSON bool, out io.Writer) error {
	if len(rest) == 0 {
		return errors.New("用法: clowder cli install <id>")
	}
	targetID := strings.ToLower(strings.TrimSpace(rest[0]))
	ctx, cancel := context.WithTimeout(context.Background(), 12*time.Minute)
	defer cancel()
	if !asJSON {
		var lastStep string
		mgr = cliupdate.NewManager(cliupdate.Options{
			OnChange: func(snap cliupdate.Snapshot) {
				for _, c := range snap.CLIs {
					if c.ID == targetID && c.Step != "" && c.Step != lastStep {
						lastStep = c.Step
						fmt.Fprintf(out, "  %s: %s\n", c.Label, c.Step)
					}
				}
			},
		})
	}
	after, err := mgr.InstallOne(ctx, targetID)
	if asJSON {
		enc := json.NewEncoder(out)
		enc.SetIndent("", "  ")
		_ = enc.Encode(after)
		return err
	}
	if err != nil {
		if after.ErrorOutput != "" {
			fmt.Fprintf(out, "%s\n", after.ErrorOutput)
		}
		return err
	}
	ver := after.Version
	if ver == "" {
		ver = after.Path
	}
	fmt.Fprintf(out, "✓ %s 已安装（%s）\n", after.Label, ver)
	return nil
}

func runCLIToolsUpdate(mgr *cliupdate.Manager, rest []string, updateAll, asJSON bool, out io.Writer) error {
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Minute)
	defer cancel()
	if updateAll || (len(rest) > 0 && rest[0] == "all") {
		mgr.CheckAll(ctx, true)
		snap := mgr.UpdateAll(ctx, true)
		if asJSON {
			enc := json.NewEncoder(out)
			enc.SetIndent("", "  ")
			return enc.Encode(snap)
		}
		if snap.Batch == nil {
			fmt.Fprintln(out, "没有检测到可升级的 CLI。")
			return nil
		}
		for _, ch := range snap.Batch.Changed {
			fmt.Fprintf(out, "✓ 已升级：%s\n", ch)
		}
		for _, sk := range snap.Batch.Skipped {
			fmt.Fprintf(out, "- 已跳过：%s\n", sk)
		}
		for _, f := range snap.Batch.Failed {
			fmt.Fprintf(out, "✗ 失败：%s — %s\n", f.Label, f.Error)
		}
		if len(snap.Batch.Failed) > 0 {
			return fmt.Errorf("%d 个 CLI 升级失败", len(snap.Batch.Failed))
		}
		return nil
	}
	if len(rest) == 0 {
		return errors.New(cliT("用法: clowder cli update <id|--all>", "Usage: clowder cli update <id|--all>"))
	}
	targetID := strings.ToLower(strings.TrimSpace(rest[0]))
	mgr.CheckAll(ctx, false)
	after, err := mgr.UpdateOne(ctx, targetID, true)
	if asJSON {
		enc := json.NewEncoder(out)
		enc.SetIndent("", "  ")
		_ = enc.Encode(after)
		return err
	}
	if err != nil {
		if after.ErrorOutput != "" {
			fmt.Fprintf(out, "%s\n", after.ErrorOutput)
		}
		return err
	}
	fmt.Fprintf(out, "✓ %s 已升级至 %s\n", after.Label, after.Version)
	return nil
}

func printCLIToolsHelp(out io.Writer) {
	fmt.Fprint(out, cliT(`clowder cli — 检测本机内置 Agent CLI 版本、可选模型并一键安装/升级

用法:
  clowder cli [status] [--json]                    检测全部内置 CLI 当前版本、安装来源与最新版本
  clowder cli models [adapter...] [--refresh] [--json]  查看各 CLI 就绪状态、可选模型与思考强度
  clowder cli install <id> [--json]                自动下载并安装指定 CLI（如 claude / codex / gemini）
  clowder cli update <id> [--json]                 按原安装方式升级指定 CLI（如 claude / codex / deepseek）
  clowder cli update --all [--json]                升级全部有新版本的 CLI（不同包管理器并行、同类排队）
`, `clowder cli — Check versions, available models, and install or upgrade built-in Agent CLIs

Usage:
  clowder cli [status] [--json]                    Check installed version, source, and latest release for all CLIs
  clowder cli models [adapter...] [--refresh] [--json]  List CLI readiness, available models, and reasoning efforts
  clowder cli install <id> [--json]                Download and install a CLI (e.g. claude / codex / gemini)
  clowder cli update <id> [--json]                 Upgrade a CLI via its original package manager
  clowder cli update --all [--json]                Upgrade all outdated CLIs (parallel across package managers)
`))
}
