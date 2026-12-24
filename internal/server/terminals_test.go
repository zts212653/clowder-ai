package server

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/coder/websocket"
	"github.com/meow-club/clowder-ai-air/internal/term"
)

func TestTerminalRESTAndWebSocketRoundTrip(t *testing.T) {
	t.Parallel()
	srv, _ := newTestSecurityServer(t)
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	// 1. Create terminal session
	dir := t.TempDir()
	body, _ := json.Marshal(term.CreateRequest{Cwd: dir, Cols: 90, Rows: 28})
	resp, err := http.Post(ts.URL+"/api/v1/terminals", "application/json", bytes.NewReader(body))
	if err != nil {
		t.Fatalf("post /api/v1/terminals: %v", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("expected 201, got %d", resp.StatusCode)
	}
	var created struct {
		Terminal term.SessionInfo `json:"terminal"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&created); err != nil {
		t.Fatalf("decode create resp: %v", err)
	}
	if created.Terminal.ID == "" || !created.Terminal.Alive {
		t.Fatalf("unexpected created terminal: %+v", created.Terminal)
	}

	// 2. Reject foreign Origin on WS endpoint
	badReq := httptest.NewRequest(http.MethodGet, "/api/v1/terminals/"+created.Terminal.ID+"/ws", nil)
	badReq.Host = "127.0.0.1:3030"
	badReq.RemoteAddr = "127.0.0.1:54321"
	badReq.Header.Set("Origin", "https://evil.example.com")
	badRec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(badRec, badReq)
	if badRec.Code != http.StatusForbidden {
		t.Fatalf("expected 403 for foreign origin terminal ws, got %d", badRec.Code)
	}

	// 3. Connect WebSocket and exchange real shell command
	ctx, cancel := context.WithTimeout(context.Background(), 8*time.Second)
	defer cancel()
	wsURL := "ws" + strings.TrimPrefix(ts.URL, "http") + "/api/v1/terminals/" + created.Terminal.ID + "/ws"
	conn, _, err := websocket.Dial(ctx, wsURL, nil)
	if err != nil {
		t.Fatalf("dial terminal ws: %v", err)
	}
	defer conn.Close(websocket.StatusNormalClosure, "")

	// First frame is meta JSON
	mt, metaRaw, err := conn.Read(ctx)
	if err != nil || mt != websocket.MessageText || !strings.Contains(string(metaRaw), created.Terminal.ID) {
		t.Fatalf("unexpected first frame: mt=%v err=%v raw=%q", mt, err, string(metaRaw))
	}

	// Send resize + echo command
	_ = conn.Write(ctx, websocket.MessageText, []byte(`{"type":"resize","cols":110,"rows":32}`))
	const marker = "CLOWDER_WS_TERM_42"
	if err := conn.Write(ctx, websocket.MessageBinary, []byte("echo "+marker+"\n")); err != nil {
		t.Fatalf("write input: %v", err)
	}

	var out bytes.Buffer
	for !strings.Contains(out.String(), marker) {
		mt, chunk, err := conn.Read(ctx)
		if err != nil {
			t.Fatalf("read ws: %v (so far=%q)", err, out.String())
		}
		if mt == websocket.MessageBinary {
			out.Write(chunk)
		}
	}

	// 4. Delete session cleanly
	delReq, _ := http.NewRequest(http.MethodDelete, ts.URL+"/api/v1/terminals/"+created.Terminal.ID, nil)
	delResp, err := http.DefaultClient.Do(delReq)
	if err != nil {
		t.Fatalf("delete terminal: %v", err)
	}
	delResp.Body.Close()
	if delResp.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 on delete, got %d", delResp.StatusCode)
	}
}
