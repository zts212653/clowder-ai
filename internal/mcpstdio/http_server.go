package mcpstdio

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"strings"
)

const (
	DefaultProtocolVersion = "2025-03-26"
	defaultMaxHTTPBody     = 4 << 20
)

// RPCRequest represents a single JSON-RPC 2.0 request envelope over HTTP.
type RPCRequest struct {
	JSONRPC string          `json:"jsonrpc"`
	ID      json.RawMessage `json:"id,omitempty"`
	Method  string          `json:"method"`
	Params  json.RawMessage `json:"params,omitempty"`
}

// RPCResponse represents a single JSON-RPC 2.0 response envelope over HTTP.
type RPCResponse struct {
	JSONRPC string          `json:"jsonrpc"`
	ID      json.RawMessage `json:"id,omitempty"`
	Result  any             `json:"result,omitempty"`
	Error   *RPCError       `json:"error,omitempty"`
}

// RPCError represents a JSON-RPC 2.0 error payload.
type RPCError struct {
	Code    int    `json:"code"`
	Message string `json:"message"`
}

// HTTPServerOptions configures the shared loopback JSON-RPC Streamable HTTP transport.
type HTTPServerOptions struct {
	ServiceName    string
	MaxBodyBytes   int64
	StrictJSONRPC  bool
	JSONHTTPErrors bool
	Dispatch       func(ctx context.Context, r *http.Request, req RPCRequest) RPCResponse
}

// IsLoopbackAddr reports whether remoteAddr resolves to a loopback IP literal.
func IsLoopbackAddr(remoteAddr string) bool {
	host, _, err := net.SplitHostPort(remoteAddr)
	if err != nil {
		host = remoteAddr
	}
	ip := net.ParseIP(strings.Trim(host, "[]"))
	return ip != nil && ip.IsLoopback()
}

func hasNonEmptyHeader(h http.Header, name string) bool {
	for _, v := range h.Values(name) {
		if strings.TrimSpace(v) != "" {
			return true
		}
	}
	return false
}

// OK builds a JSON-RPC 2.0 success response.
func OK(id json.RawMessage, result any) RPCResponse {
	return RPCResponse{JSONRPC: "2.0", ID: id, Result: result}
}

// Fail builds a JSON-RPC 2.0 error response.
func Fail(id json.RawMessage, code int, msg string) RPCResponse {
	return RPCResponse{JSONRPC: "2.0", ID: id, Error: &RPCError{Code: code, Message: msg}}
}

// ToolText builds an MCP text tool result payload.
func ToolText(text string) map[string]any {
	return map[string]any{
		"content": []map[string]any{{"type": "text", "text": text}},
	}
}

// ToolError builds an MCP error text tool result payload.
func ToolError(msg string) map[string]any {
	return map[string]any{
		"isError": true,
		"content": []map[string]any{{"type": "text", "text": msg}},
	}
}

// NegotiateProtocolVersion returns the client's MCP protocolVersion when supported,
// falling back to DefaultProtocolVersion.
func NegotiateProtocolVersion(params json.RawMessage) string {
	var p struct {
		ProtocolVersion string `json:"protocolVersion"`
	}
	_ = json.Unmarshal(params, &p)
	switch ver := strings.TrimSpace(p.ProtocolVersion); ver {
	case "2025-06-18", "2025-03-26", "2024-11-05", "2024-10-07":
		return ver
	default:
		return DefaultProtocolVersion
	}
}

// WriteJSON writes a JSON payload with UTF-8 content type and HTTP status code.
func WriteJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}

func writeHTTPError(w http.ResponseWriter, status int, msg string, asJSON bool) {
	if asJSON {
		WriteJSON(w, status, map[string]string{"error": msg})
		return
	}
	http.Error(w, msg, status)
}

// ServeHTTP enforces loopback-only + Origin-free security checks, enforces the request
// body size limit, parses the JSON-RPC envelope, acknowledges notifications with
// 202 Accepted, and dispatches requests.
func ServeHTTP(w http.ResponseWriter, r *http.Request, opts HTTPServerOptions) {
	serviceName := strings.TrimSpace(opts.ServiceName)
	if serviceName == "" {
		serviceName = "MCP"
	}
	if !IsLoopbackAddr(r.RemoteAddr) || hasNonEmptyHeader(r.Header, "Origin") {
		writeHTTPError(w, http.StatusForbidden, serviceName+" only accepts local loopback requests without Origin", opts.JSONHTTPErrors)
		return
	}
	if r.Method != http.MethodPost {
		writeHTTPError(w, http.StatusMethodNotAllowed, "method not allowed", opts.JSONHTTPErrors)
		return
	}

	maxBody := opts.MaxBodyBytes
	if maxBody <= 0 {
		maxBody = defaultMaxHTTPBody
	}
	body, err := io.ReadAll(http.MaxBytesReader(w, r.Body, maxBody))
	if err != nil {
		var maxErr *http.MaxBytesError
		if errors.As(err, &maxErr) {
			writeHTTPError(w, http.StatusRequestEntityTooLarge, "request body too large", opts.JSONHTTPErrors)
			return
		}
		WriteJSON(w, http.StatusOK, Fail(json.RawMessage("null"), -32700, "read error"))
		return
	}
	if opts.StrictJSONRPC && !json.Valid(bytes.TrimSpace(body)) {
		WriteJSON(w, http.StatusOK, Fail(json.RawMessage("null"), -32700, "parse error"))
		return
	}

	var req RPCRequest
	if err := json.Unmarshal(body, &req); err != nil {
		if opts.StrictJSONRPC {
			id := bytes.TrimSpace(req.ID)
			if len(id) == 0 {
				id = json.RawMessage("null")
			}
			WriteJSON(w, http.StatusOK, Fail(id, -32600, "invalid request"))
		} else {
			WriteJSON(w, http.StatusOK, Fail(nil, -32700, "parse error"))
		}
		return
	}
	if opts.StrictJSONRPC && (req.JSONRPC != "2.0" || req.Method == "") {
		id := bytes.TrimSpace(req.ID)
		if len(id) == 0 {
			id = json.RawMessage("null")
		}
		WriteJSON(w, http.StatusOK, Fail(id, -32600, "invalid request"))
		return
	}

	id := bytes.TrimSpace(req.ID)
	noID := len(id) == 0 || bytes.Equal(id, []byte("null"))
	if (opts.StrictJSONRPC && (strings.HasPrefix(req.Method, "notifications/") || noID)) ||
		(!opts.StrictJSONRPC && noID && strings.HasPrefix(req.Method, "notifications/")) {
		w.WriteHeader(http.StatusAccepted)
		return
	}

	req.Params = bytes.TrimSpace(req.Params)
	if len(req.Params) == 0 {
		req.Params = json.RawMessage("{}")
	}
	WriteJSON(w, http.StatusOK, opts.Dispatch(r.Context(), r, req))
}
