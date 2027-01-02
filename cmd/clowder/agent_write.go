package main

import (
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"maps"
	"net/http"
	"net/url"
	"regexp"
	"strconv"
	"strings"

	"github.com/meow-club/clowder-ai-air/internal/store"
)

type agentWriteExtras struct {
	from        string
	role        string
	profileFlag map[string]string
}

func (e agentWriteExtras) hasProfileOverrides() bool {
	return strings.TrimSpace(e.role) != "" || len(e.profileFlag) > 0
}

func parseAgentWriteArgs(args []string, in io.Reader) (id string, body map[string]any, extras agentWriteExtras, apiFlag string, err error) {
	isUpdate := args[0] == "update"
	flags, extras, pos, apiFlag, err := parseAgentWriteFlags(args[1:])
	if err != nil {
		return "", nil, extras, "", err
	}
	if isUpdate {
		if strings.TrimSpace(extras.from) != "" {
			return "", nil, extras, "", fmt.Errorf("--from is only supported for clowder agent create")
		}
		if extras.hasProfileOverrides() {
			return "", nil, extras, "", fmt.Errorf("profile flags (--role/--summary/--strengths/--cautions/--personality/--moments) are only supported on 'clowder agent create'; use 'clowder agent profile set <id>' to update an existing member's profile")
		}
	}
	id, jsonArg, err := resolveAgentWritePositional(isUpdate, pos)
	if err != nil {
		return "", nil, extras, "", err
	}
	body, err = decodeAgentWriteJSON(jsonArg, in)
	if err != nil {
		return "", nil, extras, "", err
	}
	maps.Copy(body, flags)
	if len(body) == 0 && strings.TrimSpace(extras.from) == "" && !extras.hasProfileOverrides() {
		return "", nil, extras, "", fmt.Errorf("no fields provided for agent %s", args[0])
	}
	return id, body, extras, apiFlag, nil
}

func parseAgentWriteFlags(rest []string) (map[string]any, agentWriteExtras, []string, string, error) {
	flags := map[string]any{}
	extras := agentWriteExtras{profileFlag: map[string]string{}}
	var pos []string
	var apiFlag string
	stringKeys := map[string]string{
		"--name": "name", "-name": "name", "--display-name": "displayName", "-display-name": "displayName",
		"--adapter": "adapter", "-adapter": "adapter", "--model": "model", "-model": "model",
		"--codex-service-tier": "codexServiceTier", "-codex-service-tier": "codexServiceTier",
		"--claude-cache-ttl": "claudeCacheTtl", "-claude-cache-ttl": "claudeCacheTtl",
		"--effort": "reasoningEffort", "-effort": "reasoningEffort", "--color": "color", "-color": "color",
		"--avatar": "avatar", "-avatar": "avatar", "--account": "accountId", "-account": "accountId",
	}
	profileKeys := map[string]string{
		"--summary": "summary", "-summary": "summary",
		"--strengths": "strengths", "-strengths": "strengths",
		"--cautions": "cautions", "-cautions": "cautions",
		"--personality": "personality", "-personality": "personality",
		"--moments": "moments", "-moments": "moments",
	}
	boolKeys := map[string]string{
		"--available": "available", "-available": "available",
		"--custom-name": "customName", "-custom-name": "customName",
	}

	for i := 0; i < len(rest); i++ {
		tok := rest[i]
		if tok == "--" {
			pos = append(pos, rest[i+1:]...)
			break
		}
		if isHelpFlag(tok) {
			return nil, extras, nil, "", flag.ErrHelp
		}
		if tok == "--json" {
			continue
		}
		name, val, hasEq := strings.Cut(tok, "=")
		if name == "--api" || name == "-api" {
			v, nextIdx, err := consumeFlagValue(rest, i, name, val, hasEq)
			if err != nil {
				return nil, extras, nil, "", err
			}
			apiFlag, i = v, nextIdx
			continue
		}
		if name == "--from" || name == "-from" {
			v, nextIdx, err := consumeFlagValue(rest, i, name, val, hasEq)
			if err != nil {
				return nil, extras, nil, "", err
			}
			extras.from, i = strings.TrimSpace(v), nextIdx
			continue
		}
		if name == "--role" || name == "-role" {
			v, nextIdx, err := consumeFlagValue(rest, i, name, val, hasEq)
			if err != nil {
				return nil, extras, nil, "", err
			}
			extras.role, i = strings.TrimSpace(v), nextIdx
			continue
		}
		if field, ok := profileKeys[name]; ok {
			v, nextIdx, err := consumeFlagValue(rest, i, name, val, hasEq)
			if err != nil {
				return nil, extras, nil, "", err
			}
			extras.profileFlag[field], i = v, nextIdx
			continue
		}
		if field, ok := stringKeys[name]; ok {
			v, nextIdx, err := consumeFlagValue(rest, i, name, val, hasEq)
			if err != nil {
				return nil, extras, nil, "", err
			}
			if (field == "codexServiceTier" || field == "claudeCacheTtl") && v == "inherit" {
				v = ""
			}
			flags[field], i = v, nextIdx
			continue
		}
		if field, ok := boolKeys[name]; ok {
			b, nextIdx, err := consumeBoolFlagValue(rest, i, name, val, hasEq)
			if err != nil {
				return nil, extras, nil, "", err
			}
			flags[field], i = b, nextIdx
			continue
		}
		pos = append(pos, tok)
	}
	return flags, extras, pos, apiFlag, nil
}

func consumeFlagValue(rest []string, i int, name, val string, hasEq bool) (string, int, error) {
	if hasEq {
		return val, i, nil
	}
	if i+1 >= len(rest) {
		return "", i, fmt.Errorf("missing value for %s", name)
	}
	return rest[i+1], i + 1, nil
}

func consumeBoolFlagValue(rest []string, i int, name, val string, hasEq bool) (bool, int, error) {
	if hasEq {
		b, err := strconv.ParseBool(val)
		if err != nil {
			return false, i, fmt.Errorf("invalid boolean for %s: %q", name, val)
		}
		return b, i, nil
	}
	if i+1 < len(rest) && (rest[i+1] == "true" || rest[i+1] == "false") {
		return rest[i+1] == "true", i + 1, nil
	}
	return true, i, nil
}

func resolveAgentWritePositional(isUpdate bool, pos []string) (string, string, error) {
	if isUpdate {
		if len(pos) < 1 || strings.TrimSpace(pos[0]) == "" || len(pos) > 2 {
			return "", "", fmt.Errorf("usage: clowder agent update <id> [flags] [<json>|-]")
		}
		jsonArg := ""
		if len(pos) == 2 {
			jsonArg = pos[1]
		}
		return strings.TrimSpace(pos[0]), jsonArg, nil
	}
	if len(pos) > 1 {
		return "", "", fmt.Errorf("usage: clowder agent create [flags] [<json>|-]")
	}
	jsonArg := ""
	if len(pos) == 1 {
		jsonArg = pos[0]
	}
	return "", jsonArg, nil
}

func decodeAgentWriteJSON(jsonArg string, in io.Reader) (map[string]any, error) {
	body := map[string]any{}
	if jsonArg == "" {
		return body, nil
	}
	var raw []byte
	var err error
	if jsonArg == "-" {
		if in == nil {
			return nil, fmt.Errorf("stdin reader unavailable")
		}
		raw, err = io.ReadAll(in)
		if err != nil {
			return nil, err
		}
	} else {
		raw = []byte(jsonArg)
	}
	if err := json.Unmarshal(raw, &body); err != nil {
		return nil, fmt.Errorf("invalid JSON payload: %w", err)
	}
	if body == nil {
		body = map[string]any{}
	}
	return body, nil
}

func writeAgentCLI(args []string, db string, in io.Reader, out io.Writer) error {
	id, patch, extras, apiFlag, err := parseAgentWriteArgs(args, in)
	if err != nil {
		if errors.Is(err, flag.ErrHelp) {
			printAgentWriteUsage(out, args[0])
			return nil
		}
		return err
	}
	if args[0] == "create" {
		base := resolvePeerAPIURL(apiFlag, db)
		if base == "" {
			return fmt.Errorf("missing CLOWDER_API_URL")
		}
		if extras.from != "" {
			if err := applyAgentCloneDefaults(base, extras.from, patch); err != nil {
				return err
			}
		}
		if extras.hasProfileOverrides() {
			if err := applyAgentCreateProfile(base, extras, patch); err != nil {
				return err
			}
		}
		if _, ok := patch["available"]; !ok {
			patch["available"] = true
		}
		if _, ok := patch["customName"]; !ok {
			patch["customName"] = true
		}
		var result json.RawMessage
		if err := pluginHTTPJSON("POST", base+"/api/v1/agents", patch, &result); err != nil {
			return err
		}
		return writeRedactedJSON(out, result)
	}

	base := resolvePeerAPIURL(apiFlag, db)
	if base == "" {
		return fmt.Errorf("missing CLOWDER_API_URL")
	}
	var result json.RawMessage
	if err := patchAgentFields(base, id, patch, &result); err != nil {
		return err
	}
	return writeRedactedJSON(out, result)
}

func applyAgentCloneDefaults(base, fromRef string, patch map[string]any) error {
	var resp struct {
		Agents []store.Agent `json:"agents"`
	}
	if err := companionDoJSON(http.MethodGet, base+"/api/v1/agents", nil, nil, &resp); err != nil {
		return err
	}
	src, err := resolveAgentTargetStrict(resp.Agents, fromRef)
	if err != nil {
		return fmt.Errorf("resolve --from %q: %w", fromRef, err)
	}
	setIfUnset := func(key, val string) {
		if strings.TrimSpace(val) == "" {
			return
		}
		if _, exists := patch[key]; !exists {
			patch[key] = val
		}
	}
	overrideAdapter, hasOverrideAdapter := patch["adapter"].(string)
	sameAdapter := !hasOverrideAdapter || strings.TrimSpace(overrideAdapter) == "" || strings.EqualFold(strings.TrimSpace(overrideAdapter), src.Adapter)
	setIfUnset("adapter", src.Adapter)
	if sameAdapter {
		setIfUnset("model", src.Model)
		setIfUnset("reasoningEffort", src.ReasoningEffort)
		setIfUnset("codexServiceTier", src.CodexServiceTier)
		setIfUnset("claudeCacheTtl", src.ClaudeCacheTTL)
		setIfUnset("accountId", src.AccountID)
		setIfUnset("color", src.Color)
	}
	return nil
}

func applyAgentCreateProfile(base string, extras agentWriteExtras, patch map[string]any) error {
	prof := map[string]any{"autoUpdate": true}
	if extras.role != "" {
		var tplResp struct {
			Roles []struct {
				ID          string `json:"id"`
				Label       string `json:"label"`
				ShortLabel  string `json:"shortLabel"`
				Summary     string `json:"summary"`
				Strengths   string `json:"strengths"`
				Cautions    string `json:"cautions"`
				Personality string `json:"personality"`
			} `json:"roles"`
		}
		if err := companionDoJSON(http.MethodGet, base+"/api/v1/agent-templates", nil, nil, &tplResp); err != nil {
			return fmt.Errorf("fetch role templates: %w", err)
		}
		want := strings.ToLower(strings.TrimSpace(extras.role))
		found := false
		avail := make([]string, 0, len(tplResp.Roles))
		for _, r := range tplResp.Roles {
			avail = append(avail, r.ID)
			if strings.ToLower(r.ID) == want || strings.ToLower(r.ShortLabel) == want || strings.ToLower(r.Label) == want {
				prof["summary"] = r.Summary
				prof["strengths"] = r.Strengths
				prof["cautions"] = r.Cautions
				prof["personality"] = r.Personality
				found = true
				break
			}
		}
		if !found {
			return fmt.Errorf("unknown role template %q (available: %s)", extras.role, strings.Join(avail, ", "))
		}
	}
	if existing, ok := patch["profile"].(map[string]any); ok {
		maps.Copy(prof, existing)
	}
	for k, v := range extras.profileFlag {
		prof[k] = v
	}
	patch["profile"] = prof
	return nil
}

func patchAgentFields(base, id string, patch map[string]any, out *json.RawMessage) error {
	var listResp struct {
		Agents []map[string]any `json:"agents"`
	}
	if err := pluginHTTPJSON(http.MethodGet, base+"/api/v1/agents", nil, &listResp); err != nil {
		return err
	}
	var existing map[string]any
	for _, a := range listResp.Agents {
		if fmt.Sprint(a["id"]) == id {
			existing = a
			break
		}
	}
	if existing == nil {
		return fmt.Errorf("agent %q not found", id)
	}
	for _, ro := range []string{
		"profile",
		"runtimeUnavailable",
		"runtimeUnavailableReason",
		"cliVersion",
		"authRequired",
		"authHint",
		"effectiveModel",
		"effectiveReasoningEffort",
		"createdAt",
		"updatedAt",
	} {
		delete(existing, ro)
	}
	maps.Copy(existing, patch)
	var sink json.RawMessage
	if out == nil {
		out = &sink
	}
	return pluginHTTPJSON(http.MethodPatch, base+"/api/v1/agents/"+url.PathEscape(id), existing, out)
}

var dataURLRe = regexp.MustCompile(`data:image/[a-zA-Z0-9.+-]+;base64,[A-Za-z0-9+/=]{64,}`)

func writeRedactedJSON(out io.Writer, raw json.RawMessage) error {
	redacted := dataURLRe.ReplaceAllStringFunc(string(raw), func(match string) string {
		return fmt.Sprintf("[data-image-redacted:%d-bytes]", len(match))
	})
	var val any
	if err := json.Unmarshal([]byte(redacted), &val); err != nil {
		_, wErr := io.WriteString(out, redacted+"\n")
		return wErr
	}
	return encodeIndentedJSON(out, val)
}
