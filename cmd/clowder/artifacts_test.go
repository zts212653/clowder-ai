package main

import (
	"bytes"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestArtifactsBridge(t *testing.T) {
	t.Setenv("CLOWDER_TOPIC_ID", "topic")
	t.Setenv("CLOWDER_AGENT_ID", "agent")
	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/api/v1/artifacts/mcp" || r.Header.Get("X-Clowder-Topic-Id") != "topic" || r.Header.Get("X-Clowder-Agent-Id") != "agent" {
			t.Error("missing bridge context")
		}
		io.WriteString(w, `{"jsonrpc":"2.0","id":1,"result":{}}`)
	}))
	defer ts.Close()
	var out bytes.Buffer
	if err := runMCPCLI([]string{"artifacts", "--api", ts.URL}, "", strings.NewReader(`{"jsonrpc":"2.0","id":1,"method":"ping"}`), &out); err != nil || !strings.Contains(out.String(), "result") {
		t.Fatal(err, out.String())
	}
	if err := runMCPCLI([]string{"artifacts", "--api", "https://example.com"}, "", strings.NewReader(""), io.Discard); err == nil {
		t.Fatal("accepted remote endpoint")
	}
}
