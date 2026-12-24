//go:build darwin || linux

package main

import (
	"context"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/meow-club/clowder-ai-air/internal/handoff"
)

func TestResolveOrStartBackendTakesOverHandoverOfferInsteadOfAttachingLegacyPredecessor(t *testing.T) {
	dir := t.TempDir()
	dbPath := filepath.Join(dir, "clowder.db")

	// Simulate legacy v2.1.0 server still answering /api/v1/health AND actively offering handover.
	legacySrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/api/v1/health" {
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"status":"ok","version":"v2.1.0"}`))
			return
		}
		w.WriteHeader(http.StatusNotFound)
	}))
	defer legacySrv.Close()
	legacyAddr := strings.TrimPrefix(legacySrv.URL, "http://")
	if err := handoff.WriteState(dbPath, handoff.State{
		PID:      os.Getpid(),
		Addr:     legacyAddr,
		DataPath: dbPath,
	}); err != nil {
		t.Fatalf("WriteState: %v", err)
	}

	offer, err := handoff.Open(dir, dbPath)
	if err != nil {
		t.Fatalf("handoff.Open: %v", err)
	}
	defer offer.Close()
	// Rewrite pointer PID to a distinct live process (parent PID) so HasHandoverOffer
	// recognizes it as offered by a predecessor rather than self.
	ptrPath := filepath.Join(dir, "handover.json")
	ptrRaw, err := os.ReadFile(ptrPath)
	if err != nil {
		t.Fatalf("read handover.json: %v", err)
	}
	ptrUpdated := strings.Replace(string(ptrRaw), fmt.Sprintf(`"pid":%d`, os.Getpid()), fmt.Sprintf(`"pid":%d`, os.Getppid()), 1)
	if err := os.WriteFile(ptrPath, []byte(ptrUpdated), 0o600); err != nil {
		t.Fatalf("rewrite handover.json: %v", err)
	}

	origResolve := resolveCLIBinaryFn
	origSpawn := spawnServeFn
	t.Cleanup(func() {
		resolveCLIBinaryFn = origResolve
		spawnServeFn = origSpawn
	})

	resolveCLIBinaryFn = func() string { return "/fake/clowder" }
	spawnedCalls := 0
	spawnServeFn = func(_ context.Context, opts handoff.SpawnOptions) (handoff.SpawnedServer, error) {
		spawnedCalls++
		if !opts.ManagedByDesktop || opts.DataPath != dbPath {
			t.Fatalf("unexpected spawn opts: %+v", opts)
		}
		return handoff.SpawnedServer{URL: legacySrv.URL, PID: 88888}, nil
	}

	target, err := resolveOrStartBackend(legacyAddr, dbPath, "v2.2.0")
	if err != nil {
		t.Fatalf("resolveOrStartBackend during handover offer: %v", err)
	}
	if spawnedCalls != 1 || target.Attached || target.PID != 88888 {
		t.Fatalf("expected companion CLI spawned to take over legacy handover, got calls=%d target=%+v", spawnedCalls, target)
	}
}
