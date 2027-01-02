package browser

import (
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"net/http"
	"strings"

	"github.com/meow-club/clowder-ai-air/internal/mcpstdio"
)

type browserAgentKey struct{}
type browserTopicKey struct{}

const (
	agentHeader = "X-Clowder-Agent-Id"
	topicHeader = "X-Clowder-Topic-Id"
	// SessionHeader identifies an agent session so tabs stay isolated and can be reaped cleanly.
	SessionHeader = "X-Clowder-Browser-Session"
)

const mcpServerInstructions = `Clowder Browser supports the embedded Clowder browser and Chrome/Edge extensions. Use browser_tabs actions browsers and use to select a browser.
Guidelines:
- Start with browser_tabs (action: "new", url: ...) or browser_navigate. Tabs you open live in an isolated "Clowder" tab group behind the user's tabs and are automatically closed when your session ends or goes idle.
- Keep front=false. Use browser_tabs list to locate an embedded user tab only when the user explicitly identified it. Never infer permission from a matching URL or operate a paused tab. External user tabs are copied with shared login cookies. Never close user tabs.
- browser_snapshot returns a compact accessibility tree with short refs like e12. Pass ref to browser_click, browser_type, browser_select, etc. For canvas or non-accessible targets, browser_click also accepts viewport x/y coordinates (and button: "right" for context menus).
- Screenshot coordinates apply only to the latest screenshot. Never retry an unconfirmed submission automatically.
- Most actions automatically return incremental page changes (+ / -) since your last snapshot; call browser_snapshot whenever you want the full tree again.
- Ask the user before submitting irreversible actions (payments, posts, deletes) or when a page requires CAPTCHA/2FA.`

func toolSchema(name, title, desc string, readOnly bool, props map[string]any, required ...string) map[string]any {
	props["tab"] = map[string]any{
		"type":        "string",
		"description": "Optional tab id (e.g. t123 from browser_tabs). Defaults to this session's active tab.",
	}
	schema := map[string]any{
		"type":       "object",
		"properties": props,
	}
	if len(required) > 0 {
		schema["required"] = required
	}
	return map[string]any{
		"name":        name,
		"title":       title,
		"description": desc,
		"inputSchema": schema,
		"annotations": map[string]any{
			"readOnlyHint":  readOnly,
			"openWorldHint": true,
		},
	}
}

// Tools returns the MCP tool schemas exposed by Clowder Browser.
func Tools() []map[string]any {
	str := func(d string) map[string]any { return map[string]any{"type": "string", "description": d} }
	boolean := func(d string) map[string]any { return map[string]any{"type": "boolean", "description": d} }
	num := func(d string) map[string]any { return map[string]any{"type": "number", "description": d} }
	enum := func(d string, vals ...string) map[string]any {
		return map[string]any{"type": "string", "enum": vals, "description": d}
	}
	strs := func(d string) map[string]any {
		return map[string]any{"type": "array", "items": map[string]any{"type": "string"}, "description": d}
	}
	refArg := func(d string) map[string]any { return str(d + " (a ref from snapshot, e.g. e12)") }

	return []map[string]any{
		toolSchema("browser_tabs", "Tabs", "List open tabs, open a new agent tab, select a tab, close an agent tab, or switch connected browsers.", false, map[string]any{
			"action":  enum("list (default), new, select, close, browsers, or use", "list", "new", "select", "close", "browsers", "use"),
			"url":     str("URL to open when action is new"),
			"front":   boolean("Show the newly opened tab in foreground (default false)"),
			"browser": str("Browser id (embedded/b1) or name (Clowder/Chrome/Edge) when action is use"),
		}),
		toolSchema("browser_navigate", "Navigate", "Navigate to a URL, or go back, forward, or reload.", false, map[string]any{
			"url": str("Target URL (https:// added if scheme omitted)"),
			"go":  enum("Navigate history instead of url", "back", "forward", "reload"),
		}),
		toolSchema("browser_snapshot", "Snapshot", "Read the current page as an accessibility tree with short element refs (e12).", true, map[string]any{
			"interactive": boolean("Only return interactive controls and headings"),
			"ref":         refArg("Scope snapshot to this element subtree"),
			"maxChars":    num("Maximum characters to return (default 60000)"),
		}),
		toolSchema("browser_click", "Click", "Click an element by ref, or click at viewport coordinates (x, y) for canvas or non-accessible targets.", false, map[string]any{
			"ref":        refArg("Element to click (provide either ref or both x and y)"),
			"x":          num("Viewport X coordinate in CSS pixels (required with y when ref is omitted)"),
			"y":          num("Viewport Y coordinate in CSS pixels (required with x when ref is omitted)"),
			"double":     boolean("Double-click"),
			"button":     enum("Mouse button", "left", "right", "middle"),
			"modifiers":  strs("Modifier keys held while clicking (Alt, Control, Meta, Shift)"),
			"screenshot": boolean("Include a viewport screenshot after clicking"),
		}),
		toolSchema("browser_type", "Type", "Type text into an input or contenteditable element.", false, map[string]any{
			"ref":        refArg("Input element"),
			"text":       str("Text to type"),
			"clear":      boolean("Clear existing text before typing (default true)"),
			"submit":     boolean("Press Enter after typing"),
			"slowly":     boolean("Type one character at a time for autocomplete widgets"),
			"screenshot": boolean("Include a viewport screenshot after typing"),
		}, "ref", "text"),
		toolSchema("browser_press", "Press Key", "Press a key or chord (Enter, Escape, Tab, ArrowDown, Control+a, Meta+k).", false, map[string]any{
			"key": str("Key or chord name"),
			"ref": refArg("Optional element to focus first"),
		}, "key"),
		toolSchema("browser_hover", "Hover", "Move the mouse over an element to reveal menus or tooltips.", false, map[string]any{
			"ref": refArg("Element to hover"),
		}, "ref"),
		toolSchema("browser_select", "Select Option", "Select option(s) in a native <select> element by value or label.", false, map[string]any{
			"ref":    refArg("Select element"),
			"values": strs("Option values or labels to select"),
		}, "ref", "values"),
		toolSchema("browser_scroll", "Scroll", "Scroll the page or an element, or bring a ref into view.", false, map[string]any{
			"direction": enum("Scroll direction", "down", "up", "left", "right"),
			"amount":    num("Pixels to scroll (default 560)"),
			"ref":       refArg("Scroll inside this element or scroll it into view"),
		}),
		toolSchema("browser_upload", "Upload Files", "Attach local files to a file input element.", false, map[string]any{
			"ref":   refArg("File input element"),
			"paths": strs("Absolute local file paths"),
		}, "ref", "paths"),
		toolSchema("browser_wait", "Wait", "Wait for text to appear/disappear, URL to match, or a fixed duration.", true, map[string]any{
			"text":     str("Wait until page text includes this string"),
			"textGone": str("Wait until page text no longer includes this string"),
			"url":      str("Wait until URL includes this substring"),
			"seconds":  num("Fixed seconds to sleep (max 60)"),
			"timeout":  num("Timeout in seconds (default 10, max 60)"),
		}),
		toolSchema("browser_screenshot", "Screenshot", "Capture a screenshot of the viewport, full page, or one element.", true, map[string]any{
			"ref":      refArg("Capture only this element"),
			"fullPage": boolean("Capture the entire scrollable page"),
			"png":      boolean("Return PNG instead of JPEG"),
			"width":    num("Temporary CSS viewport width for this screenshot"),
			"height":   num("Temporary CSS viewport height for this screenshot"),
			"scale":    num("Device scale factor (e.g. 2)"),
			"mobile":   boolean("Emulate mobile viewport for this screenshot"),
		}),
		toolSchema("browser_evaluate", "Evaluate JS", "Run JavaScript in the page and return the JSON result.", false, map[string]any{
			"script": str("JS expression or function, e.g. () => document.title"),
			"ref":    refArg("Optional element passed as argument to the function"),
		}, "script"),
		toolSchema("browser_text", "Page Text", "Read visible text of the page without the accessibility tree.", true, map[string]any{
			"maxChars": num("Maximum characters to return (default 40000)"),
		}),
		toolSchema("browser_console", "Console", "Read recent console logs, uncaught errors, and failed network requests.", true, map[string]any{
			"level": enum("Filter level", "all", "errors", "network"),
			"limit": num("Maximum entries (default 50)"),
		}),
		toolSchema("browser_dialog", "Dialog", "Accept or dismiss an alert/confirm/prompt dialog.", false, map[string]any{
			"accept":     boolean("Accept (default true) or dismiss"),
			"promptText": str("Text to enter for prompt dialogs"),
		}),
	}
}

// ServeMCP handles Streamable HTTP MCP JSON-RPC requests at POST /api/v1/browser/mcp.
func (r *Relay) ServeMCP(w http.ResponseWriter, req *http.Request) {
	mcpstdio.ServeHTTP(w, req, mcpstdio.HTTPServerOptions{
		ServiceName:  "browser MCP",
		MaxBodyBytes: 16 << 20,
		Dispatch: func(ctx context.Context, httpReq *http.Request, rpc mcpstdio.RPCRequest) mcpstdio.RPCResponse {
			sessionID := resolveMCPSessionID(httpReq)
			switch rpc.Method {
			case "initialize":
				w.Header().Set("Mcp-Session-Id", sessionID)
				return mcpstdio.OK(rpc.ID, map[string]any{
					"protocolVersion": mcpstdio.NegotiateProtocolVersion(rpc.Params),
					"capabilities":    map[string]any{"tools": map[string]any{}},
					"serverInfo":      map[string]any{"name": "clowder-browser", "version": ExtensionVersion()},
					"instructions":    mcpServerInstructions,
				})
			case "ping":
				return mcpstdio.OK(rpc.ID, map[string]any{})
			case "tools/list":
				return mcpstdio.OK(rpc.ID, map[string]any{"tools": Tools()})
			case "tools/call":
				ctx = context.WithValue(ctx, browserAgentKey{}, httpReq.Header.Get(agentHeader))
				ctx = context.WithValue(ctx, browserTopicKey{}, strings.TrimSpace(httpReq.Header.Get(topicHeader)))
				return r.serveMCPToolCall(ctx, sessionID, rpc)
			default:
				return mcpstdio.Fail(rpc.ID, -32601, fmt.Sprintf("method not found: %s", rpc.Method))
			}
		},
	})
}

func resolveMCPSessionID(req *http.Request) string {
	sessionID := strings.TrimSpace(req.Header.Get(SessionHeader))
	if sessionID == "" {
		sessionID = strings.TrimSpace(req.Header.Get("Mcp-Session-Id"))
	}
	if sessionID == "" {
		sessionID = "http-" + rand.Text()
	}
	return sessionID
}

func (r *Relay) serveMCPToolCall(ctx context.Context, sessionID string, rpc mcpstdio.RPCRequest) mcpstdio.RPCResponse {
	var params struct {
		Name      string         `json:"name"`
		Arguments map[string]any `json:"arguments"`
	}
	if err := json.Unmarshal(rpc.Params, &params); err != nil || params.Name == "" {
		return mcpstdio.Fail(rpc.ID, -32602, "invalid tools/call params")
	}
	raw, err := r.Call(ctx, sessionID, params.Name, params.Arguments)
	if err != nil {
		return mcpstdio.OK(rpc.ID, mcpstdio.ToolError(err.Error()))
	}
	return mcpstdio.OK(rpc.ID, map[string]any{"content": formatMCPContent(raw)})
}

func formatMCPContent(raw json.RawMessage) []map[string]any {
	var parsed extToolResult
	if json.Unmarshal(raw, &parsed) != nil {
		return []map[string]any{{"type": "text", "text": string(raw)}}
	}

	var blocks []map[string]any
	var sb strings.Builder
	if parsed.TabID > 0 && (parsed.Title != "" || parsed.URL != "") {
		sb.WriteString(fmt.Sprintf("[Tab t%d] %s — %s\n", parsed.TabID, parsed.Title, parsed.URL))
	}
	if len(parsed.Dialog) > 0 {
		sb.WriteString(fmt.Sprintf("[Dialog open] %v: %v (call browser_dialog to handle)\n", parsed.Dialog["type"], parsed.Dialog["message"]))
	}
	if parsed.Text != "" {
		sb.WriteString(parsed.Text)
		if !strings.HasSuffix(parsed.Text, "\n") {
			sb.WriteByte('\n')
		}
	}
	if parsed.Snapshot != "" {
		sb.WriteString(parsed.Snapshot)
	}
	if txt := strings.TrimSpace(sb.String()); txt != "" {
		blocks = append(blocks, map[string]any{"type": "text", "text": txt})
	}
	if parsed.Image != nil && parsed.Image.Data != "" {
		mime := parsed.Image.MimeType
		if mime == "" {
			mime = "image/jpeg"
		}
		blocks = append(blocks, map[string]any{
			"type":     "image",
			"data":     parsed.Image.Data,
			"mimeType": mime,
		})
	}
	if len(blocks) == 0 {
		blocks = append(blocks, map[string]any{"type": "text", "text": "ok"})
	}
	return blocks
}

func validateClickArgs(args map[string]any) error {
	ref, _ := args["ref"].(string)
	ref = strings.TrimSpace(ref)
	rawX, hasX := args["x"]
	rawY, hasY := args["y"]
	hasCoords := (hasX && rawX != nil) || (hasY && rawY != nil)
	if ref != "" && hasCoords {
		return errors.New("BAD_ARGS: provide either ref or x/y coordinates, not both")
	}
	if ref == "" {
		x, okX := parseCoord(rawX)
		y, okY := parseCoord(rawY)
		if !hasX || !hasY || !okX || !okY || x < 0 || y < 0 {
			return errors.New("BAD_ARGS: provide either ref or non-negative viewport coordinates x and y")
		}
	}
	if btn, ok := args["button"].(string); ok && btn != "" {
		switch btn {
		case "left", "right", "middle":
		default:
			return fmt.Errorf("BAD_ARGS: invalid button %q (expected left, right, or middle)", btn)
		}
	}
	return nil
}

func parseCoord(v any) (float64, bool) {
	switch n := v.(type) {
	case float64:
		return n, !math.IsNaN(n) && !math.IsInf(n, 0)
	case int:
		return float64(n), true
	case int64:
		return float64(n), true
	case json.Number:
		f, err := n.Float64()
		return f, err == nil && !math.IsNaN(f) && !math.IsInf(f, 0)
	default:
		return 0, false
	}
}
