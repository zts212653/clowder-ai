package runtime

import (
	"encoding/json"
	"strings"
	"testing"
)

func TestExtractToolResultTextAndImages(t *testing.T) {
	t.Parallel()
	t.Run("anthropic image block without leaking base64", func(t *testing.T) {
		raw := json.RawMessage(`[{"type":"image","source":{"type":"base64","media_type":"image/png","data":"iVBORw0KGgo="}}]`)
		text, imgs := extractToolResultTextAndImages(raw)
		if text != "" {
			t.Fatalf("expected empty text for image-only result, got %q", text)
		}
		if len(imgs) != 1 || imgs[0].MimeType != "image/png" || imgs[0].Data != "iVBORw0KGgo=" {
			t.Fatalf("unexpected images: %+v", imgs)
		}
	})

	t.Run("mcp mixed text and screenshot image", func(t *testing.T) {
		raw := json.RawMessage(`{"content":[{"type":"text","text":"Captured https://example.com"},{"type":"image","data":"/9j/4AAQ","mimeType":"image/jpeg"}]}`)
		text, imgs := extractToolResultTextAndImages(raw)
		if text != "Captured https://example.com" {
			t.Fatalf("unexpected text: %q", text)
		}
		if len(imgs) != 1 || imgs[0].MimeType != "image/jpeg" || imgs[0].Data != "/9j/4AAQ" {
			t.Fatalf("unexpected images: %+v", imgs)
		}
	})

	t.Run("acp content wrapper and openai image_url and resource blob", func(t *testing.T) {
		raw := json.RawMessage(`[
			{"type":"content","content":{"type":"image","data":"AAAA","mimeType":"image/webp"}},
			{"type":"image_url","image_url":{"url":"data:image/png;base64,BBBB"}},
			{"type":"resource","resource":{"uri":"file:///tmp/shot.png","mimeType":"image/png","blob":"CCCC"}}
		]`)
		text, imgs := extractToolResultTextAndImages(raw)
		if text != "" {
			t.Fatalf("expected empty text, got %q", text)
		}
		if len(imgs) != 3 {
			t.Fatalf("expected 3 images, got %d: %+v", len(imgs), imgs)
		}
		if imgs[0].MimeType != "image/webp" || imgs[0].Data != "AAAA" {
			t.Fatalf("bad img[0]: %+v", imgs[0])
		}
		if imgs[1].MimeType != "image/png" || imgs[1].Data != "BBBB" {
			t.Fatalf("bad img[1]: %+v", imgs[1])
		}
		if imgs[2].MimeType != "image/png" || imgs[2].Data != "CCCC" || imgs[2].Name != "shot.png" {
			t.Fatalf("bad img[2]: %+v", imgs[2])
		}
	})

	t.Run("non-image data uri ignored and cap enforced", func(t *testing.T) {
		if _, ok := parseDataURIImage("data:text/plain;base64,aGVsbG8="); ok {
			t.Fatalf("non-image data URI should not parse as image")
		}
		items := make([]map[string]any, 25)
		for i := range items {
			items[i] = map[string]any{"type": "image", "data": "AAAA", "mimeType": "image/png"}
		}
		raw, _ := json.Marshal(items)
		_, imgs := extractToolResultTextAndImages(raw)
		if len(imgs) != maxToolImagesPerResult {
			t.Fatalf("expected cap %d, got %d", maxToolImagesPerResult, len(imgs))
		}
	})
}

func TestRuntimeParsersExtractToolImages(t *testing.T) {
	t.Parallel()
	t.Run("claude read image and mcp screenshot", func(t *testing.T) {
		var events []Event
		p := &claudeStreamParser{}
		lines := []string{
			`{"type":"assistant","message":{"id":"m1","content":[{"type":"tool_use","id":"tu-1","name":"Read","input":{"file_path":"ui.png"}}]}}`,
			`{"type":"user","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"tu-1","content":[{"type":"image","source":{"type":"base64","media_type":"image/png","data":"iVBORw0KGgo="}}],"is_error":false}]}}`,
			`{"type":"assistant","message":{"id":"m2","content":[{"type":"tool_use","id":"tu-2","name":"mcp__clowder-browser__browser_screenshot","input":{"fullPage":false}}]}}`,
			`{"type":"user","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"tu-2","content":[{"type":"text","text":"page: Home"},{"type":"image","data":"/9j/4AAQ","mimeType":"image/jpeg"}],"is_error":false}]}}`,
		}
		for _, l := range lines {
			p.HandleLine([]byte(l), func(e Event) { events = append(events, e) })
		}
		if len(events) != 4 {
			t.Fatalf("expected 4 events, got %d: %+v", len(events), events)
		}
		if events[1].Kind != EventToolResult || events[1].ToolOutput != "" || len(events[1].ToolImages) != 1 || events[1].ToolImages[0].Data != "iVBORw0KGgo=" {
			t.Fatalf("unexpected claude Read image result: %+v", events[1])
		}
		if events[3].Kind != EventToolResult || events[3].ToolOutput != "page: Home" || len(events[3].ToolImages) != 1 || events[3].ToolImages[0].MimeType != "image/jpeg" {
			t.Fatalf("unexpected claude MCP screenshot result: %+v", events[3])
		}
	})

	t.Run("codex imageView and mcpToolCall screenshot", func(t *testing.T) {
		var events []Event
		p := &codexAppServerParser{}
		p.HandleNotification("item/started", json.RawMessage(`{"item":{"id":"iv-1","type":"imageView","path":"/tmp/mock.png"}}`), func(e Event) {
			events = append(events, e)
		})
		p.HandleNotification("item/completed", json.RawMessage(`{"item":{"id":"iv-1","type":"imageView","path":"/tmp/mock.png"}}`), func(e Event) {
			events = append(events, e)
		})
		p.HandleNotification("item/started", json.RawMessage(`{"item":{"id":"mcp-1","type":"mcpToolCall","server":"clowder-browser","tool":"browser_screenshot","arguments":{"format":"png"}}}`), func(e Event) {
			events = append(events, e)
		})
		p.HandleNotification("item/completed", json.RawMessage(`{"item":{"id":"mcp-1","type":"mcpToolCall","server":"clowder-browser","tool":"browser_screenshot","status":"completed","result":{"content":[{"type":"text","text":"tab 1"},{"type":"image","data":"iVBORw0KGgo=","mimeType":"image/png"}]}}}`), func(e Event) {
			events = append(events, e)
		})
		if len(events) != 4 {
			t.Fatalf("expected 4 codex events, got %d: %+v", len(events), events)
		}
		if events[0].Kind != EventToolUse || events[0].ToolName != "view_image" || !strings.Contains(events[0].ToolInput, "/tmp/mock.png") {
			t.Fatalf("unexpected codex imageView start: %+v", events[0])
		}
		if events[1].Kind != EventToolResult || len(events[1].ToolImages) != 1 || events[1].ToolImages[0].Path != "/tmp/mock.png" {
			t.Fatalf("unexpected codex imageView result: %+v", events[1])
		}
		if events[2].Kind != EventToolUse || events[2].ToolName != "clowder-browser:browser_screenshot" {
			t.Fatalf("unexpected codex mcpToolCall start: %+v", events[2])
		}
		if events[3].Kind != EventToolResult || events[3].ToolOutput != "tab 1" || len(events[3].ToolImages) != 1 || events[3].ToolImages[0].MimeType != "image/png" {
			t.Fatalf("unexpected codex mcpToolCall result: %+v", events[3])
		}
	})

	t.Run("acp tool_call_update image extraction", func(t *testing.T) {
		var events []Event
		p := &acpEventParser{defaultModel: "test-model", emittedTools: map[string]string{}}
		p.HandleUpdate(json.RawMessage(`{"sessionId":"s1","update":{"sessionUpdate":"tool_call","toolCallId":"c1","title":"browser_screenshot","rawInput":{"format":"png"}}}`), "s1", func(e Event) {
			events = append(events, e)
		})
		p.HandleUpdate(json.RawMessage(`{"sessionId":"s1","update":{"sessionUpdate":"tool_call_update","toolCallId":"c1","status":"completed","content":[{"type":"content","content":{"type":"image","data":"AAAA","mimeType":"image/png"}}]}}`), "s1", func(e Event) {
			events = append(events, e)
		})
		if len(events) != 2 || events[1].Kind != EventToolResult || len(events[1].ToolImages) != 1 || events[1].ToolImages[0].Data != "AAAA" {
			t.Fatalf("unexpected acp tool_call_update result: %+v", events)
		}

		// ACP read tool with localized/custom title ("File assets/app-icon-1024.png") + kind:"read" + rawInput Path.
		var readEvents []Event
		p2 := &acpEventParser{defaultModel: "test-model"}
		p2.HandleUpdate(json.RawMessage(`{"sessionId":"s1","update":{"sessionUpdate":"tool_call","toolCallId":"r1","kind":"read","title":"File assets/app-icon-1024.png","rawInput":{"Path":"/repo/assets/app-icon-1024.png"}}}`), "s1", func(e Event) {
			readEvents = append(readEvents, e)
		})
		p2.HandleUpdate(json.RawMessage(`{"sessionId":"s1","update":{"sessionUpdate":"tool_call_update","toolCallId":"r1","status":"completed","content":[{"type":"content","content":{"type":"text","text":"Showing binary file of type image/png"}}]}}`), "s1", func(e Event) {
			readEvents = append(readEvents, e)
		})
		if len(readEvents) != 2 || readEvents[1].Kind != EventToolResult || len(readEvents[1].ToolImages) != 1 || readEvents[1].ToolImages[0].Path != "/repo/assets/app-icon-1024.png" {
			t.Fatalf("unexpected acp read image path result: %+v", readEvents)
		}
	})

	t.Run("acp agent_message_chunk image extraction", func(t *testing.T) {
		var events []Event
		p := &acpEventParser{defaultModel: "test-model"}
		frames := []string{
			`{"sessionId":"s1","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"⚠ 注意："}}}`,
			`{"sessionId":"s1","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"image","data":"AAAA","mimeType":"image/png"}}}`,
			`{"sessionId":"s1","update":{"sessionUpdate":"agent_message_chunk","content":[{"type":"text","text":"画好了"},{"type":"image","data":"BBBB","mimeType":"image/jpeg"}]}}`,
			`{"sessionId":"s1","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"resource","resource":{"uri":"file:///tmp/out.webp","mimeType":"image/webp","blob":"CCCC"}}}}`,
			`{"sessionId":"s1","update":{"sessionUpdate":"agent_message_chunk","content":"data:image/png;base64,DDDD"}}`,
		}
		for _, f := range frames {
			p.HandleUpdate(json.RawMessage(f), "s1", func(e Event) { events = append(events, e) })
		}
		if len(events) != 6 || events[0].Kind != EventTextDelta || events[0].Text != "⚠ 注意：" || events[2].Kind != EventTextDelta || events[2].Text != "画好了" {
			t.Fatalf("unexpected text order: %+v", events)
		}
		for i, want := range []ToolImage{
			{MimeType: "image/png", Data: "AAAA"},
			{MimeType: "image/jpeg", Data: "BBBB"},
			{MimeType: "image/webp", Data: "CCCC", Name: "out.webp"},
			{MimeType: "image/png", Data: "DDDD"},
		} {
			ev := events[[]int{1, 3, 4, 5}[i]]
			if ev.Kind != EventToolResult || !ev.ReplyImage || ev.ToolStatus != "ok" || ev.ToolUseID == "" || len(ev.ToolImages) != 1 || ev.ToolImages[0] != want {
				t.Errorf("image %d: got %+v, want %+v", i, ev, want)
			}
		}
	})

	t.Run("pi tool_execution_end image extraction", func(t *testing.T) {
		var events []Event
		p := &piEventParser{}
		p.HandleEvent([]byte(`{"type":"tool_execution_end","toolCallId":"p1","toolName":"read","result":{"content":[{"type":"image","data":"BBBB","mimeType":"image/png"}]}}`), func(e Event) {
			events = append(events, e)
		})
		if len(events) != 1 || events[0].Kind != EventToolResult || events[0].ToolOutput != "" || len(events[0].ToolImages) != 1 || events[0].ToolImages[0].Data != "BBBB" {
			t.Fatalf("unexpected pi tool_execution_end: %+v", events)
		}
	})

	t.Run("gemini tool_use parameters and tool_result image", func(t *testing.T) {
		var events []Event
		parseGeminiLine([]byte(`{"type":"tool_use","tool_id":"g1","tool_name":"read_file","parameters":{"path":"shot.png"}}`), func(e Event) {
			events = append(events, e)
		})
		parseGeminiLine([]byte(`{"type":"tool_result","tool_id":"g1","tool_name":"read_file","status":"success","output":[{"type":"image","data":"CCCC","mimeType":"image/png"}]}`), func(e Event) {
			events = append(events, e)
		})
		if len(events) != 2 || !strings.Contains(events[0].ToolInput, "shot.png") || len(events[1].ToolImages) != 1 || events[1].ToolImages[0].Data != "CCCC" {
			t.Fatalf("unexpected gemini events: %+v", events)
		}
	})
}
