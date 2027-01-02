package server

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"go/ast"
	"go/parser"
	"go/token"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"

	"github.com/meow-club/clowder-ai-air/internal/applog"
	"github.com/meow-club/clowder-ai-air/internal/companion"
	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/friends"
	"github.com/meow-club/clowder-ai-air/internal/library"
	"github.com/meow-club/clowder-ai-air/internal/relay"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

// TestServerNoRawRequestBodyJSONDecode enforces via Go AST that production files
// in internal/server never bypass decodeJSON / decodeOptionalJSON / decodeJSONWithLimit
// with raw json.NewDecoder(r.Body) or unbounded io.ReadAll(r.Body).
func TestServerNoRawRequestBodyJSONDecode(t *testing.T) {
	t.Parallel()
	entries, err := os.ReadDir(".")
	if err != nil {
		t.Fatalf("read server dir: %v", err)
	}
	fset := token.NewFileSet()
	for _, entry := range entries {
		name := entry.Name()
		if entry.IsDir() || !strings.HasSuffix(name, ".go") || strings.HasSuffix(name, "_test.go") {
			continue
		}
		file, err := parser.ParseFile(fset, name, nil, 0)
		if err != nil {
			t.Fatalf("parse %s: %v", name, err)
		}
		for _, decl := range file.Decls {
			fn, ok := decl.(*ast.FuncDecl)
			if !ok || fn.Body == nil {
				continue
			}
			// decodeJSONWithOptions is the sole sanctioned JSON body decoding chokepoint.
			if name == "respond.go" && fn.Name.Name == "decodeJSONWithOptions" {
				continue
			}
			ast.Inspect(fn.Body, func(n ast.Node) bool {
				call, ok := n.(*ast.CallExpr)
				if !ok {
					return true
				}
				sel, ok := call.Fun.(*ast.SelectorExpr)
				if !ok {
					return true
				}
				pkg, ok := sel.X.(*ast.Ident)
				if !ok {
					return true
				}
				pos := fset.Position(call.Pos())
				if pkg.Name == "json" && sel.Sel.Name == "NewDecoder" && len(call.Args) == 1 && exprReferencesBody(call.Args[0]) {
					t.Errorf("%s:%d (%s): raw json.NewDecoder on request Body is forbidden; use decodeJSON / decodeOptionalJSON / decodeJSONWithLimit", pos.Filename, pos.Line, fn.Name.Name)
				}
				if pkg.Name == "io" && sel.Sel.Name == "ReadAll" && len(call.Args) == 1 && isDirectBodySelector(call.Args[0]) {
					t.Errorf("%s:%d (%s): unbounded io.ReadAll(r.Body) is forbidden; wrap with http.MaxBytesReader or io.LimitReader", pos.Filename, pos.Line, fn.Name.Name)
				}
				return true
			})
		}
	}
}

func isDirectBodySelector(expr ast.Expr) bool {
	sel, ok := expr.(*ast.SelectorExpr)
	return ok && sel.Sel.Name == "Body"
}

func exprReferencesBody(expr ast.Expr) bool {
	found := false
	ast.Inspect(expr, func(n ast.Node) bool {
		if found {
			return false
		}
		if sel, ok := n.(*ast.SelectorExpr); ok && sel.Sel.Name == "Body" {
			found = true
			return false
		}
		return true
	})
	return found
}

// oversizedJSONReader streams a syntactically valid JSON object of arbitrary size
// (`{"name":"n","title":"xxxx..."}`) without allocating the full payload in memory.
type oversizedJSONReader struct {
	prefix    []byte
	suffix    []byte
	fillTotal int64
	pos       int64
	bytesRead atomic.Int64
}

func newOversizedJSONReader(totalBytes int64) *oversizedJSONReader {
	prefix := []byte(`{"name":"n","title":"`)
	suffix := []byte(`"}`)
	fill := totalBytes - int64(len(prefix)+len(suffix))
	if fill < 0 {
		fill = 0
	}
	return &oversizedJSONReader{
		prefix:    prefix,
		suffix:    suffix,
		fillTotal: fill,
	}
}

func (r *oversizedJSONReader) totalLen() int64 {
	return int64(len(r.prefix)) + r.fillTotal + int64(len(r.suffix))
}

func (r *oversizedJSONReader) Read(p []byte) (int, error) {
	if len(p) == 0 {
		return 0, nil
	}
	total := r.totalLen()
	if r.pos >= total {
		return 0, io.EOF
	}
	written := 0
	for written < len(p) && r.pos < total {
		prefixEnd := int64(len(r.prefix))
		fillEnd := prefixEnd + r.fillTotal
		switch {
		case r.pos < prefixEnd:
			n := copy(p[written:], r.prefix[r.pos:])
			written += n
			r.pos += int64(n)
		case r.pos < fillEnd:
			rem := fillEnd - r.pos
			chunk := len(p) - written
			if int64(chunk) > rem {
				chunk = int(rem)
			}
			for i := 0; i < chunk; i++ {
				p[written+i] = 'x'
			}
			written += chunk
			r.pos += int64(chunk)
		default:
			off := r.pos - fillEnd
			n := copy(p[written:], r.suffix[off:])
			written += n
			r.pos += int64(n)
		}
	}
	r.bytesRead.Add(int64(written))
	return written, nil
}

func TestDecodeJSONWithLimitBoundary(t *testing.T) {
	t.Parallel()
	type payload struct {
		Title string `json:"title"`
	}

	exactBody := `{"title":"123456"}` // 18 bytes
	var dst payload
	reqExact := httptest.NewRequest(http.MethodPost, "/", strings.NewReader(exactBody))
	if err := decodeJSONWithLimit(reqExact, &dst, int64(len(exactBody))); err != nil {
		t.Fatalf("expected exact-limit body to succeed, got %v", err)
	}
	if dst.Title != "123456" {
		t.Fatalf("unexpected decoded title %q", dst.Title)
	}

	// 1 byte over limit -> *http.MaxBytesError
	overBody := exactBody + " "
	reqOver := httptest.NewRequest(http.MethodPost, "/", strings.NewReader(overBody))
	reqOver.ContentLength = -1 // exercise streaming MaxBytesReader path
	var dst2 payload
	err := decodeJSONWithLimit(reqOver, &dst2, int64(len(exactBody)))
	var maxErr *http.MaxBytesError
	if !errors.As(err, &maxErr) {
		t.Fatalf("expected *http.MaxBytesError for limit+1 body, got %T (%v)", err, err)
	}
	if maxErr.Limit != int64(len(exactBody)) {
		t.Fatalf("expected limit %d, got %d", len(exactBody), maxErr.Limit)
	}

	// Known ContentLength over limit -> fast-path *http.MaxBytesError without reading body
	stream := newOversizedJSONReader(32 << 20)
	reqCL := httptest.NewRequest(http.MethodPost, "/", stream)
	reqCL.ContentLength = 32 << 20
	var dst3 payload
	err = decodeJSONWithLimit(reqCL, &dst3, defaultJSONBodyLimitBytes)
	if !errors.As(err, &maxErr) {
		t.Fatalf("expected *http.MaxBytesError for oversized ContentLength, got %T (%v)", err, err)
	}
	if got := stream.bytesRead.Load(); got != 0 {
		t.Fatalf("expected zero bytes read on ContentLength fast-path, read %d", got)
	}

	// Malformed JSON still returns non-MaxBytesError (HTTP 400)
	reqBad := httptest.NewRequest(http.MethodPost, "/", strings.NewReader(`{"title":`))
	err = decodeJSONWithLimit(reqBad, &dst3, defaultJSONBodyLimitBytes)
	if err == nil {
		t.Fatalf("expected syntax error for malformed JSON")
	}
	if _, ok := isRequestBodyTooLarge(err); ok {
		t.Fatalf("malformed small JSON must not be classified as too large: %v", err)
	}
}

type countedJSONBody struct {
	io.ReadCloser
	n int64
}

func (b *countedJSONBody) Read(p []byte) (int, error) {
	n, err := b.ReadCloser.Read(p)
	b.n += int64(n)
	return n, err
}

func TestJSONBodyLimitReturns413AcrossWriteEndpoints(t *testing.T) {
	t.Parallel()
	tmp := t.TempDir()
	dbPath := filepath.Join(tmp, "clowder.db")
	st, err := store.OpenTest(dbPath)
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	defer st.Close()

	reg := runtime.NewDefaultRegistry()
	eng := engine.New(st, reg)

	srv := New(st, eng, reg)
	defer srv.Close()

	libMgr := library.NewManager(filepath.Join(tmp, "library"))
	srv.SetLibraryManager(libMgr)

	compMgr := companion.NewManager(filepath.Join(tmp, "companion"), st, eng, reg)
	srv.SetCompanionManager(compMgr)

	relayMgr, err := relay.NewManager(filepath.Join(tmp, "relay.json"), srv.Handler(), "test-1.0")
	if err != nil {
		t.Fatalf("new relay manager: %v", err)
	}
	defer relayMgr.Close()
	srv.SetRelayManager(relayMgr)

	frMgr, err := friends.NewManager(filepath.Join(tmp, "friends.json"), relayMgr, st.ListAgents)
	if err != nil {
		t.Fatalf("new friends manager: %v", err)
	}
	defer frMgr.Close()
	srv.SetFriendsManager(frMgr)

	tp, err := st.CreateTopic(context.Background(), store.Topic{Title: "body limit test"}, nil)
	if err != nil {
		t.Fatalf("create topic: %v", err)
	}

	handler := srv.Handler()

	const oversizedBytes int64 = 32 << 20 // 32 MiB virtual stream

	cases := []struct {
		name     string
		method   string
		path     string
		limit    int64
		streamed bool
		liveTCP  bool
	}{
		{"companion config", http.MethodPatch, "/api/v1/companion/config", defaultJSONBodyLimitBytes, true, true},
		{"companion memories", http.MethodPost, "/api/v1/companion/memories", defaultJSONBodyLimitBytes, true, false},
		{"companion loops", http.MethodPost, "/api/v1/companion/loops", defaultJSONBodyLimitBytes, false, false},
		{"usage settings", http.MethodPut, "/api/v1/usage/settings", defaultJSONBodyLimitBytes, true, false},
		{"web-search config", http.MethodPut, "/api/v1/web-search/config", defaultJSONBodyLimitBytes, true, false},
		{"web-search direct", http.MethodPost, "/api/v1/web-search/search", defaultJSONBodyLimitBytes, false, false},
		{"friends profile", http.MethodPatch, "/api/v1/friends/profile", defaultJSONBodyLimitBytes, true, false},
		{"user profile", http.MethodPut, "/api/v1/user-profile", defaultJSONBodyLimitBytes, true, false},
		{"library mcp router", http.MethodPut, "/api/v1/library/mcp/router", defaultJSONBodyLimitBytes, true, false},
		{"library instruction set", http.MethodPost, "/api/v1/library/instructions/sets", largeJSONBodyLimitBytes, true, false},
		{"topics create", http.MethodPost, "/api/v1/topics", defaultJSONBodyLimitBytes, false, false},
		{"topics auto-pin", http.MethodPut, "/api/v1/topics/auto-pin", defaultJSONBodyLimitBytes, false, false},
		{"memory config", http.MethodPut, "/api/v1/memory/config", defaultJSONBodyLimitBytes, true, false},
		{"memory items", http.MethodPost, "/api/v1/memory/items", defaultJSONBodyLimitBytes, false, false},
		{"ingress sources", http.MethodPost, "/api/v1/ingress/sources", defaultJSONBodyLimitBytes, false, false},
		{"browser config", http.MethodPut, "/api/v1/browser/config", defaultJSONBodyLimitBytes, false, false},
		{"relay config", http.MethodPut, "/api/v1/relay/config", defaultJSONBodyLimitBytes, false, false},
		{"work rename", http.MethodPatch, "/api/v1/works/w1", defaultJSONBodyLimitBytes, false, false},
		{"agents sync-detected", http.MethodPost, "/api/v1/agents/sync-detected", 64 << 10, true, false},
		{"storage scan", http.MethodPost, "/api/v1/storage/scan", 64 << 10, true, false},
		{"topic messages", http.MethodPost, "/api/v1/topics/" + tp.ID + "/messages", largeJSONBodyLimitBytes, true, true},
	}

	assert413 := func(t *testing.T, method, path string, limit int64, status int, bodyBytes []byte, readBytes int64, name string) {
		t.Helper()
		if status != http.StatusRequestEntityTooLarge {
			t.Fatalf("expected 413 for %s %s, got %d (body=%s)", method, path, status, string(bodyBytes))
		}
		// MaxBytesReader probes one extra byte to detect overflow.
		if readBytes > limit+1 {
			t.Fatalf("handler read %d bytes, want <= %d", readBytes, limit+1)
		}
		if name == "topic messages" {
			var parsed map[string]any
			if err := json.Unmarshal(bodyBytes, &parsed); err != nil {
				t.Fatalf("expected JSON body on message 413, got %q", string(bodyBytes))
			}
			if saved, ok := parsed["messageSaved"].(bool); !ok || saved {
				t.Fatalf("expected messageSaved=false in 413 response, got %v", parsed)
			}
		}
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if !tc.liveTCP {
				rec := httptest.NewRecorder()
				reader := newOversizedJSONReader(oversizedBytes)
				req := httptest.NewRequest(tc.method, "http://127.0.0.1"+tc.path, reader)
				req.RemoteAddr = "127.0.0.1:1234"
				req.Header.Set("Content-Type", "application/json")
				if tc.streamed {
					req.ContentLength = -1
				} else {
					req.ContentLength = oversizedBytes
				}
				body := &countedJSONBody{ReadCloser: req.Body}
				req.Body = body
				handler.ServeHTTP(rec, req)
				assert413(t, tc.method, tc.path, tc.limit, rec.Code, rec.Body.Bytes(), body.n, tc.name)
				return
			}

			// Representative live TCP cases verify real http.Server + MaxBytesReader early abort.
			reads := make(chan int64, 1)
			ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				body := &countedJSONBody{ReadCloser: r.Body}
				r.Body = body
				handler.ServeHTTP(w, r)
				reads <- body.n
			}))
			defer ts.Close()
			reader := newOversizedJSONReader(oversizedBytes)
			req, err := http.NewRequest(tc.method, ts.URL+tc.path, reader)
			if err != nil {
				t.Fatalf("new request: %v", err)
			}
			req.Header.Set("Content-Type", "application/json")
			req.ContentLength = -1

			resp, err := http.DefaultClient.Do(req)
			if got := reader.bytesRead.Load(); got >= oversizedBytes/2 {
				t.Errorf("client consumed %d of %d bytes before rejection", got, oversizedBytes)
			}
			if err != nil {
				// Early server disconnect while client is still streaming 32 MiB: verify via ResponseRecorder.
				rec := httptest.NewRecorder()
				fallbackReader := newOversizedJSONReader(oversizedBytes)
				fallbackReq := httptest.NewRequest(tc.method, "http://127.0.0.1"+tc.path, fallbackReader)
				fallbackReq.RemoteAddr = "127.0.0.1:1234"
				fallbackReq.Header.Set("Content-Type", "application/json")
				fallbackReq.ContentLength = -1
				handler.ServeHTTP(rec, fallbackReq)
				assert413(t, tc.method, tc.path, tc.limit, rec.Code, rec.Body.Bytes(), fallbackReader.bytesRead.Load(), tc.name)
				return
			}
			defer resp.Body.Close()
			bodyBytes, _ := io.ReadAll(resp.Body)
			assert413(t, tc.method, tc.path, tc.limit, resp.StatusCode, bodyBytes, <-reads, tc.name)
		})
	}

	// Verify large legitimate instruction set (1.5 MiB > 1 MiB default, < 4 MiB large limit) still succeeds.
	t.Run("large legitimate instruction set allowed up to 4MiB", func(t *testing.T) {
		ts := httptest.NewServer(handler)
		defer ts.Close()
		largeText := strings.Repeat("a", 1500*1024)
		payload, _ := json.Marshal(map[string]any{
			"name": "large-instr",
			"text": largeText,
		})
		resp, err := http.Post(ts.URL+"/api/v1/library/instructions/sets", "application/json", bytes.NewReader(payload))
		if err != nil {
			t.Fatalf("post large instruction set: %v", err)
		}
		defer resp.Body.Close()
		if resp.StatusCode != http.StatusCreated {
			body, _ := io.ReadAll(resp.Body)
			t.Fatalf("expected 201 for 1.5MiB instruction set, got %d: %s", resp.StatusCode, string(body))
		}
	})
}

func TestHTTPLogMiddlewareLogsWarnOn413(t *testing.T) {
	t.Parallel()
	var (
		mu  sync.Mutex
		buf strings.Builder
	)
	restore := applog.AddOutputTapForTest(func(line string) {
		mu.Lock()
		buf.WriteString(line)
		buf.WriteByte('\n')
		mu.Unlock()
	})
	defer restore()

	mux := http.NewServeMux()
	mux.HandleFunc("PATCH /api/v1/companion/config", func(w http.ResponseWriter, r *http.Request) {
		var in map[string]any
		if err := decodeJSON(r, &in); err != nil {
			writeErr(w, http.StatusBadRequest, err)
			return
		}
		writeJSON(w, http.StatusOK, map[string]bool{"ok": true})
	})

	h := httpLogMiddleware(mux)
	oversized := newOversizedJSONReader(defaultJSONBodyLimitBytes + 2048)
	req := httptest.NewRequest(http.MethodPatch, "/api/v1/companion/config", oversized)
	req.ContentLength = -1
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)

	if rec.Code != http.StatusRequestEntityTooLarge {
		t.Fatalf("expected 413, got %d (body=%s)", rec.Code, rec.Body.String())
	}
	if got := oversized.bytesRead.Load(); got > defaultJSONBodyLimitBytes+64*1024 {
		t.Fatalf("expected reader stopped near limit, read %d bytes", got)
	}
	mu.Lock()
	logged := buf.String()
	mu.Unlock()
	if !strings.Contains(logged, "WRN [http] request.too_large method=PATCH path=/api/v1/companion/config status=413") {
		t.Fatalf("expected 413 warn log, got: %s", logged)
	}
}
