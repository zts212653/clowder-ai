package mcpstdio

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestServeHTTPSecurityAndDispatch(t *testing.T) {
	t.Parallel()
	dispatched := 0
	opts := HTTPServerOptions{
		ServiceName:    "test MCP",
		MaxBodyBytes:   128,
		StrictJSONRPC:  true,
		JSONHTTPErrors: true,
		Dispatch: func(_ context.Context, _ *http.Request, req RPCRequest) RPCResponse {
			dispatched++
			if req.Method == "ping" {
				return OK(req.ID, map[string]any{"pong": true})
			}
			return Fail(req.ID, -32601, "method not found")
		},
	}

	t.Run("rejects non-loopback remote addr", func(t *testing.T) {
		req := httptest.NewRequest(http.MethodPost, "/mcp", strings.NewReader(`{"jsonrpc":"2.0","id":1,"method":"ping"}`))
		req.RemoteAddr = "192.168.1.5:12345"
		rec := httptest.NewRecorder()
		ServeHTTP(rec, req, opts)
		if rec.Code != http.StatusForbidden {
			t.Fatalf("expected 403, got %d", rec.Code)
		}
	})

	t.Run("rejects non-empty Origin header including multi-value with empty first entry", func(t *testing.T) {
		req := httptest.NewRequest(http.MethodPost, "/mcp", strings.NewReader(`{"jsonrpc":"2.0","id":1,"method":"ping"}`))
		req.RemoteAddr = "127.0.0.1:12345"
		req.Header["Origin"] = []string{"", "https://evil.example"}
		rec := httptest.NewRecorder()
		ServeHTTP(rec, req, opts)
		if rec.Code != http.StatusForbidden {
			t.Fatalf("expected 403 for multi-value Origin header, got %d", rec.Code)
		}
	})

	t.Run("rejects oversized body without dispatching", func(t *testing.T) {
		before := dispatched
		prefix := `{"jsonrpc":"2.0","id":1,"method":"ping"}`
		padded := prefix + strings.Repeat(" ", 128-len(prefix)) + "!"
		req := httptest.NewRequest(http.MethodPost, "/mcp", strings.NewReader(padded))
		req.RemoteAddr = "127.0.0.1:12345"
		rec := httptest.NewRecorder()
		ServeHTTP(rec, req, opts)
		if rec.Code != http.StatusRequestEntityTooLarge {
			t.Fatalf("expected 413 for oversized body, got %d (%s)", rec.Code, rec.Body.String())
		}
		if dispatched != before {
			t.Fatalf("expected oversized request not to dispatch, got %d calls", dispatched-before)
		}
	})

	t.Run("rejects non-POST method", func(t *testing.T) {
		req := httptest.NewRequest(http.MethodGet, "/mcp", nil)
		req.RemoteAddr = "[::1]:12345"
		rec := httptest.NewRecorder()
		ServeHTTP(rec, req, opts)
		if rec.Code != http.StatusMethodNotAllowed {
			t.Fatalf("expected 405, got %d", rec.Code)
		}
	})

	t.Run("accepts notification with 202", func(t *testing.T) {
		req := httptest.NewRequest(http.MethodPost, "/mcp", strings.NewReader(`{"jsonrpc":"2.0","method":"notifications/initialized"}`))
		req.RemoteAddr = "127.0.0.1:12345"
		rec := httptest.NewRecorder()
		ServeHTTP(rec, req, opts)
		if rec.Code != http.StatusAccepted {
			t.Fatalf("expected 202, got %d", rec.Code)
		}
	})

	t.Run("dispatches valid request", func(t *testing.T) {
		req := httptest.NewRequest(http.MethodPost, "/mcp", strings.NewReader(`{"jsonrpc":"2.0","id":7,"method":"ping"}`))
		req.RemoteAddr = "127.0.0.1:12345"
		rec := httptest.NewRecorder()
		ServeHTTP(rec, req, opts)
		if rec.Code != http.StatusOK {
			t.Fatalf("expected 200, got %d", rec.Code)
		}
		var resp RPCResponse
		if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
			t.Fatalf("decode response: %v", err)
		}
		if resp.Error != nil || string(resp.ID) != "7" {
			t.Fatalf("unexpected rpc response: %+v", resp)
		}
	})

	t.Run("rejects invalid jsonrpc and preserves request id on non-string method in strict mode", func(t *testing.T) {
		for _, body := range []string{
			`{"jsonrpc":"1.0","id":42,"method":"ping"}`,
			`{"jsonrpc":"2.0","id":42,"method":123}`,
		} {
			req := httptest.NewRequest(http.MethodPost, "/mcp", strings.NewReader(body))
			req.RemoteAddr = "127.0.0.1:12345"
			rec := httptest.NewRecorder()
			ServeHTTP(rec, req, opts)
			if rec.Code != http.StatusOK {
				t.Fatalf("expected 200 JSON-RPC error for %s, got %d", body, rec.Code)
			}
			var resp RPCResponse
			if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
				t.Fatalf("decode response: %v", err)
			}
			if resp.Error == nil || resp.Error.Code != -32600 || string(resp.ID) != "42" {
				t.Fatalf("expected -32600 with id=42 for %s, got %+v", body, resp)
			}
		}
	})
}
