package server

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"mime/multipart"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/meow-club/clowder-ai-air/internal/accounts"
	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/procutil"
	"github.com/meow-club/clowder-ai-air/internal/relay"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

type loopbackOnlyTransport struct{}

func (loopbackOnlyTransport) RoundTrip(req *http.Request) (*http.Response, error) {
	host := req.URL.Hostname()
	if strings.EqualFold(host, "localhost") {
		return http.DefaultTransport.RoundTrip(req)
	}
	if ip := net.ParseIP(host); ip != nil && ip.IsLoopback() {
		return http.DefaultTransport.RoundTrip(req)
	}
	return nil, fmt.Errorf("outbound network disabled in unit tests: %s %s", req.Method, req.URL.Host)
}

var offlineTestHTTPClient = &http.Client{Transport: loopbackOnlyTransport{}}

func newTestAccountsManager(vaultPath string) *accounts.Manager {
	mgr := accounts.NewManager(vaultPath)
	mgr.SetHTTPClient(offlineTestHTTPClient)
	return mgr
}

var test1x1PNG = []byte{
	0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
	0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
	0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
	0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4, 0x89,
	0x00, 0x00, 0x00, 0x0a, 0x49, 0x44, 0x41, 0x54,
	0x78, 0x9c, 0x63, 0x00, 0x01, 0x00, 0x00, 0x05, 0x00, 0x01,
	0x0d, 0x0a, 0x2d, 0xb4,
	0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82,
}

func newTestServer(t testing.TB, agents ...store.Agent) (*Server, *store.Store, *engine.Engine, string) {
	t.Helper()
	srv, st, eng, _, dbPath := newMockTestServer(t, agents...)
	return srv, st, eng, dbPath
}

func newMockTestServer(t testing.TB, agents ...store.Agent) (*Server, *store.Store, *engine.Engine, *runtime.MockRunner, string) {
	t.Helper()
	dbPath := filepath.Join(t.TempDir(), "clowder.db")
	st, err := store.OpenTest(dbPath)
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	t.Cleanup(func() { _ = st.Close() })
	for _, a := range agents {
		if _, err := st.CreateAgent(context.Background(), a); err != nil {
			t.Fatalf("create agent %s: %v", a.ID, err)
		}
	}
	mock := runtime.NewMockRunner()
	reg := runtime.NewDefaultRegistry()
	reg.Register("mock", mock)
	eng := engine.New(st, reg)
	srv := New(st, eng, reg)
	// Keep unit tests isolated from host PATH CLI probes unless explicitly opted in.
	// Return a non-empty mock skeleton so cold-cache waiters observe a warm probe once.
	srv.harnessState.detectFn = func(context.Context) []runtime.DetectedHarness {
		return []runtime.DetectedHarness{{ID: "mock", Installed: true}}
	}
	if srv.quotas != nil {
		srv.quotas.SetHTTPClient(offlineTestHTTPClient)
	}
	// Cleanup runs in reverse order: stop server producers, drain turns, then close SQLite.
	t.Cleanup(eng.Wait)
	t.Cleanup(func() { _ = srv.Close() })
	return srv, st, eng, mock, dbPath
}

func withHeader(k, v string) func(*http.Request)  { return func(r *http.Request) { r.Header.Set(k, v) } }
func withActor(actor string) func(*http.Request)  { return withHeader("X-Clowder-Actor", actor) }
func withRemoteAddr(a string) func(*http.Request) { return func(r *http.Request) { r.RemoteAddr = a } }
func withLocal(r *http.Request) {
	r.RemoteAddr = "127.0.0.1:12345"
	r.Host = "127.0.0.1:3030"
}
func withRemoteTunnel(r *http.Request) {
	*r = *r.WithContext(relay.WithRemoteTunnel(r.Context()))
}

func mustDecodeJSON(t testing.TB, data []byte, dst any) {
	t.Helper()
	if err := json.Unmarshal(data, dst); err != nil {
		t.Fatalf("decode json: %v (body=%s)", err, string(data))
	}
}

func mustJSON(t testing.TB, rec *httptest.ResponseRecorder, want int, dst any) {
	t.Helper()
	if rec.Code != want {
		t.Fatalf("status=%d want=%d body=%s", rec.Code, want, rec.Body.String())
	}
	if dst != nil {
		mustDecodeJSON(t, rec.Body.Bytes(), dst)
	}
}

func doReq(t testing.TB, h http.Handler, method, target string, body any, opts ...func(*http.Request)) *httptest.ResponseRecorder {
	t.Helper()
	var r io.Reader
	var isJSON bool
	switch v := body.(type) {
	case nil:
	case io.Reader:
		r = v
	case string:
		s := strings.TrimSpace(v)
		r, isJSON = strings.NewReader(v), strings.HasPrefix(s, "{") || strings.HasPrefix(s, "[")
	case []byte:
		s := bytes.TrimSpace(v)
		r, isJSON = bytes.NewReader(v), len(s) > 0 && (s[0] == '{' || s[0] == '[')
	default:
		b, err := json.Marshal(v)
		if err != nil {
			t.Fatalf("marshal body: %v", err)
		}
		r, isJSON = bytes.NewReader(b), true
	}
	req := httptest.NewRequest(method, target, r)
	if isJSON {
		req.Header.Set("Content-Type", "application/json")
	}
	for _, opt := range opts {
		opt(req)
	}
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	return rec
}

func doJSON(t testing.TB, h http.Handler, method, target string, body any, want int, dst any, opts ...func(*http.Request)) *httptest.ResponseRecorder {
	t.Helper()
	rec := doReq(t, h, method, target, body, opts...)
	if rec.Code != want {
		t.Fatalf("%s %s: status=%d want=%d body=%s", method, target, rec.Code, want, rec.Body.String())
	}
	if dst != nil {
		mustDecodeJSON(t, rec.Body.Bytes(), dst)
	}
	return rec
}

func getJSON(t testing.TB, h http.Handler, target string, dst any, opts ...func(*http.Request)) *httptest.ResponseRecorder {
	t.Helper()
	return doJSON(t, h, http.MethodGet, target, nil, http.StatusOK, dst, opts...)
}
func postJSON(t testing.TB, h http.Handler, target string, body any, want int, dst any, opts ...func(*http.Request)) *httptest.ResponseRecorder {
	t.Helper()
	return doJSON(t, h, http.MethodPost, target, body, want, dst, opts...)
}
func patchJSON(t testing.TB, h http.Handler, target string, body any, dst any, opts ...func(*http.Request)) *httptest.ResponseRecorder {
	t.Helper()
	return doJSON(t, h, http.MethodPatch, target, body, http.StatusOK, dst, opts...)
}
func putJSON(t testing.TB, h http.Handler, target string, body any, dst any, opts ...func(*http.Request)) *httptest.ResponseRecorder {
	t.Helper()
	return doJSON(t, h, http.MethodPut, target, body, http.StatusOK, dst, opts...)
}
func delReq(t testing.TB, h http.Handler, target string, want int, opts ...func(*http.Request)) *httptest.ResponseRecorder {
	t.Helper()
	return doJSON(t, h, http.MethodDelete, target, nil, want, nil, opts...)
}

type multipartFile struct {
	field string
	name  string
	data  []byte
}

func postMultipart(t testing.TB, h http.Handler, target string, fields map[string]string, files []multipartFile, opts ...func(*http.Request)) *httptest.ResponseRecorder {
	t.Helper()
	var buf bytes.Buffer
	mw := multipart.NewWriter(&buf)
	for k, v := range fields {
		if err := mw.WriteField(k, v); err != nil {
			t.Fatalf("write multipart field %s: %v", k, err)
		}
	}
	for _, f := range files {
		field := f.field
		if field == "" {
			field = "file"
		}
		fw, err := mw.CreateFormFile(field, f.name)
		if err != nil {
			t.Fatalf("create multipart file %s: %v", f.name, err)
		}
		if _, err := fw.Write(f.data); err != nil {
			t.Fatalf("write multipart file %s: %v", f.name, err)
		}
	}
	if err := mw.Close(); err != nil {
		t.Fatalf("close multipart writer: %v", err)
	}
	reqOpts := append([]func(*http.Request){withHeader("Content-Type", mw.FormDataContentType())}, opts...)
	return doReq(t, h, http.MethodPost, target, &buf, reqOpts...)
}

func assertJSONErrorNoPathLeak(t *testing.T, label string, raw []byte, forbidden ...string) {
	t.Helper()
	var errBody struct {
		Error string `json:"error"`
	}
	mustDecodeJSON(t, raw, &errBody)
	rawStr := string(raw)
	for _, p := range forbidden {
		if strings.Contains(errBody.Error, p) || strings.Contains(rawStr, p) {
			t.Fatalf("%s leaked host path %q: %s", label, p, rawStr)
		}
	}
}

func createSizedFile(t testing.TB, path string, size int64) {
	t.Helper()
	f, err := os.Create(path)
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	if err := f.Truncate(size); err != nil {
		t.Fatal(err)
	}
}

func skipIfWindowsSymlinkPrivilegeErr(t *testing.T, err error) {
	t.Helper()
	if err != nil && procutil.IsWindowsSymlinkPrivilegeErr(err) {
		t.Skipf("skipping Windows symlink test without SeCreateSymbolicLinkPrivilege: %v", err)
	}
}
