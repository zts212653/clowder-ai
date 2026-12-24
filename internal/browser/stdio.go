package browser

import (
	"bufio"
	"bytes"
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/signal"
	"strings"
	"syscall"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/mcpstdio"
)

func newSessionID() string {
	var b [8]byte
	_, _ = rand.Read(b[:])
	return "stdio-" + hex.EncodeToString(b[:])
}

// ServeStdio bridges MCP JSON-RPC lines on stdin/stdout to the local Clowder server.
// When stdin reaches EOF or the process receives SIGINT/SIGTERM, it notifies the
// server to immediately reap all agent-owned Chrome tabs opened by this session.
func ServeStdio(in io.Reader, out io.Writer, baseURL string) error {
	base := strings.TrimRight(strings.TrimSpace(baseURL), "/")
	if base == "" {
		base = "http://127.0.0.1:3030"
	}
	sessionID := newSessionID()
	client := &http.Client{Timeout: 100 * time.Second}

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	// Layer 1 auto-reap: always release this session's browser tabs on exit.
	defer func() {
		rctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cancel()
		req, err := http.NewRequestWithContext(rctx, http.MethodDelete, base+"/api/v1/browser/sessions/"+sessionID, nil)
		if err != nil {
			return
		}
		resp, err := client.Do(req)
		if err == nil {
			_ = resp.Body.Close()
		}
	}()

	reader := bufio.NewReaderSize(in, 64*1024)
	for {
		select {
		case <-ctx.Done():
			return nil
		default:
		}
		line, err := reader.ReadBytes('\n')
		if len(bytes.TrimSpace(line)) > 0 {
			if writeErr := relayLine(ctx, client, base+"/api/v1/browser/mcp", sessionID, bytes.TrimSpace(line), out); writeErr != nil {
				return writeErr
			}
		}
		if err != nil {
			if err == io.EOF {
				return nil
			}
			return err
		}
	}
}

func relayLine(ctx context.Context, client *http.Client, endpoint, sessionID string, line []byte, out io.Writer) error {
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, bytes.NewReader(line))
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set(SessionHeader, sessionID)
	if id := os.Getenv("CLOWDER_AGENT_ID"); id != "" {
		req.Header.Set(agentHeader, id)
	}
	if id := strings.TrimSpace(os.Getenv("CLOWDER_TOPIC_ID")); id != "" {
		req.Header.Set(topicHeader, id)
	}

	resp, err := client.Do(req)
	if err != nil {
		// Return a valid JSON-RPC error if the request had an id so MCP clients fail gracefully.
		var rpc mcpstdio.RPCRequest
		if json.Unmarshal(line, &rpc) == nil && len(rpc.ID) > 0 && string(rpc.ID) != "null" {
			errResp := mcpstdio.Fail(rpc.ID, -32000, fmt.Sprintf("Cannot reach Clowder server (%s): %v", endpoint, err))
			b, _ := json.Marshal(errResp)
			_, werr := fmt.Fprintf(out, "%s\n", b)
			return werr
		}
		return nil
	}
	defer resp.Body.Close()

	if resp.StatusCode == http.StatusAccepted || resp.StatusCode == http.StatusNoContent {
		return nil
	}
	body, err := io.ReadAll(io.LimitReader(resp.Body, 32<<20))
	if err != nil {
		return err
	}
	body = bytes.TrimSpace(body)
	if len(body) == 0 {
		return nil
	}
	_, err = fmt.Fprintf(out, "%s\n", body)
	return err
}
