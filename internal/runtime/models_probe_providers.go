package runtime

import (
	"context"
	"encoding/json"
	"io"
	"maps"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"time"
)

var (
	ansiEscapeRe      = regexp.MustCompile(`\x1b\[[0-9;?]*[ -/]*[@-~]`)
	devinModelLineRe  = regexp.MustCompile(`^\s{2,}(\S+)\s{2,}(.+?)(?:\s{2,}\[(.+)\])?\s*$`)
	devinFamilyRe     = regexp.MustCompile(`^(.+?)\s*\(([^()]+)\)\s*$`)
	multiSpaceSplitRe = regexp.MustCompile(`\s{2,}`)
)

type codexModelPayload struct {
	ServiceTiers []struct {
		ID string `json:"id"`
	} `json:"serviceTiers"`
	AdditionalSpeedTiers      []string `json:"additionalSpeedTiers"`
	ID                        string   `json:"id"`
	Model                     string   `json:"model"`
	DisplayName               string   `json:"displayName"`
	Description               string   `json:"description"`
	Hidden                    bool     `json:"hidden"`
	IsDefault                 bool     `json:"isDefault"`
	DefaultReasoningEffort    string   `json:"defaultReasoningEffort"`
	SupportedReasoningEfforts []struct {
		ReasoningEffort string `json:"reasoningEffort"`
	} `json:"supportedReasoningEfforts"`
}

// probeCodexModels invokes `codex app-server --stdio` and calls `model/list`
// to retrieve live models and per-model supported reasoning effort levels.
func probeCodexModels(ctx context.Context, binPath string) (probedModelsResult, bool) {
	tctx, cancel := context.WithTimeout(ctx, modelProbeTimeout)
	defer cancel()

	cwd, cleanupDir, err := newProbeWorkDir()
	if err != nil {
		return probedModelsResult{}, false
	}
	defer cleanupDir()

	conn, err := startJSONRPCConn(tctx, binPath, []string{"app-server", "--stdio"}, cwd, probeEnvForContext(tctx), nil, jsonrpcHandlers{})
	if err != nil {
		return probedModelsResult{}, false
	}
	defer closeJSONRPCProbe(conn, cancel)

	if _, err := conn.Call(tctx, "initialize", map[string]any{
		"clientInfo": map[string]any{"name": "clowder", "version": "2.0"},
	}); err != nil {
		return probedModelsResult{}, false
	}
	if err := conn.Notify("initialized", nil); err != nil {
		return probedModelsResult{}, false
	}

	var allRaw []codexModelPayload
	var cursor string
	for page := 0; page < 10; page++ {
		params := map[string]any{}
		if cursor != "" {
			params["cursor"] = cursor
		}
		rawResult, err := conn.Call(tctx, "model/list", params)
		if err != nil {
			if page == 0 {
				return probedModelsResult{}, false
			}
			break
		}
		var resp struct {
			Data       []codexModelPayload `json:"data"`
			NextCursor string              `json:"nextCursor"`
		}
		if err := json.Unmarshal(rawResult, &resp); err != nil {
			if page == 0 {
				return probedModelsResult{}, false
			}
			break
		}
		allRaw = append(allRaw, resp.Data...)
		if resp.NextCursor == "" {
			break
		}
		cursor = resp.NextCursor
	}
	res, ok := parseCodexModelsPayload(allRaw)
	if !ok {
		return res, false
	}
	// model/list marks the catalog default. An unpinned thread uses the
	// effective config of this app-server, including the managed account.
	if raw, err := conn.Call(tctx, "config/read", map[string]any{}); err == nil {
		applyCodexConfiguredDefault(&res, raw)
	}
	return res, true
}

func applyCodexConfiguredDefault(res *probedModelsResult, raw json.RawMessage) {
	var result struct {
		Config struct {
			Model string `json:"model"`
		} `json:"config"`
	}
	if json.Unmarshal(raw, &result) != nil {
		return
	}
	model := strings.TrimSpace(result.Config.Model)
	if model == "" {
		return
	}
	res.DefaultModel = model
	res.DefaultModelLabel = model
	res.DefaultEffortLevels = nil
	res.DefaultEffort = ""
	for i := range res.Options {
		opt := &res.Options[i]
		opt.IsDefault = opt.ID == model
		if opt.IsDefault {
			res.DefaultModelLabel = opt.Label
			res.DefaultEffortLevels = append([]string(nil), opt.EffortLevels...)
			res.DefaultEffort = opt.DefaultEffort
		}
	}
}

func parseCodexModelsPayload(items []codexModelPayload) (probedModelsResult, bool) {
	if len(items) == 0 {
		return probedModelsResult{}, false
	}
	var res probedModelsResult
	seen := map[string]bool{}
	for _, m := range items {
		if m.Hidden {
			continue
		}
		id := strings.TrimSpace(m.Model)
		if id == "" {
			id = strings.TrimSpace(m.ID)
		}
		if id == "" || seen[id] {
			continue
		}
		seen[id] = true

		label := strings.TrimSpace(m.DisplayName)
		if label == "" {
			label = id
		}
		rawEfforts := make([]string, 0, len(m.SupportedReasoningEfforts))
		for _, e := range m.SupportedReasoningEfforts {
			rawEfforts = append(rawEfforts, e.ReasoningEffort)
		}
		tiers := m.AdditionalSpeedTiers
		if m.ServiceTiers != nil {
			tiers = make([]string, 0, len(m.ServiceTiers))
			for _, tier := range m.ServiceTiers {
				tiers = append(tiers, tier.ID)
			}
		}
		if tiers != nil {
			tiers = uniqueModelValues(tiers)
		}
		efforts := normalizeEffortLevels(rawEfforts)
		defEff := strings.TrimSpace(m.DefaultReasoningEffort)

		opt := ModelOption{
			ID:            id,
			Label:         label,
			Description:   strings.TrimSpace(m.Description),
			ServiceTiers:  tiers,
			IsDefault:     m.IsDefault,
			EffortLevels:  efforts,
			DefaultEffort: defEff,
		}
		res.Options = append(res.Options, opt)

		if m.IsDefault {
			res.DefaultModel = id
			res.DefaultModelLabel = label
			res.DefaultEffortLevels = append([]string{}, efforts...)
			res.DefaultEffort = defEff
		}
	}
	if len(res.Options) == 0 {
		return probedModelsResult{}, false
	}
	if len(res.DefaultEffortLevels) == 0 {
		for _, opt := range res.Options {
			if len(opt.EffortLevels) > 0 {
				res.DefaultEffortLevels = append([]string{}, opt.EffortLevels...)
				if res.DefaultEffort == "" {
					res.DefaultEffort = opt.DefaultEffort
				}
				break
			}
		}
	}
	return res, true
}

func antigravityProbeContext(ctx context.Context) (acpArgs []string, acpCtx, homeCtx context.Context) {
	acpArgs = []string{"acp"}
	gdir := strings.TrimSpace(probeEnvLookup(ctx, AntigravityGeminiDirEnv))
	if gdir == "" {
		return acpArgs, ctx, ctx
	}
	acpArgs = []string{"acp", "--gemini-dir", gdir, "--app-data-dir", "antigravity-cli"}
	ov := probeEnvOverrides(ctx)
	cleanExtra := maps.Clone(ov.ExtraEnv)
	for k := range cleanExtra {
		if strings.EqualFold(k, AntigravityGeminiDirEnv) {
			delete(cleanExtra, k)
		}
	}
	strip := append(append([]string(nil), ov.StripEnv...), AntigravityGeminiDirEnv)
	acpCtx = withProbeEnv(ctx, ProbeEnvOverrides{ExtraEnv: cleanExtra, StripEnv: strip})

	homeDir := filepath.Dir(filepath.Clean(gdir))
	homeExtra := maps.Clone(cleanExtra)
	if homeExtra == nil {
		homeExtra = make(map[string]string, 2)
	}
	homeExtra["HOME"] = homeDir
	homeExtra["USERPROFILE"] = homeDir
	homeCtx = withProbeEnv(ctx, ProbeEnvOverrides{ExtraEnv: homeExtra, StripEnv: strip})
	return acpArgs, acpCtx, homeCtx
}

// probeAntigravityModels prefers querying `agy acp` session/new configOptions (which returns
// curated base models and thought_level options without combined-suffix duplicates),
// falling back to `agy models` text parsing within the same shared probe budget if ACP fails.
func probeAntigravityModels(ctx context.Context, binPath string) (probedModelsResult, bool) {
	tctx, cancel := context.WithTimeout(ctx, modelProbeTimeout)
	defer cancel()
	acpArgs, acpCtx, homeCtx := antigravityProbeContext(tctx)
	if res, ok := probeACPModels(acpCtx, binPath, acpArgs, map[string]string{
		AgyDisableAutoUpdateEnv: AgyDisableAutoUpdateValue,
		"GODEBUG":               mergeAgyGoDebug(probeEnvLookup(acpCtx, "GODEBUG")),
	}); ok {
		return res, true
	}
	if tctx.Err() != nil {
		return probedModelsResult{}, false
	}

	raw, ok := runProbeStdout(homeCtx, binPath, "models")
	if !ok && len(raw) == 0 {
		return probedModelsResult{}, false
	}
	return parseAntigravityModelsOutput(string(raw))
}

func parseAntigravityModelsOutput(raw string) (probedModelsResult, bool) {
	cleaned := ansiEscapeRe.ReplaceAllString(raw, "")
	lines := strings.Split(cleaned, "\n")
	var opts []ModelOption
	seen := map[string]bool{}

	for _, line := range lines {
		// Strip Windows CRLF trailing \r before stripping mid-line spinner \r fragments.
		line = strings.TrimRight(line, "\r")
		if idx := strings.LastIndex(line, "\r"); idx >= 0 {
			line = line[idx+1:]
		}
		line = strings.TrimSpace(line)
		if line == "" || strings.HasPrefix(strings.ToLower(line), "fetching") {
			continue
		}
		var id, label string
		if parts := strings.SplitN(line, "\t", 2); len(parts) == 2 {
			id = strings.TrimSpace(parts[0])
			label = strings.TrimSpace(parts[1])
		} else if fields := multiSpaceSplitRe.Split(line, 2); len(fields) == 2 {
			id = strings.TrimSpace(fields[0])
			label = strings.TrimSpace(fields[1])
		} else {
			continue
		}
		if id == "" || strings.ContainsAny(id, " \t") || seen[id] {
			continue
		}
		// Reject version banner lines from synthetic test binaries like "1.2.3".
		if !strings.ContainsAny(id, "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ") {
			continue
		}
		seen[id] = true
		if label == "" {
			label = id
		}
		opts = append(opts, ModelOption{
			ID:           id,
			Label:        label,
			EffortLevels: []string{"none", "low", "medium", "high", "xhigh", "max"},
		})
	}
	if len(opts) == 0 {
		return probedModelsResult{}, false
	}
	return probedModelsResult{
		Options:             opts,
		DefaultEffortLevels: []string{"none", "low", "medium", "high", "xhigh", "max"},
	}, true
}

// probeDevinModels prefers querying `devin acp` session/new configOptions (which returns
// Devin's curated active model catalog and current default without thousands of legacy variants),
// falling back to `devin models` text parsing within the same shared probe budget if ACP fails.
func probeDevinModels(ctx context.Context, binPath string) (probedModelsResult, bool) {
	tctx, cancel := context.WithTimeout(ctx, modelProbeTimeout)
	defer cancel()
	if res, ok := probeACPModels(tctx, binPath, []string{"acp"}); ok {
		return res, true
	}
	if tctx.Err() != nil {
		return probedModelsResult{}, false
	}

	raw, ok := runProbeStdout(tctx, binPath, "models")
	if !ok && len(raw) == 0 {
		return probedModelsResult{}, false
	}
	return parseDevinModelsOutput(string(raw))
}

func parseDevinModelsOutput(raw string) (probedModelsResult, bool) {
	cleaned := ansiEscapeRe.ReplaceAllString(raw, "")
	lines := strings.Split(cleaned, "\n")
	var opts []ModelOption
	seen := map[string]bool{}
	currentGroup := ""

	for _, line := range lines {
		line = strings.TrimRight(line, "\r")
		trimmed := strings.TrimSpace(line)
		if trimmed == "" || strings.HasPrefix(trimmed, "Available models") {
			continue
		}
		if !strings.HasPrefix(line, " ") && !strings.HasPrefix(line, "\t") {
			if m := devinFamilyRe.FindStringSubmatch(trimmed); len(m) == 3 {
				currentGroup = strings.TrimSpace(m[1])
			} else {
				currentGroup = trimmed
			}
			continue
		}
		if strings.HasPrefix(trimmed, "aliases:") {
			continue
		}
		m := devinModelLineRe.FindStringSubmatch(line)
		if len(m) < 3 {
			continue
		}
		id := strings.TrimSpace(m[1])
		label := strings.TrimSpace(m[2])
		desc := ""
		if len(m) >= 4 {
			desc = strings.TrimSpace(m[3])
		}
		if id == "" || seen[id] {
			continue
		}
		seen[id] = true
		if label == "" {
			label = id
		}
		opts = append(opts, ModelOption{
			ID:          id,
			Label:       label,
			Group:       currentGroup,
			Description: desc,
		})
	}
	if len(opts) == 0 {
		return probedModelsResult{}, false
	}
	return probedModelsResult{Options: opts}, true
}

// probeGeminiModels prefers live ACP model discovery (`gemini --acp --yolo`) so
// signed-in OAuth/subscription users see their actual routable models (including
// `auto` and preview tiers), falling back to the Google AI Studio API and local
// settings.json when ACP is unavailable or unauthenticated.
func probeGeminiModels(ctx context.Context, binPath string) (probedModelsResult, bool) {
	if strings.TrimSpace(binPath) != "" {
		if res, ok := ProbeACPModels(ctx, binPath, []string{"--acp", "--yolo"}, 15*time.Second); ok {
			return res, true
		}
	}
	getenv := probeGetenv(ctx)
	defaultModel := readGeminiDefaultModel(getenv)

	apiKey := strings.TrimSpace(getenv("GEMINI_API_KEY"))
	if apiKey == "" {
		apiKey = strings.TrimSpace(getenv("GOOGLE_API_KEY"))
	}
	if apiKey != "" {
		baseURL := strings.TrimRight(strings.TrimSpace(getenv("GEMINI_API_BASE")), "/")
		if baseURL == "" {
			baseURL = "https://generativelanguage.googleapis.com/v1beta"
		}
		tctx, cancel := context.WithTimeout(ctx, 5*time.Second)
		defer cancel()
		endpoint := baseURL + "/models?pageSize=200&key=" + url.QueryEscape(apiKey)
		req, err := http.NewRequestWithContext(tctx, http.MethodGet, endpoint, nil)
		if err == nil {
			resp, err := (&http.Client{Timeout: 5 * time.Second}).Do(req)
			if err == nil {
				body, _ := io.ReadAll(io.LimitReader(resp.Body, 512<<10))
				_ = resp.Body.Close()
				if resp.StatusCode >= 200 && resp.StatusCode < 300 {
					if res, ok := parseGeminiAPIModels(body, defaultModel); ok {
						return res, true
					}
				}
			}
		}
	}

	if defaultModel == "" {
		return probedModelsResult{}, false
	}
	// Surface configured local default ahead of built-in fallback models.
	seen := map[string]bool{defaultModel: true}
	opts := []ModelOption{{ID: defaultModel, Label: defaultModel, IsDefault: true}}
	for _, fb := range []string{"gemini-2.5-pro", "gemini-2.5-flash", "gemini-2.5-flash-lite"} {
		if seen[fb] {
			continue
		}
		seen[fb] = true
		opts = append(opts, ModelOption{ID: fb, Label: fb})
	}
	return probedModelsResult{
		Options:           opts,
		DefaultModel:      defaultModel,
		DefaultModelLabel: defaultModel,
	}, true
}

func readGeminiDefaultModel(getenv func(string) string) string {
	if env := strings.TrimSpace(getenv("GEMINI_MODEL")); env != "" {
		return env
	}
	geminiHome := geminiConfigDir(getenv)
	if geminiHome == "" {
		return ""
	}
	raw, err := os.ReadFile(filepath.Join(geminiHome, "settings.json"))
	if err != nil {
		return ""
	}
	var cfg struct {
		Model json.RawMessage `json:"model"`
	}
	if json.Unmarshal(raw, &cfg) != nil || len(cfg.Model) == 0 {
		return ""
	}
	var asStr string
	if json.Unmarshal(cfg.Model, &asStr) == nil {
		return strings.TrimSpace(asStr)
	}
	var asObj struct {
		Name string `json:"name"`
	}
	if json.Unmarshal(cfg.Model, &asObj) == nil {
		return strings.TrimSpace(asObj.Name)
	}
	return ""
}

func parseGeminiAPIModels(raw []byte, defaultModel string) (probedModelsResult, bool) {
	var payload struct {
		Models []struct {
			Name                       string   `json:"name"`
			DisplayName                string   `json:"displayName"`
			Description                string   `json:"description"`
			SupportedGenerationMethods []string `json:"supportedGenerationMethods"`
		} `json:"models"`
	}
	if err := json.Unmarshal(raw, &payload); err != nil || len(payload.Models) == 0 {
		return probedModelsResult{}, false
	}
	var opts []ModelOption
	seen := map[string]bool{}
	for _, m := range payload.Models {
		id := strings.TrimPrefix(strings.TrimSpace(m.Name), "models/")
		lower := strings.ToLower(id)
		if id == "" || seen[id] || !strings.HasPrefix(lower, "gemini-") {
			continue
		}
		if strings.Contains(lower, "embedding") || strings.Contains(lower, "tts") || strings.Contains(lower, "image-generation") || strings.Contains(lower, "robotics") {
			continue
		}
		supportsGen := len(m.SupportedGenerationMethods) == 0
		for _, method := range m.SupportedGenerationMethods {
			if method == "generateContent" {
				supportsGen = true
				break
			}
		}
		if !supportsGen {
			continue
		}
		seen[id] = true
		label := strings.TrimSpace(m.DisplayName)
		if label == "" {
			label = id
		}
		opts = append(opts, ModelOption{
			ID:          id,
			Label:       label,
			Description: strings.TrimSpace(m.Description),
			IsDefault:   defaultModel != "" && id == defaultModel,
		})
	}
	if len(opts) == 0 {
		return probedModelsResult{}, false
	}
	sort.SliceStable(opts, func(i, j int) bool {
		if opts[i].IsDefault != opts[j].IsDefault {
			return opts[i].IsDefault
		}
		return opts[i].ID > opts[j].ID
	})
	res := probedModelsResult{Options: opts}
	if defaultModel != "" && seen[defaultModel] {
		res.DefaultModel = defaultModel
		for _, o := range opts {
			if o.ID == defaultModel {
				res.DefaultModelLabel = o.Label
				break
			}
		}
	}
	return res, true
}
