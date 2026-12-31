// SPDX-License-Identifier: MIT
package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"encoding/base64"
	"encoding/json/v2"
	"encoding/pem"
	"errors"
	"io"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

const initial = `{"v":1,"project":"访客簿","topic":"离线","phase":"ready","messages":[],"source":"","proof":""}`
const written = `{"v":1,"project":"访客簿","topic":"离线","phase":"written","messages":[{"role":"user","text":"写"},{"role":"agent","text":"已写"}],"source":"sample","proof":""}`
const done = `{"v":1,"project":"访客簿","topic":"离线","phase":"done","messages":[],"source":"sample","proof":"checked"}`

func testDir(t *testing.T) string {
	t.Helper()
	dir := t.TempDir()
	if err := os.Chmod(dir, 0700); err != nil {
		t.Fatal(err)
	}
	return dir
}

func readPair(t *testing.T, dir string) pairing {
	t.Helper()
	path := filepath.Join(dir, pairName)
	var bundle pairing
	deadline := time.Now().Add(4 * time.Second)
	for {
		b, err := os.ReadFile(path)
		if errors.Is(err, os.ErrNotExist) && time.Now().Before(deadline) {
			time.Sleep(5 * time.Millisecond)
			continue
		}
		if err != nil || len(b) > 8192 || json.Unmarshal(b, &bundle, json.RejectUnknownMembers(true)) != nil || bundle.Version != 1 {
			t.Fatal("missing, oversized or invalid pairing document")
		}
		st, err := os.Lstat(path)
		if err != nil || !st.Mode().IsRegular() || !private(st, 0600) {
			t.Fatal("pairing file type or mode")
		}
		checkToken(t, bundle.Ticket)
		return bundle
	}
}

func checkToken(t *testing.T, value string) {
	t.Helper()
	b, err := base64.RawURLEncoding.Strict().DecodeString(value)
	if len(value) != 43 || err != nil || len(b) != 32 {
		t.Fatal("invalid token format")
	}
}

type lab struct {
	dir, host string
	bundle    pairing
	client    *http.Client
	parent    *io.PipeWriter
	out       bytes.Buffer
	cancel    context.CancelFunc
	exit      chan error
	listener  net.Listener
}

func startLab(t *testing.T) *lab {
	t.Helper()
	return startLabWithOutput(t, nil)
}

func startLabWithOutput(t *testing.T, output io.Writer) *lab {
	return startLabWithFrame(t, initial, output)
}

func startLabWithFrame(t *testing.T, first string, output io.Writer) *lab {
	t.Helper()
	ctx, cancel := context.WithCancel(t.Context())
	reader, writer := io.Pipe()
	h := &lab{dir: testDir(t), parent: writer, cancel: cancel, exit: make(chan error, 1)}
	if output == nil {
		output = &h.out
	}
	listening := make(chan net.Listener, 1)
	go func() {
		defer reader.Close()
		defer close(h.exit)
		h.exit <- run(ctx, h.dir, reader, output, func() (net.Listener, error) {
			l, err := net.Listen("tcp4", "127.0.0.1:0")
			if err == nil {
				listening <- l
			}
			return l, err
		})
	}()
	t.Cleanup(func() {
		cancel()
		writer.Close()
		if h.client != nil {
			h.client.CloseIdleConnections()
		}
		select {
		case <-h.exit:
		case <-time.After(5 * time.Second):
			t.Error("server failed to exit")
		}
	})
	h.send(t, first)
	select {
	case l := <-listening:
		h.host = l.Addr().String()
		h.listener = l
	case err := <-h.exit:
		t.Fatalf("failed before bind: %v", err)
	case <-time.After(4 * time.Second):
		t.Fatal("no listener")
	}
	h.bundle = readPair(t, h.dir)
	h.client = trustedClient(t, h.bundle)
	return h
}

func trustedClient(t *testing.T, bundle pairing) *http.Client {
	t.Helper()
	block, rest := pem.Decode([]byte(bundle.CA))
	if block == nil || len(rest) != 0 || block.Type != "CERTIFICATE" {
		t.Fatal("expected a single CA")
	}
	ca, err := x509.ParseCertificate(block.Bytes)
	if err != nil || !ca.IsCA || ca.CheckSignatureFrom(ca) != nil || !ca.MaxPathLenZero {
		t.Fatal("invalid self-signed CA")
	}
	roots := x509.NewCertPool()
	roots.AddCert(ca)
	cfg := &tls.Config{
		RootCAs: roots, MinVersion: tls.VersionTLS12,
		VerifyConnection: func(cs tls.ConnectionState) error {
			leaf := cs.PeerCertificates[0]
			digest := sha256.Sum256(leaf.RawSubjectPublicKeyInfo)
			if len(cs.VerifiedChains) != 1 || leaf.IsCA || len(leaf.IPAddresses) != 1 ||
				!leaf.IPAddresses[0].Equal(net.IPv4(127, 0, 0, 1)) || len(leaf.DNSNames) != 0 ||
				len(bundle.Pin) != 44 || base64.StdEncoding.EncodeToString(digest[:]) != bundle.Pin {
				return errors.New("unexpected identity")
			}
			return nil
		},
	}
	return &http.Client{Transport: &http.Transport{TLSClientConfig: cfg}, Timeout: 3 * time.Second,
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
}

func (h *lab) send(t *testing.T, line string) {
	t.Helper()
	if _, err := io.WriteString(h.parent, line+"\n"); err != nil {
		t.Fatal("parent input failed")
	}
}

func (h *lab) wait(t *testing.T, want error) {
	t.Helper()
	select {
	case err := <-h.exit:
		if !errors.Is(err, want) {
			t.Fatalf("exit: got %v, want %v", err, want)
		}
	case <-time.After(4 * time.Second):
		t.Fatal("gateway exit timeout")
	}
	if entries, err := os.ReadDir(h.dir); err != nil || len(entries) != 0 {
		t.Fatal("pairing directory not cleaned")
	}
}

func (h *lab) request(t *testing.T, path, value, body string, want int) []byte {
	t.Helper()
	method := "POST"
	if path == "/desk" {
		method = "GET"
	}
	req, err := http.NewRequest(method, "https://"+h.host+path, strings.NewReader(body))
	if err != nil {
		t.Fatal("test request")
	}
	req.Header.Set("Authorization", "Bearer "+value)
	if req.URL.Path == "/turn" {
		req.Header.Set("Content-Type", "application/json")
	}
	resp, err := h.client.Do(req)
	if err != nil {
		t.Fatal("TLS request failed")
	}
	defer resp.Body.Close()
	b, err := io.ReadAll(io.LimitReader(resp.Body, maxView+1))
	if err != nil || len(b) > maxView || resp.StatusCode != want ||
		resp.Header.Get("Content-Type") != "application/json" || resp.Header.Get("Cache-Control") != "no-store" ||
		resp.Header.Get("Set-Cookie") != "" || resp.Header.Get("Access-Control-Allow-Origin") != "" ||
		resp.TLS == nil || resp.TLS.Version < tls.VersionTLS12 {
		t.Fatalf("unexpected headers, status or size for %s (got %d, want %d)", path, resp.StatusCode, want)
	}
	if want != 200 && string(b) != `{"v":1,"error":true}` {
		t.Fatal("unexpected error response")
	}
	return b
}

func getSession(t *testing.T, b []byte) string {
	t.Helper()
	var response struct {
		Version int    `json:"v"`
		Session string `json:"session"`
	}
	if json.Unmarshal(b, &response, json.RejectUnknownMembers(true)) != nil || response.Version != 1 {
		t.Fatal("invalid exchange response")
	}
	checkToken(t, response.Session)
	return response.Session
}

func (h *lab) awaitDesk(t *testing.T, session, want string) {
	t.Helper()
	deadline := time.Now().Add(2 * time.Second)
	for {
		if string(h.request(t, "/desk", session, "", 200)) == want {
			return
		}
		if time.Now().After(deadline) {
			t.Fatal("desk did not advance")
		}
		time.Sleep(time.Millisecond)
	}
}

func TestFullTLSFlow(t *testing.T) {
	h := startLab(t)
	ticket := h.bundle.Ticket
	h.request(t, "/desk", ticket, "", 401)
	h.request(t, "/pair", token(), "", 401)
	session := getSession(t, h.request(t, "/pair", ticket, "{}", 200))
	if session == ticket {
		t.Fatal("session reused ticket")
	}
	h.request(t, "/pair", ticket, "", 401)
	h.request(t, "/pair", session, "", 401)
	h.awaitDesk(t, session, initial)
	h.request(t, "/read", session, "", 409)
	writing := strings.Replace(initial, "ready", "writing", 1)
	if string(h.request(t, "/write", session, `""`, 200)) != writing {
		t.Fatal("write response")
	}
	h.request(t, "/write", session, "", 409)
	h.request(t, "/read", session, "", 409)
	h.awaitDesk(t, session, writing)
	h.send(t, written)
	h.awaitDesk(t, session, written)
	h.request(t, "/write", session, "", 409)
	if string(h.request(t, "/read", session, "", 200)) != strings.Replace(written, "written", "reading", 1) {
		t.Fatal("read response")
	}
	h.request(t, "/read", session, "", 409)
	h.send(t, done)
	h.awaitDesk(t, session, done)
	h.request(t, "/write", session, "", 409)
	h.request(t, "/read", session, "", 409)
	h.request(t, "/review", session, "", 409)
	if string(h.request(t, "/revoke", session, "", 200)) != `{"v":1,"revoked":true}` {
		t.Fatal("revoke response")
	}
	for _, path := range []string{"/desk", "/write", "/read", "/review", "/revoke"} {
		h.request(t, path, session, "", 401)
	}
	h.request(t, "/pair", ticket, "", 401)
	h.parent.Close()
	h.wait(t, nil)
	if h.out.String() != "write\nread\n" {
		t.Fatal("unexpected parent output")
	}
}

func TestTLSBrowserRejectionDoesNotConsumeTicket(t *testing.T) {
	h := startLab(t)
	for _, method := range []string{"OPTIONS", "POST"} {
		req, err := http.NewRequest(method, "https://"+h.host+"/pair", nil)
		if err != nil {
			t.Fatal("test request")
		}
		req.Header.Set("Origin", "https://example.invalid")
		if method == "OPTIONS" {
			req.Header.Set("Access-Control-Request-Method", "POST")
			req.Header.Set("Access-Control-Request-Headers", "authorization")
		} else {
			req.Header.Set("Authorization", "Bearer "+h.bundle.Ticket)
		}
		resp, err := h.client.Do(req)
		if err != nil {
			t.Fatal("preflight or POST request failed")
		}
		b, err := io.ReadAll(io.LimitReader(resp.Body, 128))
		resp.Body.Close()
		if err != nil || resp.StatusCode != 403 || resp.Header.Get("Access-Control-Allow-Origin") != "" ||
			string(b) != `{"v":1,"error":true}` {
			t.Fatal("cross-origin request was not rejected cleanly")
		}
	}
	h.request(t, "/pair?extra", h.bundle.Ticket, "", 400)
	h.request(t, "/pair", h.bundle.Ticket, `{"extra":true}`, 400)
	session := getSession(t, h.request(t, "/pair", h.bundle.Ticket, "", 200))
	h.awaitDesk(t, session, initial)
	h.parent.Close()
	h.wait(t, nil)
	if h.out.Len() != 0 {
		t.Fatal("unrequested action")
	}
}

func TestClosedActionPipeStopsServer(t *testing.T) {
	reader, writer, err := os.Pipe()
	if err != nil {
		t.Fatal("create action pipe")
	}
	defer writer.Close()
	if reader.Close() != nil {
		t.Fatal("close parent end")
	}
	h := startLabWithOutput(t, writer)
	session := getSession(t, h.request(t, "/pair", h.bundle.Ticket, "", 200))
	req, err := http.NewRequest("POST", "https://"+h.host+"/write", nil)
	if err != nil {
		t.Fatal("test request")
	}
	req.Header.Set("Authorization", "Bearer "+session)
	// Closing the listener can interrupt the 503 response itself. The
	// decisive results are no success response and a failed, clean exit.
	resp, err := h.client.Do(req)
	if err == nil {
		resp.Body.Close()
		if resp.StatusCode != http.StatusServiceUnavailable {
			t.Fatal("failed dispatch acknowledged")
		}
	}
	h.wait(t, errService)
}
