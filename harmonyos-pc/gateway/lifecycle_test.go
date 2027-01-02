// SPDX-License-Identifier: MIT
package main

import (
	"crypto/tls"
	"crypto/x509"
	"errors"
	"io"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"
)

func TestIdentityChangesOnRestart(t *testing.T) {
	first := startLab(t)
	previous := first.bundle
	oldSession := getSession(t, first.request(t, "/pair", previous.Ticket, "", 200))
	first.cancel()
	first.wait(t, nil)
	second := startLab(t)
	if previous.CA == second.bundle.CA || previous.Pin == second.bundle.Pin || previous.Ticket == second.bundle.Ticket {
		t.Fatal("identity or ticket persisted")
	}
	// Exercise CA and SPKI checks independently without sending credentials.
	changedRoot := second.bundle
	changedRoot.CA = previous.CA
	changedPin := second.bundle
	changedPin.Pin = previous.Pin
	for _, bad := range []pairing{changedRoot, changedPin} {
		client := trustedClient(t, bad)
		resp, err := client.Get("https://" + second.host + "/desk")
		client.CloseIdleConnections()
		if err == nil {
			resp.Body.Close()
			t.Fatal("unexpected trust")
		}
	}
	second.request(t, "/desk", oldSession, "", 401)
	second.request(t, "/pair", previous.Ticket, "", 401)
	current := getSession(t, second.request(t, "/pair", second.bundle.Ticket, "", 200))
	if current == oldSession {
		t.Fatal("session persisted")
	}
	second.parent.Close()
	second.wait(t, nil)
}

func TestTLS12AndNoOtherSAN(t *testing.T) {
	h := startLab(t)
	cfg := h.client.Transport.(*http.Transport).TLSClientConfig.Clone()
	cfg.MaxVersion = tls.VersionTLS12
	d := &net.Dialer{Timeout: 3 * time.Second}
	conn, err := tls.DialWithDialer(d, "tcp4", h.host, cfg)
	if err != nil {
		t.Fatal("TLS 1.2 handshake")
	}
	conn.Close()
	cfg.ServerName = "localhost"
	other, err := tls.DialWithDialer(d, "tcp4", h.host, cfg)
	if err == nil {
		other.Close()
		t.Fatal("unexpected DNS alias")
	}
	var nameErr x509.HostnameError
	if !errors.As(err, &nameErr) {
		t.Fatal("unexpected name verification failure")
	}
	h.parent.Close()
	h.wait(t, nil)
}

func TestInterruptedAndFailedService(t *testing.T) {
	for name, tc := range map[string]struct {
		stop func(*testing.T, *lab)
		want error
	}{
		"signal during partial frame": {func(t *testing.T, h *lab) {
			if _, err := io.WriteString(h.parent, "{"); err != nil {
				t.Fatal("partial write")
			}
			h.cancel()
		}, nil},
		"parent truncated": {func(t *testing.T, h *lab) {
			if _, err := io.WriteString(h.parent, "{"); err != nil {
				t.Fatal("partial write")
			}
			h.parent.Close()
		}, errView},
		"parent invalid":         {func(t *testing.T, h *lab) { h.send(t, "{") }, errView},
		"unsolicited transition": {func(t *testing.T, h *lab) { h.send(t, written) }, errView},
		"listener closed":        {func(t *testing.T, h *lab) { h.listener.Close() }, errService},
		"client still connected": {func(t *testing.T, h *lab) {
			client, err := net.DialTimeout("tcp4", h.host, time.Second)
			if err != nil {
				t.Fatal("loopback dial")
			}
			t.Cleanup(func() { client.Close() })
			h.parent.Close()
		}, nil},
	} {
		t.Run(name, func(t *testing.T) {
			h := startLab(t)
			tc.stop(t, h)
			h.wait(t, tc.want)
			if h.out.Len() != 0 {
				t.Fatal("unexpected stdout")
			}
		})
	}
}

func TestNoPublicationOnBindFailure(t *testing.T) {
	dir := testDir(t)
	// Inject a bind failure. The tests never probe the fixed service port.
	fail := func() (net.Listener, error) { return nil, net.ErrClosed }
	err := run(t.Context(), dir, strings.NewReader(initial+"\n"), io.Discard, fail)
	if err != errService {
		t.Fatalf("bind failure: %v", err)
	}
	if entries, err := os.ReadDir(dir); err != nil || len(entries) != 0 {
		t.Fatal("unexpected publication")
	}
}

func TestOwnershipAndExclusiveCreation(t *testing.T) {
	for _, name := range []string{pairName, stageName, "unrelated"} {
		t.Run(name, func(t *testing.T) {
			dir := testDir(t)
			root, err := openDirectory(dir)
			if err != nil {
				t.Fatal(err)
			}
			defer root.Close()
			path := filepath.Join(dir, name)
			if os.WriteFile(path, []byte("preserve"), 0600) != nil {
				t.Fatal("prepare fixture")
			}
			if root2, err := openDirectory(dir); err == nil {
				root2.Close()
				t.Fatal("non-empty directory accepted")
			}
			if cleanup, err := publish(root, pairing{}); err == nil {
				cleanup()
				t.Fatal("late conflict accepted")
			}
			b, err := os.ReadFile(path)
			if err != nil || string(b) != "preserve" {
				t.Fatal("existing file modified")
			}
		})
	}
}

func TestCleanupRespectsReplacement(t *testing.T) {
	dir := testDir(t)
	root, err := openDirectory(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer root.Close()
	cleanup, err := publish(root, pairing{})
	if err != nil {
		t.Fatal(err)
	}
	original := filepath.Join(dir, pairName)
	if os.Remove(original) != nil || os.WriteFile(original, []byte("replacement"), 0600) != nil {
		cleanup()
		t.Fatal("prepare replacement")
	}
	if cleanup() == nil {
		t.Fatal("replacement not reported")
	}
	b, err := os.ReadFile(original)
	if err != nil || string(b) != "replacement" {
		t.Fatal("replacement removed")
	}
}

func TestDirectoryChecks(t *testing.T) {
	reject := func(path string) {
		t.Helper()
		if root, err := openDirectory(path); err == nil {
			root.Close()
			t.Fatal("unsafe directory accepted")
		}
	}
	reject(".")
	dir := testDir(t)
	reject(filepath.Join(dir, "missing"))
	reject(dir + string(os.PathSeparator) + "..")
	file := filepath.Join(dir, "file")
	if os.WriteFile(file, nil, 0600) != nil {
		t.Fatal("fixture")
	}
	reject(file)
	if runtime.GOOS == "linux" {
		target := testDir(t)
		link := filepath.Join(dir, "alias")
		if os.Symlink(target, link) != nil {
			t.Fatal("symlink fixture")
		}
		reject(link)
		if os.Chmod(target, 0750) != nil {
			t.Fatal("mode fixture")
		}
		reject(target)
	}
}
