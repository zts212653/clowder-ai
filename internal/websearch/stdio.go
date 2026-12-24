package websearch

import (
	"io"
	"strings"

	"github.com/meow-club/clowder-ai-air/internal/mcpstdio"
)

// ServeStdio bridges MCP JSON-RPC messages over stdin/stdout to the local
// Clowder server's /api/v1/web-search/mcp endpoint.
func ServeStdio(in io.Reader, out io.Writer, baseURL string) error {
	base := strings.TrimRight(strings.TrimSpace(baseURL), "/")
	if base == "" {
		base = "http://127.0.0.1:3030"
	}
	return mcpstdio.Serve(in, out, base+"/api/v1/web-search/mcp", nil)
}
