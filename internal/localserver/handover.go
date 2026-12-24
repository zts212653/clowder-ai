package localserver

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/handoff"
	"github.com/meow-club/clowder-ai-air/internal/server"
)

const defaultDrainTimeout = 4 * time.Hour

// HandoverHooks integrates host-specific lifecycle actions (CLI daemon vs Desktop app)
// into Instance's zero-downtime hot handover.
type HandoverHooks struct {
	// DesktopEmbedded marks this server as hosted inside clowder-desktop.
	DesktopEmbedded bool
	// LaunchSuccessor spawns the successor process beside this one.
	LaunchSuccessor func(exeOverride, addr, dataPath string) error
	// BeforeGive runs right before transferring the TCP listener FD (e.g. desktop releases flock).
	BeforeGive func()
	// OnRollback runs if handover fails after BeforeGive (e.g. desktop retakes flock).
	OnRollback func()
	// OnHandedOver runs right after the successor Acks (e.g. desktop hides window & tray).
	OnHandedOver func(res server.HandoverResult)
	// OnDrained runs once all in-flight turns have drained and resources are closed.
	OnDrained func()
	// DrainTimeout bounds how long the draining predecessor waits for in-flight turns (default 4h).
	DrainTimeout time.Duration
	// HandshakeTimeout bounds how long to wait for the successor to connect and Ack (default 30s).
	HandshakeTimeout time.Duration
}

// HasHandoverOffer reports whether a live predecessor is currently offering a hot handover
// socket for dataPath.
func HasHandoverOffer(dataPath string) bool {
	absData, err := filepath.Abs(dataPath)
	if err != nil {
		absData = dataPath
	}
	return handoff.HasOffer(filepath.Dir(absData), absData)
}

// Handover initiates zero-downtime TCP listener handoff to a newly spawned successor,
// then drains all in-flight Agent turns silently in the background before signalling Drained().
func (inst *Instance) Handover(ctx context.Context, req server.HandoverRequest) (server.HandoverResult, error) {
	hooks, err := inst.beginHandover()
	if err != nil {
		return server.HandoverResult{}, err
	}
	success := false
	defer func() {
		if !success {
			inst.handoverMu.Lock()
			inst.handoverActive = false
			inst.handoverMu.Unlock()
		}
	}()

	offer, bridge, err := inst.openHandoverBridge()
	if err != nil {
		return server.HandoverResult{}, err
	}

	conn, meta, err := inst.transferListenerToSuccessor(ctx, hooks, offer, bridge, req)
	if err != nil {
		return server.HandoverResult{}, err
	}
	defer conn.Close()

	// Handover succeeded: successor is now serving on the shared TCP socket.
	// Close our own listener copy synchronously BEFORE returning HTTP 200 so that
	// the moment the caller receives 200 OK, 100% of new TCP connections are
	// accepted by the successor (existing accepted connections like this HTTP
	// response remain open until flushed).
	success = true
	res := inst.commitHandoverState(hooks, offer, bridge, conn, meta)
	return res, nil
}

func (inst *Instance) beginHandover() (*HandoverHooks, error) {
	if !handoff.Supported() {
		return nil, handoff.ErrUnsupported
	}
	hooks := inst.handoverHooks
	if hooks == nil || hooks.LaunchSuccessor == nil {
		return nil, errors.New("hot handover launcher is not configured")
	}
	inst.handoverMu.Lock()
	defer inst.handoverMu.Unlock()
	if inst.handoverActive || inst.handedOff.Load() {
		return nil, errors.New("hot handover is already in progress")
	}
	inst.handoverActive = true
	return hooks, nil
}

func (inst *Instance) openHandoverBridge() (*handoff.Offer, *handoff.BridgeServer, error) {
	offer, err := handoff.Open(filepath.Dir(inst.dataPath), inst.dataPath)
	if err != nil {
		return nil, nil, fmt.Errorf("open handover offer: %w", err)
	}
	bridgeSock := filepath.Join(offer.Dir(), "b")
	bridge, err := handoff.StartBridgeServer(bridgeSock, inst.eng.NewDrainBridgeHandler())
	if err != nil {
		offer.Close()
		return nil, nil, fmt.Errorf("start drain bridge: %w", err)
	}
	// Start mirroring SSE + drain events into bridge backlog BEFORE launching the successor
	// so no event emitted between Give() and successor /events subscribe is ever missed.
	inst.eng.EnterDrainMode(bridge)
	return offer, bridge, nil
}

func (inst *Instance) transferListenerToSuccessor(
	ctx context.Context,
	hooks *HandoverHooks,
	offer *handoff.Offer,
	bridge *handoff.BridgeServer,
	req server.HandoverRequest,
) (*handoff.Conn, handoff.Meta, error) {
	memoryPaused := false
	rollback := func(didBeforeGive bool) {
		if memoryPaused {
			inst.srv.ResumeMemory()
		}
		inst.eng.ExitDrainMode()
		bridge.Close()
		offer.Close()
		if didBeforeGive && hooks.OnRollback != nil {
			hooks.OnRollback()
		}
	}

	if err := hooks.LaunchSuccessor(strings.TrimSpace(req.ExePath), inst.addr, inst.dataPath); err != nil {
		rollback(false)
		return nil, handoff.Meta{}, fmt.Errorf("launch successor: %w", err)
	}
	hsTimeout := hooks.HandshakeTimeout
	if hsTimeout <= 0 {
		hsTimeout = 30 * time.Second
	}
	acceptCtx, cancelAccept := context.WithTimeout(ctx, hsTimeout)
	conn, err := offer.Accept(acceptCtx)
	cancelAccept()
	if err != nil {
		rollback(false)
		return nil, handoff.Meta{}, fmt.Errorf("wait for successor to connect: %w", err)
	}

	tcpFile, err := inst.listenerFile()
	if err != nil {
		conn.Close()
		rollback(false)
		return nil, handoff.Meta{}, fmt.Errorf("duplicate tcp listener fd: %w", err)
	}

	inst.srv.PauseMemory()
	memoryPaused = true
	didBeforeGive := false
	if hooks.BeforeGive != nil {
		hooks.BeforeGive()
		didBeforeGive = true
	}
	// Release the fixed LAN friends listener before successor starts so it binds the same port cleanly.
	inst.srv.PauseFriendsLAN()

	localSlots, upstreams := inst.eng.SnapshotHandover()
	meta := handoff.Meta{
		Addr:        inst.addr,
		PID:         inst.pid,
		Version:     inst.version,
		BridgeSock:  bridge.SockPath(),
		ActiveSlots: localSlots,
		Upstreams:   upstreams,
	}
	giveErr := conn.Give(tcpFile, meta)
	_ = tcpFile.Close()
	if giveErr != nil {
		conn.Close()
		inst.srv.ResumeFriendsLAN()
		rollback(didBeforeGive)
		return nil, handoff.Meta{}, fmt.Errorf("transfer listener fd: %w", giveErr)
	}
	if err := conn.AwaitAck(hsTimeout); err != nil {
		conn.Close()
		inst.srv.ResumeFriendsLAN()
		rollback(didBeforeGive)
		return nil, handoff.Meta{}, fmt.Errorf("wait for successor ready ack: %w", err)
	}
	return conn, meta, nil
}

func (inst *Instance) commitHandoverState(
	hooks *HandoverHooks,
	offer *handoff.Offer,
	bridge *handoff.BridgeServer,
	conn *handoff.Conn,
	meta handoff.Meta,
) server.HandoverResult {
	offer.Withdraw()
	inst.handedOff.Store(true)
	if inst.ln != nil {
		_ = inst.ln.Close()
	}
	inst.httpSrv.SetKeepAlivesEnabled(false)
	inst.srv.SetDraining()

	res := server.HandoverResult{
		Status:          "handed_over",
		OldPID:          inst.pid,
		OldVersion:      inst.version,
		NewPID:          conn.Hello.PID,
		NewVersion:      conn.Hello.Version,
		Addr:            inst.addr,
		DrainingTopics:  uniqueTopicIDs(meta.AllActiveSlots()),
		DesktopEmbedded: hooks.DesktopEmbedded,
	}
	drainTimeout := hooks.DrainTimeout
	if drainTimeout <= 0 {
		drainTimeout = defaultDrainTimeout
	}
	go inst.finishHandoverDrain(res, offer, bridge, drainTimeout)
	return res
}

func (inst *Instance) finishHandoverDrain(
	res server.HandoverResult,
	offer *handoff.Offer,
	bridge *handoff.BridgeServer,
	drainTimeout time.Duration,
) {
	if inst.handoverHooks != nil && inst.handoverHooks.OnHandedOver != nil {
		inst.handoverHooks.OnHandedOver(res)
	}

	// Shut down any remaining idle HTTP keep-alive connections on the predecessor;
	// Shutdown waits cleanly for the in-flight POST /api/v1/local/handover response to flush.
	shutCtx, cancelShut := context.WithTimeout(context.Background(), 3*time.Second)
	_ = inst.httpSrv.Shutdown(shutCtx)
	cancelShut()

	log.Printf("hot handover: handed %s to pid %d (%s); draining %d active topic(s)...",
		inst.addr, res.NewPID, res.NewVersion, len(res.DrainingTopics))

	waitDone := make(chan struct{})
	go func() {
		inst.eng.Wait()
		close(waitDone)
	}()

	select {
	case <-waitDone:
		log.Printf("hot handover: all in-flight turns drained cleanly; predecessor (pid %d) exiting", inst.pid)
	case <-time.After(drainTimeout):
		log.Printf("hot handover: drain timeout (%s) reached; cancelling remaining turns before exit", drainTimeout)
		for _, sl := range inst.eng.LocalActiveSlots() {
			inst.eng.CancelForDrainTimeout(sl.TopicID, sl.AgentID, drainTimeout)
		}
		select {
		case <-waitDone:
		case <-time.After(5 * time.Second):
		}
	}

	// Allow final slot_drained / message_done events to flush over the Unix bridge.
	time.Sleep(80 * time.Millisecond)
	bridge.Close()
	offer.Close()

	closeCtx, cancelClose := context.WithTimeout(context.Background(), 2*time.Second)
	_ = inst.Close(closeCtx)
	cancelClose()

	inst.drainOnce.Do(func() {
		close(inst.drainedCh)
	})
	if inst.handoverHooks != nil && inst.handoverHooks.OnDrained != nil {
		inst.handoverHooks.OnDrained()
	}
}

func (inst *Instance) listenerFile() (*os.File, error) {
	if inst.ln == nil {
		return nil, errors.New("server listener is nil")
	}
	tl, ok := inst.ln.(*net.TCPListener)
	if !ok {
		return nil, fmt.Errorf("listener %T is not a TCP listener", inst.ln)
	}
	return tl.File()
}

func uniqueTopicIDs(slots []handoff.ActiveSlot) []string {
	if len(slots) == 0 {
		return nil
	}
	seen := map[string]struct{}{}
	out := make([]string, 0, len(slots))
	for _, sl := range slots {
		if sl.TopicID == "" {
			continue
		}
		if _, ok := seen[sl.TopicID]; ok {
			continue
		}
		seen[sl.TopicID] = struct{}{}
		out = append(out, sl.TopicID)
	}
	return out
}

// ErrHandoverNotSupported indicates the running server does not support /api/v1/local/handover
// (e.g., an older binary predating hot handover, or Windows).
var ErrHandoverNotSupported = errors.New("running server does not support hot handover")

// RequestHandover asks a running local Clowder server at addr to perform zero-downtime
// hot handover via POST /api/v1/local/handover.
func RequestHandover(ctx context.Context, addr string, req server.HandoverRequest) (server.HandoverResult, error) {
	base := strings.TrimRight(NormalizeLoopbackURL(addr), "/")
	body, err := json.Marshal(req)
	if err != nil {
		return server.HandoverResult{}, err
	}
	httpReq, err := http.NewRequestWithContext(ctx, http.MethodPost, base+"/api/v1/local/handover", bytes.NewReader(body))
	if err != nil {
		return server.HandoverResult{}, err
	}
	httpReq.Header.Set("Content-Type", "application/json")

	client := &http.Client{
		Transport: &http.Transport{DisableKeepAlives: true},
	}
	resp, err := client.Do(httpReq)
	if err != nil {
		return server.HandoverResult{}, err
	}
	defer resp.Body.Close()

	raw, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if resp.StatusCode == http.StatusNotFound || resp.StatusCode == http.StatusMethodNotAllowed || resp.StatusCode == http.StatusNotImplemented {
		return server.HandoverResult{}, ErrHandoverNotSupported
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		var errResp struct {
			Error string `json:"error"`
		}
		if json.Unmarshal(raw, &errResp) == nil && errResp.Error != "" {
			if strings.Contains(errResp.Error, handoff.ErrUnsupported.Error()) {
				return server.HandoverResult{}, ErrHandoverNotSupported
			}
			return server.HandoverResult{}, errors.New(errResp.Error)
		}
		return server.HandoverResult{}, fmt.Errorf("handover HTTP %d: %s", resp.StatusCode, strings.TrimSpace(string(raw)))
	}

	var res server.HandoverResult
	if err := json.Unmarshal(raw, &res); err != nil {
		return server.HandoverResult{}, fmt.Errorf("decode handover response: %w", err)
	}
	return res, nil
}

// RequestPlannedRestart notifies a running local Clowder server at addr that a planned
// cold restart/update is imminent so it can flush active streams, record a one-shot
// short-TTL resume manifest, and cleanly finalize interrupted turns before exit.
func RequestPlannedRestart(ctx context.Context, addr string, req server.PlannedRestartRequest) (server.PlannedRestartResult, error) {
	base := strings.TrimRight(NormalizeLoopbackURL(addr), "/")
	body, err := json.Marshal(req)
	if err != nil {
		return server.PlannedRestartResult{}, err
	}
	httpReq, err := http.NewRequestWithContext(ctx, http.MethodPost, base+"/api/v1/local/planned-restart", bytes.NewReader(body))
	if err != nil {
		return server.PlannedRestartResult{}, err
	}
	httpReq.Header.Set("Content-Type", "application/json")

	client := &http.Client{
		Transport: &http.Transport{DisableKeepAlives: true},
	}
	resp, err := client.Do(httpReq)
	if err != nil {
		return server.PlannedRestartResult{}, err
	}
	defer resp.Body.Close()

	raw, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if resp.StatusCode == http.StatusNotFound || resp.StatusCode == http.StatusMethodNotAllowed || resp.StatusCode == http.StatusNotImplemented {
		return server.PlannedRestartResult{}, ErrHandoverNotSupported
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		var errResp struct {
			Error string `json:"error"`
		}
		if json.Unmarshal(raw, &errResp) == nil && errResp.Error != "" {
			return server.PlannedRestartResult{}, errors.New(errResp.Error)
		}
		return server.PlannedRestartResult{}, fmt.Errorf("planned-restart HTTP %d: %s", resp.StatusCode, strings.TrimSpace(string(raw)))
	}

	var res server.PlannedRestartResult
	if err := json.Unmarshal(raw, &res); err != nil {
		return server.PlannedRestartResult{}, fmt.Errorf("decode planned-restart response: %w", err)
	}
	return res, nil
}

// ClearPlannedRestart cancels a pending planned-restart preparation on the running
// local Clowder server at addr (used when stopping or relaunching the server fails).
func ClearPlannedRestart(ctx context.Context, addr string) error {
	base := strings.TrimRight(NormalizeLoopbackURL(addr), "/")
	httpReq, err := http.NewRequestWithContext(ctx, http.MethodDelete, base+"/api/v1/local/planned-restart", nil)
	if err != nil {
		return err
	}

	client := &http.Client{
		Transport: &http.Transport{DisableKeepAlives: true},
	}
	resp, err := client.Do(httpReq)
	if err != nil {
		return err
	}
	defer resp.Body.Close()

	raw, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if resp.StatusCode == http.StatusNotFound || resp.StatusCode == http.StatusMethodNotAllowed || resp.StatusCode == http.StatusNotImplemented {
		return ErrHandoverNotSupported
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		var errResp struct {
			Error string `json:"error"`
		}
		if json.Unmarshal(raw, &errResp) == nil && errResp.Error != "" {
			return errors.New(errResp.Error)
		}
		return fmt.Errorf("clear planned-restart HTTP %d: %s", resp.StatusCode, strings.TrimSpace(string(raw)))
	}
	return nil
}

// RequestDeferRestart asks a running local Clowder server (or desktop embedded backend)
// to arm an automatic idle-triggered restart once all working topics settle.
func RequestDeferRestart(ctx context.Context, addr string, req server.DeferRestartRequest) (server.DeferRestartResult, error) {
	base := strings.TrimRight(NormalizeLoopbackURL(addr), "/")
	body, err := json.Marshal(req)
	if err != nil {
		return server.DeferRestartResult{}, err
	}
	httpReq, err := http.NewRequestWithContext(ctx, http.MethodPost, base+"/api/v1/local/defer-restart", bytes.NewReader(body))
	if err != nil {
		return server.DeferRestartResult{}, err
	}
	httpReq.Header.Set("Content-Type", "application/json")

	client := &http.Client{
		Transport: &http.Transport{DisableKeepAlives: true},
	}
	resp, err := client.Do(httpReq)
	if err != nil {
		return server.DeferRestartResult{}, err
	}
	defer resp.Body.Close()

	raw, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if resp.StatusCode == http.StatusNotFound || resp.StatusCode == http.StatusMethodNotAllowed || resp.StatusCode == http.StatusNotImplemented {
		return server.DeferRestartResult{}, ErrHandoverNotSupported
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		var errResp struct {
			Error string `json:"error"`
		}
		if json.Unmarshal(raw, &errResp) == nil && errResp.Error != "" {
			return server.DeferRestartResult{}, errors.New(errResp.Error)
		}
		return server.DeferRestartResult{}, fmt.Errorf("defer-restart HTTP %d: %s", resp.StatusCode, strings.TrimSpace(string(raw)))
	}

	var res server.DeferRestartResult
	if err := json.Unmarshal(raw, &res); err != nil {
		return server.DeferRestartResult{}, fmt.Errorf("decode defer-restart response: %w", err)
	}
	return res, nil
}
