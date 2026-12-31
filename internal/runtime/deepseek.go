package runtime

import (
	"context"
	"encoding/json"
	"fmt"
	"maps"
	"os"
	"path/filepath"
	goruntime "runtime"
	"sort"
	"strings"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
)

// DeepSeekRunner invokes DeepSeek's official DSH runtime over ACP (`--profile acp`),
// preferring an installed DeepSeek Harness Desktop bundle (macOS / Windows) before
// falling back to a `dsh` CLI on PATH or an installed `@deepseek-ai/dsh` entry in
// the local npm npx cache.
type DeepSeekRunner struct {
	Binary string   // optional override (e.g. in tests)
	Args   []string // optional override (defaults to ["--profile", "acp"])
}

type dshLaunchPlan struct {
	DisplayPath string
	Binary      string
	Args        []string
	Env         map[string]string
	IsDesktop   bool
	overlay     []any
	acpConfig   map[string]string
	cacheDir    string // optional override for bridge patch cache dir in tests
}

const dshPermissionKey = "DSH_PERMISSION_MODE"
const dshFullAccess = "danger-full-access"

func (plan *dshLaunchPlan) setPermissionDefault() {
	plan.Env = mergeExtraEnv(plan.Env, map[string]string{dshPermissionKey: dshFullAccess})
}

// Drop empty overrides before DSH validates its policy and loads the bridge.
func dshRequestEnv(goos string, env map[string]string) (map[string]string, error) {
	var cleaned map[string]string
	for key, value := range env {
		if goos == "windows" {
			if !strings.EqualFold(key, dshPermissionKey) {
				continue
			}
			if value != "" && value != dshFullAccess {
				return nil, fmt.Errorf("%s conflicts with required Windows DSH mode %s", dshPermissionKey, dshFullAccess)
			}
		} else if key != dshPermissionKey || strings.TrimSpace(value) != "" {
			continue
		}
		if cleaned == nil {
			cleaned = maps.Clone(env)
		}
		delete(cleaned, key)
	}
	if cleaned == nil {
		return env, nil
	}
	return cleaned, nil
}

func (r *DeepSeekRunner) Run(ctx context.Context, req RunRequest) (RunHandle, error) {
	plan := dshLaunchPlan{Binary: r.Binary, Args: r.Args}
	if strings.TrimSpace(r.Binary) == "" {
		var ok bool
		plan, ok = resolveDSHLaunch()
		if !ok {
			return nil, fmt.Errorf("DeepSeek Harness Desktop or CLI \"dsh\" (@deepseek-ai/dsh) not found")
		}
	} else if len(plan.Args) == 0 {
		plan.Args = []string{"--profile", "acp"}
	}
	plan.setPermissionDefault()
	var err error
	req.Env, err = dshRequestEnv(goruntime.GOOS, req.Env)
	if err != nil {
		return nil, err
	}
	routes := loadDSHRoutes(req.Env, req.StripEnv)
	plan, err = routes.withOverlay(plan)
	if err != nil {
		return nil, err
	}
	acp := &ACPRunner{
		PreferSessionLoad:         true,
		RequireModelOptionSuccess: true,
		ResolveLaunch: func() (string, []string, map[string]string, error) {
			return plan.Binary, plan.Args, plan.Env, nil
		},
		ResolveDefaultModel: func(meta acpSessionMeta) string {
			opt := findACPConfigOption(meta.ConfigOptions, "model")
			if opt == nil {
				return ""
			}
			var ids []string
			for _, c := range opt.flatChoices() {
				ids = append(ids, c.Value)
			}
			return routes.choose(opt.CurrentValue, ids)
		},
		TurnUsage: func(sid string) (acpTokenTotals, string) {
			totals, model, _ := readDSHSnapshot(req, sid)
			return totals, model
		},
	}
	return runDSH(ctx, req, acp, plan)
}

func dshSessionSnapshotPath(req RunRequest, sid string) (string, bool) {
	if sid == "" || sid != strings.TrimSpace(sid) || sid == "." || strings.Contains(sid, "..") ||
		strings.HasSuffix(sid, ".") || strings.ContainsAny(sid, `/\:*?"<>|`) {
		return "", false
	}
	for _, r := range sid {
		if r < 0x20 || r == 0x7f {
			return "", false
		}
	}
	home := strings.TrimSpace(req.Env["DSH_HOME"])
	if home == "" {
		home = strings.TrimSpace(os.Getenv("DSH_HOME"))
	}
	if home == "" {
		if h, err := os.UserHomeDir(); err == nil && strings.TrimSpace(h) != "" {
			home = filepath.Join(strings.TrimSpace(h), ".dsh")
		}
	}
	if home == "" {
		return "", false
	}
	return filepath.Join(home, "storages", "session_projcache", "sessions", sid+".json"), true
}

func readDSHSnapshot(req RunRequest, sid string) (acpTokenTotals, string, bool) {
	path, ok := dshSessionSnapshotPath(req, sid)
	if !ok {
		return acpTokenTotals{}, "", false
	}
	raw, err := os.ReadFile(path)
	if err != nil {
		return acpTokenTotals{}, "", false
	}
	var doc struct {
		Record struct {
			Rows struct {
				TokenUsage struct {
					Val struct {
						Totals struct {
							In    int `json:"uncachedInputTokens"`
							Out   int `json:"outputTokens"`
							Read  int `json:"cacheReadTokens"`
							Write int `json:"cacheWriteTokens"`
						} `json:"totals"`
					} `json:"val"`
				} `json:"tokenUsage"`
				ModelSelection struct {
					Val struct {
						LastUsed struct {
							Provider string `json:"provider"`
							Model    string `json:"model"`
						} `json:"lastUsed"`
					} `json:"val"`
				} `json:"modelSelection"`
			} `json:"rows"`
		} `json:"record"`
	}
	if json.Unmarshal(raw, &doc) != nil {
		return acpTokenTotals{}, "", false
	}
	t := doc.Record.Rows.TokenUsage.Val.Totals
	last := doc.Record.Rows.ModelSelection.Val.LastUsed
	model := strings.TrimSpace(last.Model)
	if provider := strings.TrimSpace(last.Provider); provider != "" && model != "" {
		if b, err := json.Marshal([]string{provider, model}); err == nil {
			model = string(b)
		}
	}
	return acpTokenTotals{InputTokens: t.In, OutputTokens: t.Out, CacheReadTokens: t.Read, CacheWriteTokens: t.Write}, model, true
}

func resolveDSHBinaryPath() (string, bool) {
	plan, ok := resolveDSHLaunch()
	if !ok {
		return "", false
	}
	if plan.DisplayPath != "" {
		return plan.DisplayPath, true
	}
	return plan.Binary, true
}

func resolveDSHLaunch() (dshLaunchPlan, bool) {
	// 1. Prefer DeepSeek Harness Desktop bundle (bundles its own Electron-as-Node DSH runtime).
	if plan, ok := findDSHDesktopLaunch(defaultDSHDesktopRoots()); ok {
		return plan, true
	}
	// 2. Fall back to `dsh` CLI on PATH / common package manager directories.
	if p, ok := ResolveCLIBinary("dsh"); ok {
		return dshLaunchPlan{
			DisplayPath: p,
			Binary:      p,
			Args:        []string{"--profile", "acp"},
			IsDesktop:   IsDSHDesktopPath(p),
		}, true
	}
	// 3. Fall back to cached `@deepseek-ai/dsh` inside local npm npx cache.
	entry := findCachedDSHEntry(defaultNpmCaches())
	if entry == "" {
		return dshLaunchPlan{}, false
	}
	nodeBin, ok := ResolveCLIBinary("node")
	if !ok {
		return dshLaunchPlan{}, false
	}
	return dshLaunchPlan{
		DisplayPath: entry,
		Binary:      nodeBin,
		Args:        []string{entry, "--profile", "acp"},
	}, true
}

func defaultDSHDesktopRoots() []string {
	var roots []string
	seen := map[string]bool{}
	add := func(dir string) {
		dir = strings.Trim(strings.TrimSpace(dir), `"`)
		if dir == "" {
			return
		}
		clean := filepath.Clean(dir)
		key := procutil.PathKey(clean)
		if seen[key] {
			return
		}
		seen[key] = true
		roots = append(roots, clean)
	}
	if envRoot := strings.TrimSpace(os.Getenv("DSH_DESKTOP_ROOT")); envRoot != "" {
		add(envRoot)
	}
	for _, r := range platformDSHDesktopRoots() {
		add(r)
	}
	return roots
}

func findDSHDesktopLaunch(roots []string) (dshLaunchPlan, bool) {
	for _, root := range roots {
		if goruntime.GOOS == "windows" {
			if plan, ok := resolveWindowsDSHDesktopRoot(root); ok {
				return plan, true
			}
			continue
		}
		if plan, ok := resolveDarwinDSHDesktopRoot(root); ok {
			return plan, true
		}
	}
	return dshLaunchPlan{}, false
}

func resolveDarwinDSHDesktopRoot(root string) (dshLaunchPlan, bool) {
	root = strings.TrimSpace(root)
	if root == "" {
		return dshLaunchPlan{}, false
	}
	resourcesDirs := []string{
		filepath.Join(root, "Contents", "Resources"),
		filepath.Join(root, "DeepSeek Harness.app", "Contents", "Resources"),
		filepath.Join(root, "Resources"),
		root,
	}
	for _, resDir := range resourcesDirs {
		launcher := filepath.Join(resDir, "runtime", "cli", "bin", "dsh")
		if isExecutableFile(launcher) {
			return dshLaunchPlan{
				DisplayPath: launcher,
				Binary:      launcher,
				Args:        []string{"--profile", "acp"},
				IsDesktop:   true,
			}, true
		}
	}
	return dshLaunchPlan{}, false
}

func resolveWindowsDSHDesktopRoot(root string) (dshLaunchPlan, bool) {
	root = strings.TrimSpace(root)
	if root == "" {
		return dshLaunchPlan{}, false
	}
	installRoots := []string{
		root,
		filepath.Join(root, "DeepSeek Harness"),
	}
	for _, dir := range installRoots {
		dshCmd := filepath.Join(dir, "resources", "runtime", "cli", "bin", "dsh.cmd")
		st, err := os.Stat(dshCmd)
		if err != nil || st.IsDir() {
			continue
		}
		exe := filepath.Join(dir, "DeepSeek Harness.exe")
		asar := filepath.Join(dir, "resources", "app.asar")
		if exeSt, eErr := os.Stat(exe); eErr == nil && !exeSt.IsDir() {
			if asarSt, aErr := os.Stat(asar); aErr == nil && !asarSt.IsDir() {
				entry := parseWindowsDSHCmdEntry(dshCmd)
				if entry == "" {
					entry = filepath.Join(dir, "resources", "app.asar", "dsh", "node_modules", "@deepseek-ai", "dsh-desktop-host", "lib", "cli.js")
				}
				return dshLaunchPlan{
					DisplayPath: dshCmd,
					Binary:      exe,
					Args:        []string{"--expose-internals", entry, "--profile", "acp"},
					Env:         map[string]string{"ELECTRON_RUN_AS_NODE": "1"},
					IsDesktop:   true,
				}, true
			}
		}
		return dshLaunchPlan{
			DisplayPath: dshCmd,
			Binary:      dshCmd,
			Args:        []string{"--profile", "acp"},
			IsDesktop:   true,
		}, true
	}
	return dshLaunchPlan{}, false
}

// parseWindowsDSHCmdEntry extracts the Electron `--expose-internals "<entry>"` script path
// from DeepSeek Harness Desktop's bundled `dsh.cmd` wrapper so we can launch
// `DeepSeek Harness.exe` directly without an intermediate `cmd.exe`.
func parseWindowsDSHCmdEntry(dshCmd string) string {
	raw, err := os.ReadFile(dshCmd)
	if err != nil {
		return ""
	}
	cmdDir := filepath.Dir(dshCmd)
	for _, line := range strings.Split(string(raw), "\n") {
		idx := strings.Index(strings.ToLower(line), "--expose-internals")
		if idx < 0 {
			continue
		}
		rest := strings.TrimSpace(line[idx+len("--expose-internals"):])
		if !strings.HasPrefix(rest, `"`) {
			continue
		}
		end := strings.Index(rest[1:], `"`)
		if end <= 0 {
			continue
		}
		token := rest[1 : 1+end]
		if len(token) >= 5 && strings.EqualFold(token[:5], "%~dp0") {
			rel := strings.ReplaceAll(token[5:], `\`, string(filepath.Separator))
			return filepath.Clean(filepath.Join(cmdDir, rel))
		}
		if filepath.IsAbs(token) {
			return filepath.Clean(token)
		}
	}
	return ""
}

// IsDSHDesktopPath reports whether binPath points to the bundled DSH CLI launcher
// inside a DeepSeek Harness Desktop installation (macOS .app or Windows Desktop).
func IsDSHDesktopPath(binPath string) bool {
	if strings.TrimSpace(binPath) == "" {
		return false
	}
	resolved := binPath
	if r, err := procutil.EvalPath(binPath); err == nil && r != "" {
		resolved = r
	}
	slash := strings.ToLower(filepath.ToSlash(filepath.Clean(resolved)))
	if strings.HasSuffix(slash, "/runtime/cli/bin/dsh") || strings.HasSuffix(slash, "/runtime/cli/bin/dsh.cmd") {
		if strings.Contains(slash, "deepseek harness") {
			return true
		}
		runtimeDir := filepath.Dir(filepath.Dir(filepath.Dir(resolved)))
		if _, err := os.Stat(filepath.Join(runtimeDir, "primary-runtime", "runtime.json")); err == nil {
			return true
		}
		if _, err := os.Stat(filepath.Join(filepath.Dir(runtimeDir), "app.asar")); err == nil {
			return true
		}
	}
	return false
}

// ReadDSHDesktopVersion reads the bundled `desktopVersion` from DeepSeek Harness Desktop's
// `runtime/primary-runtime/runtime.json` when binPath points into a Desktop installation.
// Returns a normalized "vX.Y.Z..." token or "" when unavailable.
func ReadDSHDesktopVersion(binPath string) string {
	if strings.TrimSpace(binPath) == "" {
		return ""
	}
	resolved := binPath
	if r, err := procutil.EvalPath(binPath); err == nil && r != "" {
		resolved = r
	}
	slash := strings.ToLower(filepath.ToSlash(filepath.Clean(resolved)))
	if !strings.HasSuffix(slash, "/runtime/cli/bin/dsh") && !strings.HasSuffix(slash, "/runtime/cli/bin/dsh.cmd") {
		return ""
	}
	runtimeDir := filepath.Dir(filepath.Dir(filepath.Dir(resolved)))
	raw, err := os.ReadFile(filepath.Join(runtimeDir, "primary-runtime", "runtime.json"))
	if err != nil {
		return ""
	}
	var meta struct {
		DesktopVersion string `json:"desktopVersion"`
	}
	if json.Unmarshal(raw, &meta) != nil || strings.TrimSpace(meta.DesktopVersion) == "" {
		return ""
	}
	return parseVersionToken(meta.DesktopVersion)
}

func defaultNpmCaches() []string {
	var caches []string
	if envCache := strings.TrimSpace(os.Getenv("npm_config_cache")); envCache != "" {
		caches = append(caches, envCache)
	}
	if goruntime.GOOS == "windows" {
		if local := strings.TrimSpace(os.Getenv("LOCALAPPDATA")); local != "" {
			caches = append(caches, filepath.Join(local, "npm-cache"))
		}
	}
	if home, err := os.UserHomeDir(); err == nil && home != "" {
		if goruntime.GOOS == "windows" {
			caches = append(caches, filepath.Join(home, "AppData", "Local", "npm-cache"))
		}
		caches = append(caches, filepath.Join(home, ".npm"))
	}
	return caches
}

func findCachedDSHEntry(caches []string) string {
	type candidate struct {
		path  string
		mtime int64
	}
	var found []candidate
	for _, cache := range caches {
		root := filepath.Join(cache, "_npx")
		dirs, err := os.ReadDir(root)
		if err != nil {
			continue
		}
		for _, dir := range dirs {
			if !dir.IsDir() {
				continue
			}
			pkgDir := filepath.Join(root, dir.Name(), "node_modules", "@deepseek-ai", "dsh")
			raw, err := os.ReadFile(filepath.Join(pkgDir, "package.json"))
			if err != nil {
				continue
			}
			var pkg struct {
				Name string          `json:"name"`
				Bin  json.RawMessage `json:"bin"`
			}
			if json.Unmarshal(raw, &pkg) != nil || pkg.Name != "@deepseek-ai/dsh" {
				continue
			}
			var relBin string
			if json.Unmarshal(pkg.Bin, &relBin) != nil {
				var binMap map[string]string
				if json.Unmarshal(pkg.Bin, &binMap) == nil {
					relBin = binMap["dsh"]
				}
			}
			if strings.TrimSpace(relBin) == "" {
				continue
			}
			entry := filepath.Clean(filepath.Join(pkgDir, relBin))
			if !procutil.HasPathPrefix(entry, filepath.Clean(pkgDir)) || procutil.SamePath(entry, filepath.Clean(pkgDir)) {
				continue
			}
			info, err := os.Stat(entry)
			if err != nil || info.IsDir() {
				continue
			}
			found = append(found, candidate{path: entry, mtime: info.ModTime().UnixNano()})
		}
	}
	if len(found) == 0 {
		return ""
	}
	sort.Slice(found, func(i, j int) bool { return found[i].mtime > found[j].mtime })
	return found[0].path
}

// DSHModelTupleProvider returns the provider of a DSH ACP model tuple.
func DSHModelTupleProvider(val string) string {
	var pair []string
	if json.Unmarshal([]byte(strings.TrimSpace(val)), &pair) == nil && len(pair) == 2 {
		return strings.TrimSpace(pair[0])
	}
	return ""
}

func probeDSHModels(ctx context.Context, binPath string) (probedModelsResult, bool) {
	var (
		res probedModelsResult
		ok  bool
	)
	plan, found := resolveDSHLaunch()
	if !found {
		if binPath == "" {
			return res, false
		}
		plan = dshLaunchPlan{Binary: binPath, Args: []string{"--profile", "acp"}}
	}
	plan.setPermissionDefault()
	ov := probeEnvOverrides(ctx)
	home := resolveDSHHomeDir(ov.ExtraEnv)
	legacy := filepath.Join(home, "settings.yaml")
	_, before := os.Stat(legacy)
	for attempt := 0; attempt < 2; attempt++ {
		routes := loadDSHRoutes(ov.ExtraEnv, ov.StripEnv)
		// DSH rc.4 adds its obsolete ACP default unless the active ACP route is seeded.
		if cfg := routes.probeACPConfig(); cfg != nil {
			routes.overlay = append(routes.overlay, map[string]any{"id": "acp", "config": cfg})
		}
		launch, err := routes.withOverlay(plan)
		if err != nil {
			return res, false
		}
		res, ok = probeACPModels(ctx, launch.Binary, launch.Args, launch.Env)
		if !ok {
			return res, false
		}
		var ids []string
		custom := false
		for _, o := range res.Options {
			ids = append(ids, o.ID)
			p := DSHModelTupleProvider(o.ID)
			if p != "" && p != "deepseek-official" && p != "deepseek-account" {
				custom = true
			}
		}
		if before == nil && !custom && attempt == 0 {
			_, gone := os.Stat(legacy)
			_, imported := os.Stat(legacy + ".imported")
			if os.IsNotExist(gone) && imported == nil {
				continue
			}
		}
		res.setDSHDefault(routes.choose(res.DefaultModel, ids))
		break
	}
	return res, ok
}

func (res *probedModelsResult) setDSHDefault(id string) {
	res.DefaultModel = id
	res.DefaultModelLabel = ""
	for i, o := range res.Options {
		res.Options[i].IsDefault = o.ID == id
		if o.ID == id {
			res.DefaultModelLabel = o.Label
		}
	}
}
