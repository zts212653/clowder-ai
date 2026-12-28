package runtime

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	goruntime "runtime"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
)

// CodeArtsProviderHookScript is the tiny 16-line plugin executed by CodeArts CLI's
// own built-in runtime (no Node.js required) to keep custom API providers on its
// `enabled_providers` whitelist across restarts.
const CodeArtsProviderHookScript = `// CodeArts-side plugin that keeps custom providers (synced by Clowder) on
// CodeArts' enabled_providers whitelist across restarts.
// Every export MUST be a function or CodeArts silently disables the plugin.
export async function ClowderCodeArtsProviders() {
  return {
    config: async (cfg) => {
      const providers = Object.keys(cfg?.provider || {});
      if (providers.length === 0) return;
      if (Array.isArray(cfg.enabled_providers)) {
        cfg.enabled_providers = Array.from(new Set([...cfg.enabled_providers, ...providers]));
      }
    },
  };
}
`

var (
	codeartsModelLineRe = regexp.MustCompile(`^([a-zA-Z0-9._-]+/[^\s]+)(?:\s+(.+))?$`)
	codeartsDashLineRe  = regexp.MustCompile(`^-+$`)

	codeartsFallbackModels = []ModelOption{
		{ID: "huaweicloud-maas/GLM-5.2", Label: "GLM-5.2", Group: "Huawei Cloud MaaS"},
		{ID: "huaweicloud-maas/glm-5.3", Label: "GLM-5.3", Group: "Huawei Cloud MaaS"},
		{ID: "huaweicloud-maas/glm-5.3-flash", Label: "GLM-5.3-Flash", Group: "Huawei Cloud MaaS"},
		{ID: "huaweicloud-maas/deepseek-v4.1-flash", Label: "DeepSeek-V4.1-Flash", Group: "Huawei Cloud MaaS"},
		{ID: "huaweicloud-maas/kimi-k3", Label: "Kimi-K3", Group: "Huawei Cloud MaaS"},
		{ID: "huaweicloud-maas/kimi-k3.1-pro", Label: "Kimi-K3.1-Pro", Group: "Huawei Cloud MaaS"},
		{ID: "huaweicloud-maas/openpangu-2.0-flash", Label: "OpenPangu-2.0-Flash", Group: "Huawei Cloud MaaS"},
		{ID: "huaweicloud-maas/openpangu-2.0-pro", Label: "OpenPangu-2.0-Pro", Group: "Huawei Cloud MaaS"},
		{ID: "huaweicloud-maas/speed", Label: "智速模式", Group: "Huawei Cloud MaaS"},
	}
)

func resolveCodeArtsBinaryPath() (string, bool) {
	p, ok := ResolveCLIBinary("codearts")
	if !ok || p == "" {
		return "", false
	}
	return preferNativeCodeArtsBinary(p), true
}

// preferNativeCodeArtsBinary resolves wrapper scripts (`codearts` / `codearts.cmd`)
// inside `~/.codeartsdoer/installers` to the underlying native executable under `bin/`
// so isolated KERNEL_CONFIG_DIR / KERNEL_DATA_DIR / OPENCODE_CONFIG env vars are never
// clobbered by the vendor wrapper script.
func preferNativeCodeArtsBinary(bin string) string {
	dir := filepath.Dir(bin)
	base := strings.ToLower(filepath.Base(bin))
	if goruntime.GOOS == "windows" {
		if base == "codearts.cmd" || base == "codearts.bat" {
			native := filepath.Join(dir, "bin", "codearts.exe")
			if isExecutableFile(native) {
				return native
			}
		}
		return bin
	}
	if base == "codearts" {
		native := filepath.Join(dir, "bin", "codearts")
		if isExecutableFile(native) {
			return native
		}
	}
	return bin
}

func resolveCodeArtsRunConfigDir(reqEnv map[string]string) string {
	if v := strings.TrimSpace(reqEnv["KERNEL_CONFIG_DIR"]); v != "" {
		return v
	}
	return CodeArtsConfigDir()
}

func buildCodeArtsChildEnvMap(cfgDir string, reqEnv map[string]string, serverPassword, tempCfgPath string) map[string]string {
	out := make(map[string]string, len(reqEnv)+12)
	for k, v := range reqEnv {
		out[k] = v
	}
	setIfEmpty := func(k, v string) {
		if strings.TrimSpace(out[k]) == "" && v != "" {
			out[k] = v
		}
	}
	setIfEmpty("SCENARIO", "codeartsdoer")
	setIfEmpty("PLUGIN_ENV", "hc")
	setIfEmpty("OPENCODE_CHANNEL", "latest")
	setIfEmpty("CODEAGENT_USE_MESSAGE_FEEDBACK", "false")
	setIfEmpty("OPENCODE_DISABLE_MODELS_FETCH", "1")
	if cfgDir != "" {
		setIfEmpty("KERNEL_CONFIG_DIR", cfgDir)
		setIfEmpty("KERNEL_DATA_DIR", filepath.Join(cfgDir, "cli-data"))
		setIfEmpty("KERNEL_STATE_DIR", filepath.Join(cfgDir, "state"))
		setIfEmpty("OPENCODE_CONFIG", filepath.Join(cfgDir, codeartsConfigFileName))
	}
	setIfEmpty("OPENCODE_CONFIG_FILE", "codearts_cli.json,codearts_cli.jsonc")
	setIfEmpty("OPENCODE_DISABLE_AUTOUPDATE", "true")
	setIfEmpty("OPENCODE_ALWAYS_NOTIFY_UPDATE", "false")
	setIfEmpty("CODEARTS_DISABLE_AUTO_UPDATE", "true")
	setIfEmpty("OMO_SEND_ANONYMOUS_TELEMETRY", "0")
	if serverPassword != "" {
		out["CODEARTS_SERVER_PASSWORD"] = serverPassword
	}
	if tempCfgPath != "" {
		out["OPENCODE_CONFIG"] = tempCfgPath
	}
	return out
}

// AttachCodeArtsProviderHook removes stale or duplicate hook entries and
// reports whether a live hook remains. An empty path only cleans the list.
func AttachCodeArtsProviderHook(doc map[string]any, hookPath string) bool {
	plugins, _ := doc["plugin"].([]any)
	cleaned := plugins[:0]
	found := false
	for _, item := range plugins {
		p, _ := item.(string)
		if strings.EqualFold(filepath.Base(strings.TrimSpace(p)), "codearts-provider-hook.mjs") {
			if hookPath != "" || found {
				continue
			}
			if st, err := os.Stat(strings.TrimSpace(p)); err != nil || !st.Mode().IsRegular() {
				continue
			}
			found = true
		}
		cleaned = append(cleaned, item)
	}
	if hookPath != "" {
		cleaned = append(cleaned, hookPath)
	}
	if len(cleaned) == 0 {
		delete(doc, "plugin")
	} else {
		doc["plugin"] = cleaned
	}
	return found || hookPath != ""
}

// prepareCodeArtsEphemeralHookConfig ensures that when custom `provider` entries
// exist in `codearts_cli.json` without a live whitelist-preserving hook, a temporary
// copy with the embedded 16-line hook is created so read-only runs work out of the
// box without mutating the user's host config.
func prepareCodeArtsEphemeralHookConfig(cfgDir, explicitCfg string) (tempDir, tempCfgPath string) {
	cfgPath := strings.TrimSpace(explicitCfg)
	if cfgPath == "" && cfgDir != "" {
		cfgPath = filepath.Join(cfgDir, codeartsConfigFileName)
	}
	if cfgPath == "" {
		return "", ""
	}
	raw, err := os.ReadFile(cfgPath)
	if err != nil || len(bytes.TrimSpace(raw)) == 0 {
		return "", ""
	}
	var doc map[string]any
	if json.Unmarshal(bytes.TrimPrefix(raw, []byte("\xef\xbb\xbf")), &doc) != nil || doc == nil {
		return "", ""
	}
	provs, _ := doc["provider"].(map[string]any)
	if len(provs) == 0 {
		return "", ""
	}
	if AttachCodeArtsProviderHook(doc, "") {
		return "", ""
	}
	dir, err := os.MkdirTemp("", "clowder-codearts-*")
	if err != nil {
		return "", ""
	}
	hookPath := filepath.Join(dir, "codearts-provider-hook.mjs")
	if err := os.WriteFile(hookPath, []byte(CodeArtsProviderHookScript), 0o600); err != nil {
		_ = procutil.RemoveAll(dir)
		return "", ""
	}
	AttachCodeArtsProviderHook(doc, hookPath)
	out, err := json.MarshalIndent(doc, "", "  ")
	if err != nil {
		_ = procutil.RemoveAll(dir)
		return "", ""
	}
	cfgOut := filepath.Join(dir, codeartsConfigFileName)
	if err := os.WriteFile(cfgOut, append(out, '\n'), 0o600); err != nil {
		_ = procutil.RemoveAll(dir)
		return "", ""
	}
	return dir, cfgOut
}

// Seeding and trust updates are both read-modify-write operations on the
// same small file, including concurrent turns bound to a single key.
var codeArtsSettingsMu sync.Mutex

// InitCodeArtsSettings seeds a private snapshot once and detaches old
// symlinks (or the Windows hard-link fallback) without losing local edits.
func InitCodeArtsSettings(dataDir, hostDir string) error {
	codeArtsSettingsMu.Lock()
	defer codeArtsSettingsMu.Unlock()
	src := filepath.Join(hostDir, "cli-data", "settings.json")
	dst := filepath.Join(dataDir, "settings.json")
	if st, err := os.Lstat(dst); err == nil && !procutil.IsLinkInfo(st) {
		host, err := os.Stat(src)
		if err != nil && !os.IsNotExist(err) {
			return err
		}
		if !os.SameFile(st, host) {
			return nil
		}
	} else if err != nil && !os.IsNotExist(err) {
		return err
	}
	raw, err := os.ReadFile(src)
	if os.IsNotExist(err) {
		raw = []byte("{}\n")
	} else if err != nil {
		return err
	}
	return procutil.WriteFileAtomic(dst, raw, 0600)
}

// ensureCodeArtsTrustedFolder idempotently records cwd in `<dataDir>/settings.json`
// under `security.trustedFolders` while preserving all existing settings and keeping
// `security.folderTrust.enabled` intact. CodeArts 26.12+ exits non-zero in non-TTY
// mode when invoked in an untrusted workspace directory.
func ensureCodeArtsTrustedFolder(dataDir, cwd string) {
	if strings.TrimSpace(dataDir) == "" || strings.TrimSpace(cwd) == "" {
		return
	}
	targets := []string{filepath.Clean(cwd)}
	if real, err := procutil.EvalPath(cwd); err == nil && strings.TrimSpace(real) != "" {
		if !procutil.SamePath(real, targets[0]) {
			targets = append(targets, filepath.Clean(real))
		}
	}
	codeArtsSettingsMu.Lock()
	defer codeArtsSettingsMu.Unlock()
	settingsPath := filepath.Join(dataDir, "settings.json")
	if procutil.IsLink(settingsPath) {
		real, err := procutil.EvalPath(settingsPath)
		if err != nil {
			return
		}
		settingsPath = real
	}
	doc := map[string]any{}
	raw, err := os.ReadFile(settingsPath)
	if err != nil && !os.IsNotExist(err) {
		return
	}
	if len(bytes.TrimSpace(raw)) > 0 && (json.Unmarshal(bytes.TrimPrefix(raw, []byte("\xef\xbb\xbf")), &doc) != nil || doc == nil) {
		return
	}
	sec, _ := doc["security"].(map[string]any)
	if sec == nil {
		sec = map[string]any{
			"folderTrust": map[string]any{"enabled": true},
		}
		doc["security"] = sec
	}
	var trusted []string
	if rawList, ok := sec["trustedFolders"].([]any); ok {
		for _, item := range rawList {
			if s, ok := item.(string); ok && strings.TrimSpace(s) != "" {
				trusted = append(trusted, s)
			}
		}
	}
	changed := false
	for _, want := range targets {
		found := false
		for _, existing := range trusted {
			if procutil.SamePath(existing, want) {
				found = true
				break
			}
		}
		if !found {
			trusted = append(trusted, want)
			changed = true
		}
	}
	if !changed {
		return
	}
	sec["trustedFolders"] = trusted
	out, err := json.MarshalIndent(doc, "", "  ")
	if err != nil {
		return
	}
	_ = procutil.WriteFileAtomic(settingsPath, append(out, '\n'), 0o600)
}

func checkCodeArtsAuth(ctx context.Context, _ string) AuthStatus {
	getenv := probeGetenv(ctx)
	cfgDir := codeartsConfigDir(getenv)
	hasEnv := ""
	if strings.TrimSpace(getenv("CODEARTS_CLI_AK")) != "" && strings.TrimSpace(getenv("CODEARTS_CLI_SK")) != "" {
		hasEnv = "CODEARTS_CLI_AK"
	} else if strings.TrimSpace(getenv("HW_ACCESS_KEY")) != "" && strings.TrimSpace(getenv("HW_SECRET_KEY")) != "" {
		hasEnv = "HW_ACCESS_KEY"
	}

	var providerIDs []string
	if cfgDir != "" {
		_, _, providerIDs = readCodeArtsConfiguredModels(cfgDir)
	}

	if cfgDir != "" {
		authPath := filepath.Join(cfgDir, "cli-data", "auth.json")
		if raw, err := os.ReadFile(authPath); err == nil && len(bytes.TrimSpace(raw)) > 0 {
			var doc map[string]any
			if json.Unmarshal(bytes.TrimPrefix(raw, []byte("\xef\xbb\xbf")), &doc) == nil {
				if entry, ok := doc["inferhub-provider"].(map[string]any); ok && len(entry) > 0 {
					name := extractCodeArtsAccountName(entry)
					if name == "" {
						name = "CodeArts"
					}
					if !isCodeArtsAuthExpired(entry) {
						return AuthStatus{State: AuthStateLoggedIn, Account: name}
					}
					if hasEnv != "" {
						return AuthStatus{State: AuthStateLoggedIn, Account: name + " · " + hasEnv}
					}
					if len(providerIDs) > 0 {
						return AuthStatus{
							State:   AuthStateLoggedIn,
							Account: fmt.Sprintf("%s · 外部通道(%s)", name, strings.Join(providerIDs, ", ")),
							Detail:  "华为云官方静态凭据已过期，当前可使用外部模型通道；如需官方模型请运行 codearts auth login",
						}
					}
					return AuthStatus{
						State:   AuthStateLoggedOut,
						Account: name,
						Detail:  "华为云登录态已过期，请运行 codearts auth login 重新登录",
					}
				}
			}
		}
	}

	if hasEnv != "" {
		return AuthStatus{State: AuthStateLoggedIn, Account: hasEnv}
	}
	if len(providerIDs) > 0 {
		return AuthStatus{
			State:   AuthStateLoggedIn,
			Account: fmt.Sprintf("外部通道 (%s)", strings.Join(providerIDs, ", ")),
		}
	}
	return AuthStatus{State: AuthStateLoggedOut, Detail: "请运行 codearts auth login 或同步 API 服务商"}
}

func extractCodeArtsAccountName(entry map[string]any) string {
	switch acc := entry["accountId"].(type) {
	case string:
		s := strings.TrimSpace(acc)
		if s == "" {
			return ""
		}
		var meta map[string]any
		if json.Unmarshal([]byte(s), &meta) == nil && meta != nil {
			if v := extractStringField(meta, "user_name", "domain_name", "domain_id"); v != "" {
				return v
			}
		}
		return s
	case map[string]any:
		return extractStringField(acc, "user_name", "domain_name", "domain_id")
	}
	return ""
}

func isCodeArtsAuthExpired(entry map[string]any) bool {
	if strings.TrimSpace(extractStringField(entry, "refresh")) != "" {
		return false
	}
	if accStr, ok := entry["access"].(string); ok && strings.TrimSpace(accStr) != "" {
		var inner map[string]any
		if json.Unmarshal([]byte(accStr), &inner) == nil && inner != nil {
			if extractStringField(inner, "refresh_token") != "" {
				return false
			}
			if expStr := extractStringField(inner, "expires_at"); expStr != "" {
				if t, err := time.Parse(time.RFC3339, expStr); err == nil && !t.IsZero() {
					return !t.After(time.Now())
				}
			}
		}
	}
	if expMs := codeartsAnyToFloat(entry["expires"]); expMs > 0 {
		return int64(expMs) <= time.Now().UnixMilli()
	}
	return false
}

func readCodeArtsConfiguredModels(cfgDir string) (options []ModelOption, defaultModel string, providerIDs []string) {
	raw, err := os.ReadFile(filepath.Join(cfgDir, codeartsConfigFileName))
	if err != nil || len(bytes.TrimSpace(raw)) == 0 {
		return nil, "", nil
	}
	var doc struct {
		Model    string `json:"model"`
		Provider map[string]struct {
			Name   string `json:"name"`
			Models map[string]struct {
				Name string `json:"name"`
			} `json:"models"`
		} `json:"provider"`
	}
	if json.Unmarshal(bytes.TrimPrefix(raw, []byte("\xef\xbb\xbf")), &doc) != nil {
		return nil, "", nil
	}
	defaultModel = strings.TrimSpace(doc.Model)
	providerIDs = make([]string, 0, len(doc.Provider))
	for id := range doc.Provider {
		providerIDs = append(providerIDs, id)
	}
	sort.Strings(providerIDs)
	for _, pid := range providerIDs {
		p := doc.Provider[pid]
		group := strings.TrimSpace(p.Name)
		if group == "" {
			group = pid
		}
		mids := make([]string, 0, len(p.Models))
		for mid := range p.Models {
			mids = append(mids, mid)
		}
		sort.Strings(mids)
		for _, mid := range mids {
			fullID := pid + "/" + mid
			label := strings.TrimSpace(p.Models[mid].Name)
			if label == "" {
				label = mid
			}
			options = append(options, ModelOption{
				ID:        fullID,
				Label:     label,
				Group:     group,
				IsDefault: defaultModel != "" && fullID == defaultModel,
			})
		}
	}
	return options, defaultModel, providerIDs
}

func parseCodeArtsModelsOutput(stdout string) []ModelOption {
	var out []ModelOption
	seen := map[string]bool{}
	for _, line := range strings.Split(stdout, "\n") {
		trimmed := strings.TrimSpace(line)
		if trimmed == "" || strings.HasPrefix(trimmed, "model_id") || codeartsDashLineRe.MatchString(trimmed) {
			continue
		}
		m := codeartsModelLineRe.FindStringSubmatch(trimmed)
		if len(m) < 2 {
			continue
		}
		id := strings.TrimSpace(m[1])
		if id == "" || seen[id] {
			continue
		}
		seen[id] = true
		provID, modelPart, _ := strings.Cut(id, "/")
		label := ""
		if len(m) >= 3 {
			label = strings.TrimSpace(m[2])
		}
		if label == "" {
			label = modelPart
		}
		group := provID
		if provID == "huaweicloud-maas" {
			group = "Huawei Cloud MaaS"
		}
		out = append(out, ModelOption{ID: id, Label: label, Group: group})
	}
	return out
}

func probeCodeArtsModels(ctx context.Context, binPath string) (probedModelsResult, bool) {
	getenv := probeGetenv(ctx)
	cfgDir := codeartsConfigDir(getenv)
	configuredOpts, defaultModel, _ := readCodeArtsConfiguredModels(cfgDir)

	var cliModels []ModelOption
	bin := strings.TrimSpace(binPath)
	if bin != "" {
		bin = preferNativeCodeArtsBinary(bin)
		pCtx, cancel := context.WithTimeout(ctx, 10*time.Second)
		defer cancel()
		var cmdName string
		var cmdArgs []string
		if goruntime.GOOS == "windows" && (strings.HasSuffix(strings.ToLower(bin), ".cmd") || strings.HasSuffix(strings.ToLower(bin), ".bat")) {
			cmdName = "cmd.exe"
			cmdArgs = []string{"/c", bin, "models"}
		} else {
			cmdName = bin
			cmdArgs = []string{"models"}
		}
		// Run `codearts models` inside an ephemeral trusted workspace & data dir so
		// CodeArts 26.12+'s non-TTY folder-trust gate never blocks or mutates host settings.
		probeTmp, tmpErr := os.MkdirTemp("", "clowder-codearts-probe-*")
		if tmpErr == nil {
			defer func() { _ = procutil.RemoveAll(probeTmp) }()
			probeDataDir := filepath.Join(probeTmp, "cli-data")
			ensureCodeArtsTrustedFolder(probeDataDir, probeTmp)
			cmd := procutil.CommandContextTree(pCtx, cmdName, cmdArgs...)
			cmd.Dir = probeTmp
			ov := probeEnvOverrides(ctx)
			extra := buildCodeArtsChildEnvMap(cfgDir, ov.ExtraEnv, "", "")
			extra["KERNEL_DATA_DIR"] = probeDataDir
			cmd.Env = procutil.WithNonInteractiveProbeEnv(ApplyExtraEnv(os.Environ(), extra, ov.StripEnv...))
			if out, err := cmd.Output(); err == nil {
				cliModels = parseCodeArtsModelsOutput(string(out))
			}
		}
	}
	if len(cliModels) == 0 {
		cliModels = append([]ModelOption(nil), codeartsFallbackModels...)
	}

	seen := map[string]bool{}
	merged := make([]ModelOption, 0, len(configuredOpts)+len(cliModels))
	for _, list := range [][]ModelOption{configuredOpts, cliModels} {
		for _, opt := range list {
			if opt.ID == "" || seen[opt.ID] {
				continue
			}
			seen[opt.ID] = true
			merged = append(merged, opt)
		}
	}
	if len(merged) == 0 {
		return probedModelsResult{}, false
	}

	defaultLabel := ""
	if defaultModel != "" {
		for i := range merged {
			if merged[i].ID == defaultModel {
				merged[i].IsDefault = true
				defaultLabel = merged[i].Label
				break
			}
		}
	} else {
		defaultModel = merged[0].ID
		defaultLabel = merged[0].Label
	}
	return probedModelsResult{
		Options:             merged,
		DefaultModel:        defaultModel,
		DefaultModelLabel:   defaultLabel,
		DefaultEffortLevels: []string{"low", "medium", "high", "max"},
	}, true
}
