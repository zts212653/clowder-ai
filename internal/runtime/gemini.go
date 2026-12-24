package runtime

import (
	"context"
	"encoding/json"
	"strings"
)

// GeminiRunner invokes `gemini --output-format stream-json` with prompt on stdin.
// System prompt is prepended because Gemini CLI has no dedicated system-prompt flag.
type GeminiRunner struct {
	Binary string // defaults to "gemini"
}

type geminiStreamEnvelope struct {
	Type       string          `json:"type"`
	SessionID  string          `json:"session_id"`
	Model      string          `json:"model"`
	Role       string          `json:"role"`
	Content    string          `json:"content"`
	Delta      bool            `json:"delta"`
	ToolName   string          `json:"tool_name"`
	ToolID     string          `json:"tool_id"`
	Parameters json.RawMessage `json:"parameters"`
	Status     string          `json:"status"`
	Output     json.RawMessage `json:"output"`
	Stats      *struct {
		InputTokens  int   `json:"input_tokens"`
		OutputTokens int   `json:"output_tokens"`
		Cached       int   `json:"cached"`
		Thoughts     int   `json:"thoughts"`
		DurationMS   int64 `json:"duration_ms"`
	} `json:"stats"`
	Error *struct {
		Message string `json:"message"`
	} `json:"error"`
	Message string `json:"message"`
}

func (r *GeminiRunner) Run(ctx context.Context, req RunRequest) (RunHandle, error) {
	bin := r.Binary
	if bin == "" {
		bin = "gemini"
	}

	args := []string{"--output-format", "stream-json"}
	if req.Model != "" {
		args = append(args, "--model", req.Model)
	}
	if req.SessionID != "" {
		args = append(args, "--resume", req.SessionID)
	}

	fullPrompt := composePromptWithSystemAndImages(req.Prompt, req.SystemPrompt, req.SessionID == "", req.Attachments)

	env := sanitizeEnvForRequest(req)
	return runStreamingCLI(ctx, bin, args, req.Cwd, env, fullPrompt, nil, parseGeminiLine)
}

func parseGeminiLine(line []byte, emit func(Event)) {
	var env geminiStreamEnvelope
	if err := json.Unmarshal(line, &env); err != nil {
		return
	}
	switch env.Type {
	case "init":
		if env.SessionID != "" {
			emit(Event{Kind: EventSessionInit, SessionID: env.SessionID, Model: env.Model})
		}
	case "thought", "thinking":
		if env.Content != "" {
			emit(Event{Kind: EventThinkingDelta, Text: env.Content})
		}
	case "message":
		if env.Role == "assistant" && env.Content != "" {
			emit(Event{Kind: EventTextDelta, Text: env.Content})
		}
	case "tool_use":
		emit(Event{
			Kind:      EventToolUse,
			ToolUseID: env.ToolID,
			ToolName:  env.ToolName,
			ToolInput: compactJSONOrEmpty(env.Parameters),
		})
	case "tool_result":
		st := "ok"
		if env.Status == "error" || env.Status == "failed" {
			st = "error"
		}
		out, imgs := extractToolResultTextAndImages(env.Output)
		if out == "" && len(imgs) == 0 {
			out = compactJSONOrEmpty(env.Output)
		}
		emit(Event{
			Kind:       EventToolResult,
			ToolUseID:  env.ToolID,
			ToolName:   env.ToolName,
			ToolOutput: out,
			ToolStatus: st,
			ToolImages: imgs,
		})
	case "result":
		if env.Stats != nil && (env.Stats.InputTokens > 0 || env.Stats.OutputTokens > 0 || env.Stats.Cached > 0) {
			uncachedIn := env.Stats.InputTokens - env.Stats.Cached
			if uncachedIn < 0 {
				uncachedIn = env.Stats.InputTokens
			}
			emit(Event{
				Kind:            EventUsage,
				Model:           env.Model,
				InputTokens:     uncachedIn,
				OutputTokens:    env.Stats.OutputTokens,
				CacheReadTokens: env.Stats.Cached,
				ReasoningTokens: env.Stats.Thoughts,
				DurationMS:      env.Stats.DurationMS,
			})
		}
		if st := strings.ToLower(strings.TrimSpace(env.Status)); st == "error" || st == "failed" {
			emit(Event{Kind: EventError, Err: geminiErrorMessage(&env)})
		}
	case "error":
		emit(Event{Kind: EventError, Err: geminiErrorMessage(&env)})
	}
}

func geminiErrorMessage(env *geminiStreamEnvelope) string {
	if env.Error != nil && strings.TrimSpace(env.Error.Message) != "" {
		return strings.TrimSpace(env.Error.Message)
	}
	if strings.TrimSpace(env.Message) != "" {
		return strings.TrimSpace(env.Message)
	}
	return "gemini execution failed"
}
