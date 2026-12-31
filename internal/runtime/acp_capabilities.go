package runtime

import (
	"encoding/base64"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
)

type acpSteerMode int

const (
	acpSteerNone acpSteerMode = iota
	acpSteerDSHBridge
	acpSteerMethodSteering
	acpSteerConcurrentPrompt
)

type acpInit struct {
	AgentInfo         struct{ Name, Version string }
	Meta              struct{ Steering struct{ Supported bool } } `json:"_meta"`
	AgentCapabilities struct {
		LoadSession         bool
		PromptCapabilities  struct{ Image bool }
		SessionCapabilities map[string]any
		Snake               map[string]any `json:"session_capabilities"`
		Meta                map[string]any `json:"_meta"`
	}
}

func (i acpInit) has(key string) bool {
	a := i.AgentCapabilities
	for _, v := range []any{a.SessionCapabilities[key], a.Snake[key]} {
		if v != nil && v != false {
			return true
		}
	}
	return false
}

func (i acpInit) dirs(input []string) []string {
	if !i.has("additionalDirectories") {
		return nil
	}
	seen := map[string]bool{}
	var out []string
	for _, dir := range input {
		if strings.TrimSpace(dir) == "" {
			continue
		}
		abs, err := filepath.Abs(dir)
		if err != nil {
			continue
		}
		key := procutil.PathKey(filepath.Clean(abs))
		if !seen[key] {
			seen[key] = true
			out = append(out, abs)
		}
	}
	return out
}

func (r *ACPRunner) steerMode(i acpInit) acpSteerMode {
	if r.ProbeBridgeSteer {
		return acpSteerDSHBridge
	}
	if i.Meta.Steering.Supported {
		return acpSteerMethodSteering
	}
	if r.AllowConcurrentPromptSteer || acpSupportsMidTurnPrompts(i.AgentCapabilities.Meta) {
		if strings.Contains(strings.ToLower(i.AgentInfo.Name), "antigravity") || acpSupportsAntigravitySystemPromptAppend(i.AgentCapabilities.Meta) {
			v := parseNumericVersion(i.AgentInfo.Version)
			if v != [3]int{} && (v[0] < 1 || v[0] == 1 && v[1] < 5) {
				return acpSteerNone
			}
		}
		return acpSteerConcurrentPrompt
	}
	return acpSteerNone
}

func retryLoad(err error) bool {
	var rpcErr *jsonrpcError
	if !errors.As(err, &rpcErr) || acpIsAuthError(err) {
		return false
	}
	if rpcErr.Code == -32601 || rpcErr.Code == -32002 {
		return true
	}
	low := strings.ToLower(rpcErr.Error())
	for _, hint := range []string{"-32601", "unsupported", "failed to read session", "-32002", "session not found", "method not found"} {
		if strings.Contains(low, hint) {
			return true
		}
	}
	return false
}

func acpStartupError(stage string, err error, stderr string) error {
	tail := filterACPErrorStderr(stderr)
	if tail != "" {
		if errors.Is(err, ErrSteerClosed) {
			err = errors.New(tail)
		} else {
			err = fmt.Errorf("%s: %w", tail, err)
		}
	}
	msg := strings.ToLower(err.Error())
	if strings.Contains(msg, "acp") {
		for _, hint := range []string{"unknown command", "no such command", "unrecognized subcommand", "unexpected argument", "unknown subcommand", "invalid choice"} {
			if strings.Contains(msg, hint) {
				return fmt.Errorf("当前 CLI 不支持 acp，请升级 CLI: %w", err)
			}
		}
	}
	return fmt.Errorf("acp %s: %w", stage, err)
}

const inlineImageBudget = 6 << 20

func readInlineImage(path string, budget *int64) []byte {
	st, err := os.Stat(path)
	if err != nil || !st.Mode().IsRegular() || st.Size() <= 0 || st.Size() > min(3<<20, *budget) {
		return nil
	}
	f, err := os.Open(path)
	if err != nil {
		return nil
	}
	defer f.Close()
	b, err := io.ReadAll(io.LimitReader(f, st.Size()+1))
	if err != nil || int64(len(b)) != st.Size() {
		return nil
	}
	*budget -= st.Size()
	return b
}

func acpBlocks(text, system string, include bool, atts []Attachment, images bool) []map[string]any {
	blocks := make([]map[string]any, 1)
	var fallback []Attachment
	budget := int64(inlineImageBudget)
	for _, a := range atts {
		if images && a.IsImage && isSupportedInlineImageMIME(a.MimeType) {
			if b := readInlineImage(a.Path, &budget); len(b) > 0 {
				blocks = append(blocks, map[string]any{"type": "image", "mimeType": strings.ToLower(strings.TrimSpace(a.MimeType)), "data": base64.StdEncoding.EncodeToString(b)})
				continue
			}
		}
		fallback = append(fallback, a)
	}
	blocks[0] = map[string]any{"type": "text", "text": composePromptWithSystemAndImages(text, system, include, fallback)}
	return blocks
}

func acpUsageHasActivity(e Event) bool {
	return e.InputTokens > 0 || e.OutputTokens > 0 || e.CacheReadTokens > 0 || e.CacheWriteTokens > 0 || e.ReasoningTokens > 0 || e.CostUSD > 0
}

func (h *acpRunHandle) totalUsage() Event {
	e, c := h.activePromptUsage, h.completedUsage
	missingDur := h.completedMissingDuration || (acpUsageHasActivity(e) && e.DurationMS <= 0)
	missingAPI := h.completedMissingAPIDuration || (e.OutputTokens > 0 && e.APIDurationMS <= 0)
	e.InputTokens += c.InputTokens
	e.OutputTokens += c.OutputTokens
	e.CacheReadTokens += c.CacheReadTokens
	e.CacheWriteTokens += c.CacheWriteTokens
	e.ReasoningTokens += c.ReasoningTokens
	e.CostUSD += c.CostUSD
	if missingDur {
		e.DurationMS = 0
	} else {
		e.DurationMS += c.DurationMS
	}
	if missingAPI {
		e.APIDurationMS = 0
	} else {
		e.APIDurationMS += c.APIDurationMS
	}
	return e
}

func (h *acpRunHandle) commitActivePromptUsage() {
	if acpUsageHasActivity(h.activePromptUsage) && h.activePromptUsage.DurationMS <= 0 {
		h.completedMissingDuration = true
	}
	if h.activePromptUsage.OutputTokens > 0 && h.activePromptUsage.APIDurationMS <= 0 {
		h.completedMissingAPIDuration = true
	}
	h.completedUsage = h.totalUsage()
	h.activePromptUsage = Event{}
}

// Both paths run on the JSON-RPC reader. Each AGY prompt starts a new counter.
func (h *acpRunHandle) update(e Event) {
	if h.segmented && e.Kind == EventUsage {
		h.activePromptUsage = e
		e = h.totalUsage()
	}
	h.emit(e)
}

func (h *acpRunHandle) observeResult(res *rpcResponse) {
	if res.Err != "" {
		if h.parser != nil {
			_ = h.parser.finishTurn(h.update)
		}
		return
	}
	if h.parser != nil {
		res.Err = h.parser.finishTurn(h.update)
	}
	emitACPPromptResultUsage(res.Result, h.resolvedModel, h.update)
	// AGY may report tokens only via usage_update before an empty result.
	if h.segmented {
		h.commitActivePromptUsage()
	}
}
