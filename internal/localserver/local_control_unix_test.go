//go:build darwin || linux

package localserver

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/handoff"
	"github.com/meow-club/clowder-ai-air/internal/plugins"
	"github.com/meow-club/clowder-ai-air/internal/server"
)

func TestHandoverTimeoutAbortsPredecessorWhenSuccessorKeepsLock(t *testing.T) {
	t.Parallel()
	dir := t.TempDir()
	dbPath := filepath.Join(dir, "clowder.db")

	holdLock := make(chan struct{})
	lockAcquired := make(chan struct{})
	var heldLock *handoff.ServerLock
	t.Cleanup(func() {
		close(holdLock)
		if heldLock != nil {
			heldLock.Release()
		}
	})

	var oldInst *Instance
	var err error
	oldInst, err = Start(context.Background(), Options{
		Addr:             "127.0.0.1:0",
		DataPath:         dbPath,
		Version:          "v2.1.0-old",
		ManagedByDesktop: true,
		SkipHandoverTake: true,
		Handover: &HandoverHooks{
			HandshakeTimeout: 250 * time.Millisecond,
			LaunchSuccessor: func(_, _, dataPath string) error {
				go func() {
					// Rewrite pointer PID to a distinct live PID so in-process Take() does not skip self.
					ptrPath := filepath.Join(filepath.Dir(dataPath), "handover.json")
					if raw, rErr := os.ReadFile(ptrPath); rErr == nil {
						_ = os.WriteFile(ptrPath, []byte(replaceFirstPID(string(raw), os.Getpid(), os.Getppid())), 0o600)
					}
					// Act as a slow successor that takes the FD and server.lock,
					// then stalls past HandshakeTimeout before Acking.
					taken, takeErr := handoff.Take(filepath.Dir(dataPath), dataPath, handoff.Hello{
						PID:     os.Getpid() + 100000,
						Version: "v2.1.0-new",
					}, 3*time.Second)
					if takeErr != nil {
						return
					}
					defer func() {
						taken.Close()
						_ = taken.Listener.Close()
					}()
					lk, lkErr := handoff.AcquireServerLockWithWait(dataPath, 2*time.Second)
					if lkErr == nil {
						heldLock = lk
						close(lockAcquired)
					}
					<-holdLock
				}()
				return nil
			},
		},
	})
	if err != nil {
		t.Fatalf("Start oldInst: %v", err)
	}
	t.Cleanup(func() {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		_ = oldInst.Close(ctx)
	})

	_, hoErr := oldInst.Handover(context.Background(), server.HandoverRequest{Reason: "timeout split-brain test"})
	if hoErr == nil {
		t.Fatal("expected Handover to fail on ack timeout")
	}

	select {
	case <-lockAcquired:
	case <-time.After(2 * time.Second):
		t.Fatal("expected simulated successor to acquire server.lock")
	}

	if !oldInst.HandedOff() {
		t.Fatal("predecessor must enter handed-off/aborted state when server.lock cannot be retaken")
	}
	select {
	case <-oldInst.ShutdownRequested():
	case <-time.After(2 * time.Second):
		t.Fatal("expected predecessor ShutdownRequested() to close after losing server.lock")
	}
}

func TestSuccessorAbortsStartupWhenPredecessorClosesHandoverBeforeAck(t *testing.T) {
	t.Parallel()
	dir := t.TempDir()
	dbPath := filepath.Join(dir, "clowder.db")

	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("listen: %v", err)
	}
	defer ln.Close()
	tcpLn := ln.(*net.TCPListener)

	offer, err := handoff.Open(dir, dbPath)
	if err != nil {
		t.Fatalf("handoff.Open: %v", err)
	}
	defer offer.Close()

	// Rewrite pointer PID to a distinct live PID so Take() does not skip self.
	ptrPath := filepath.Join(dir, "handover.json")
	ptrRaw, err := os.ReadFile(ptrPath)
	if err != nil {
		t.Fatalf("read handover.json: %v", err)
	}
	// Replace self PID with parent PID.
	updated := replaceFirstPID(string(ptrRaw), os.Getpid(), os.Getppid())
	if err := os.WriteFile(ptrPath, []byte(updated), 0o600); err != nil {
		t.Fatalf("write handover.json: %v", err)
	}

	// Predecessor accepts, gives listener FD, then immediately closes connection
	// (simulating HandshakeTimeout) BEFORE successor calls Ack().
	go func() {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		conn, acceptErr := offer.Accept(ctx)
		if acceptErr != nil {
			return
		}
		f, fErr := tcpLn.File()
		if fErr != nil {
			conn.Close()
			return
		}
		_ = conn.Give(f, handoff.Meta{
			Addr:    ln.Addr().String(),
			PID:     os.Getppid(),
			Version: "v2.1.0-old",
		})
		_ = f.Close()
		// Close immediately without waiting for Ack so successor's taken.Ack() fails.
		conn.Close()
	}()

	inst, startErr := Start(context.Background(), Options{
		Addr:             ln.Addr().String(),
		DataPath:         dbPath,
		Version:          "v2.1.0-new",
		ManagedByDesktop: true,
	})
	if startErr == nil {
		ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		_ = inst.Close(ctx)
		cancel()
		t.Fatal("expected successor Start to abort when predecessor closed handover before Ack")
	}

	// Successor must have released server.lock so the predecessor can safely reclaim it.
	lock, lockErr := handoff.AcquireServerLock(dbPath)
	if lockErr != nil {
		t.Fatalf("expected server.lock released after aborted successor startup, got %v", lockErr)
	}
	lock.Release()
}

func replaceFirstPID(raw string, oldPID, newPID int) string {
	oldTok := `"pid":` + itoa(oldPID)
	newTok := `"pid":` + itoa(newPID)
	for i := 0; i+len(oldTok) <= len(raw); i++ {
		if raw[i:i+len(oldTok)] == oldTok {
			return raw[:i] + newTok + raw[i+len(oldTok):]
		}
	}
	return raw
}

func itoa(v int) string {
	if v == 0 {
		return "0"
	}
	neg := v < 0
	if neg {
		v = -v
	}
	var buf [20]byte
	i := len(buf)
	for v > 0 {
		i--
		buf[i] = byte('0' + v%10)
		v /= 10
	}
	if neg {
		i--
		buf[i] = '-'
	}
	return string(buf[i:])
}

func TestRollbackRestoresServerStateAfterSuccessorAborts(t *testing.T) {
	t.Parallel()
	dir := t.TempDir()
	db := filepath.Join(dir, "clowder.db")
	done := make(chan error, 1)
	hooks := &HandoverHooks{HandshakeTimeout: 3 * time.Second, LaunchSuccessor: func(_, _, _ string) error {
		ptr := filepath.Join(dir, "handover.json")
		raw, err := os.ReadFile(ptr)
		if err != nil {
			return err
		}
		if err = os.WriteFile(ptr, []byte(replaceFirstPID(string(raw), os.Getpid(), os.Getppid())), 0600); err != nil {
			return err
		}
		go func() {
			done <- func() error {
				pid := os.Getpid() + 100000
				taken, err := handoff.Take(dir, db, handoff.Hello{PID: pid, Version: "new"}, 3*time.Second)
				if err != nil {
					return err
				}
				defer taken.Close()
				defer taken.Listener.Close()
				lock, err := handoff.AcquireServerLockWithWait(db, 2*time.Second)
				if err != nil {
					return err
				}
				defer lock.Release()
				// A successor publishes its state before ACK and clears it on failed startup.
				if err = handoff.WriteState(db, handoff.State{PID: pid, Addr: taken.Meta.Addr, DataPath: db}); err != nil {
					return err
				}
				handoff.RemoveStateIfOwner(db, pid)
				return nil
			}()
		}()
		return nil
	}}
	old, err := Start(context.Background(), Options{Addr: "127.0.0.1:0", DataPath: db, Version: "old", ManagedByDesktop: true, Handover: hooks})
	if err != nil {
		t.Fatal(err)
	}
	defer old.Close(context.Background())
	before, err := handoff.ReadState(db)
	if err != nil {
		t.Fatal(err)
	}
	if _, err = old.Handover(context.Background(), server.HandoverRequest{}); err == nil {
		t.Fatal("expected failed handover")
	}
	select {
	case err = <-done:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(4 * time.Second):
		t.Fatal("successor did not abort")
	}
	after, err := handoff.ReadState(db)
	if err != nil || *after != *before || old.HandedOff() {
		t.Fatalf("rollback did not restore predecessor: before=%+v after=%+v err=%v", before, after, err)
	}
}

func TestHelperLocalServerPluginService(t *testing.T) {
	if os.Getenv("CLOWDER_TEST_HANDOVER_PLUGIN_SVC") != "1" {
		return
	}
	marker := os.Getenv("CLOWDER_TEST_HANDOVER_MARKER")
	if marker != "" {
		_ = os.WriteFile(marker, []byte(fmt.Sprintf("%d", os.Getpid())), 0o600)
	}
	fmt.Println(`{"clowderServiceStatus":{"state":"running","message":"ready"}}`)
	_, _ = io.Copy(io.Discard, os.Stdin)
	if marker != "" {
		_ = os.WriteFile(marker+".stopped", []byte(fmt.Sprintf("%d", os.Getpid())), 0o600)
	}
	os.Exit(0)
}

func TestHandoverStopsAndRollsBackPluginServices(t *testing.T) {
	t.Parallel()
	dir := t.TempDir()
	db := filepath.Join(dir, "clowder.db")
	marker := filepath.Join(dir, "bridge.pid")

	pluginDir := filepath.Join(plugins.DefaultPluginsDir(db), "ho-bridge")
	if err := os.MkdirAll(pluginDir, 0o755); err != nil {
		t.Fatal(err)
	}
	raw, _ := json.MarshalIndent(plugins.Manifest{
		SchemaVersion: plugins.ExtensionSchemaVer,
		ID:            "ho-bridge",
		Version:       "1.0.0",
		Name:          "Handover Bridge",
		Kind:          "extension",
		Service: &plugins.ServiceSpec{
			Command:            []string{os.Args[0], "-test.run=^TestHelperLocalServerPluginService$"},
			Env:                map[string]string{"CLOWDER_TEST_HANDOVER_PLUGIN_SVC": "1", "CLOWDER_TEST_HANDOVER_MARKER": marker},
			StopTimeoutSeconds: 5,
		},
	}, "", "  ")
	if err := os.WriteFile(filepath.Join(pluginDir, plugins.ManifestFileName), raw, 0o644); err != nil {
		t.Fatal(err)
	}

	var firstPID string
	stoppedBeforeGive := make(chan bool, 1)
	done := make(chan error, 1)
	hooks := &HandoverHooks{HandshakeTimeout: 3 * time.Second, LaunchSuccessor: func(_, _, _ string) error {
		ptr := filepath.Join(dir, "handover.json")
		rawPtr, err := os.ReadFile(ptr)
		if err != nil {
			return err
		}
		if err := os.WriteFile(ptr, []byte(replaceFirstPID(string(rawPtr), os.Getpid(), os.Getppid())), 0o600); err != nil {
			return err
		}
		go func() {
			done <- func() error {
				taken, err := handoff.Take(dir, db, handoff.Hello{PID: os.Getpid() + 100000, Version: "new"}, 5*time.Second)
				if err != nil {
					return err
				}
				defer taken.Close()
				defer taken.Listener.Close()
				// At the moment Give() lands on successor, predecessor's plugin service must ALREADY be stopped.
				b, sErr := os.ReadFile(marker + ".stopped")
				stoppedBeforeGive <- (sErr == nil && strings.TrimSpace(string(b)) == firstPID)
				// Abort without Ack to trigger rollback symmetry.
				return nil
			}()
		}()
		return nil
	}}

	old, err := Start(context.Background(), Options{Addr: "127.0.0.1:0", DataPath: db, Version: "old", ManagedByDesktop: true, SkipHandoverTake: true, Handover: hooks})
	if err != nil {
		t.Fatal(err)
	}
	defer old.Close(context.Background())

	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		if b, err := os.ReadFile(marker); err == nil && strings.TrimSpace(string(b)) != "" {
			firstPID = strings.TrimSpace(string(b))
			break
		}
		time.Sleep(25 * time.Millisecond)
	}
	if firstPID == "" {
		t.Fatal("plugin service did not start on predecessor")
	}

	if _, err := old.Handover(context.Background(), server.HandoverRequest{Reason: "plugin service handover test"}); err == nil {
		t.Fatal("expected aborted handover to return error")
	}
	select {
	case err := <-done:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("simulated successor did not exit")
	}
	if !<-stoppedBeforeGive {
		t.Fatal("predecessor plugin service was still running when listener FD/lock was handed to successor")
	}

	// Rollback must symmetrically restart the plugin service with a new PID.
	restarted := false
	deadline = time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		if b, err := os.ReadFile(marker); err == nil {
			if cur := strings.TrimSpace(string(b)); cur != "" && cur != firstPID {
				restarted = true
				break
			}
		}
		time.Sleep(25 * time.Millisecond)
	}
	if !restarted {
		t.Fatalf("expected handover rollback to restart plugin service (old PID %s)", firstPID)
	}
}
