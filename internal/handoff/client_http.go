package handoff

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strings"
)

func doLocalControl(ctx context.Context, method, addr, endpoint, label string, payload any, out any) error {
	base := strings.TrimRight(NormalizeLoopbackURL(addr), "/")
	var bodyReader io.Reader
	if payload != nil {
		body, err := json.Marshal(payload)
		if err != nil {
			return err
		}
		bodyReader = bytes.NewReader(body)
	}
	httpReq, err := http.NewRequestWithContext(ctx, method, base+endpoint, bodyReader)
	if err != nil {
		return err
	}
	if payload != nil {
		httpReq.Header.Set("Content-Type", "application/json")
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
			if strings.Contains(errResp.Error, ErrUnsupported.Error()) {
				return ErrHandoverNotSupported
			}
			if resp.StatusCode == http.StatusForbidden && strings.Contains(errResp.Error, ErrDesktopManagedRequired.Error()) {
				return ErrDesktopManagedRequired
			}
			return errors.New(errResp.Error)
		}
		return fmt.Errorf("%s HTTP %d: %s", label, resp.StatusCode, strings.TrimSpace(string(raw)))
	}
	if out != nil && len(bytes.TrimSpace(raw)) > 0 {
		if err := json.Unmarshal(raw, out); err != nil {
			return fmt.Errorf("decode %s response: %w", label, err)
		}
	}
	return nil
}

// RequestHandover asks a running local Clowder server at addr to perform zero-downtime
// hot handover via POST /api/v1/local/handover.
func RequestHandover(ctx context.Context, addr string, req HandoverRequest) (HandoverResult, error) {
	var res HandoverResult
	err := doLocalControl(ctx, http.MethodPost, addr, "/api/v1/local/handover", "handover", req, &res)
	return res, err
}

// RequestPlannedRestart notifies a running local Clowder server at addr that a planned
// cold restart/update is imminent so it can flush active streams and record a resume manifest.
func RequestPlannedRestart(ctx context.Context, addr string, req PlannedRestartRequest) (PlannedRestartResult, error) {
	var res PlannedRestartResult
	err := doLocalControl(ctx, http.MethodPost, addr, "/api/v1/local/planned-restart", "planned-restart", req, &res)
	return res, err
}

// ClearPlannedRestart cancels a pending planned-restart preparation on the running server.
func ClearPlannedRestart(ctx context.Context, addr string) error {
	return doLocalControl(ctx, http.MethodDelete, addr, "/api/v1/local/planned-restart", "clear planned-restart", nil, nil)
}

// RequestDeferRestart asks a running local Clowder server to arm an idle-triggered restart.
func RequestDeferRestart(ctx context.Context, addr string, req DeferRestartRequest) (DeferRestartResult, error) {
	var res DeferRestartResult
	err := doLocalControl(ctx, http.MethodPost, addr, "/api/v1/local/defer-restart", "defer-restart", req, &res)
	return res, err
}

// RequestSystemRestart triggers a user-initiated restart on the running server.
func RequestSystemRestart(ctx context.Context, addr string, req SystemRestartRequest) (SystemRestartResult, error) {
	var res SystemRestartResult
	err := doLocalControl(ctx, http.MethodPost, addr, "/api/v1/system/restart", "system restart", req, &res)
	return res, err
}

// RequestShutdown asks a desktop-managed local server to shut down gracefully.
func RequestShutdown(ctx context.Context, addr string, reason string) error {
	return doLocalControl(ctx, http.MethodPost, addr, "/api/v1/local/shutdown", "shutdown", ShutdownRequest{Reason: reason}, nil)
}

// RequestBeginFactoryReset pauses new turns on the local server and checks for working topics.
func RequestBeginFactoryReset(ctx context.Context, addr, dataPath string) (BeginFactoryResetResult, error) {
	var res BeginFactoryResetResult
	err := doLocalControl(ctx, http.MethodPost, addr, "/api/v1/local/factory-reset/begin", "factory-reset begin", BeginFactoryResetRequest{DataPath: dataPath}, &res)
	return res, err
}

// RequestResumeFactoryReset resumes a server paused by RequestBeginFactoryReset if scheduling failed.
func RequestResumeFactoryReset(ctx context.Context, addr string) error {
	return doLocalControl(ctx, http.MethodPost, addr, "/api/v1/local/factory-reset/resume", "factory-reset resume", struct{}{}, nil)
}

// QueryRuntime fetches GET /api/v1/system/runtime from a loopback Clowder server.
func QueryRuntime(ctx context.Context, addr string) (RuntimeSnapshot, error) {
	if strings.TrimSpace(addr) == "" {
		return RuntimeSnapshot{}, errors.New("backend address is empty")
	}
	var snap RuntimeSnapshot
	err := doLocalControl(ctx, http.MethodGet, addr, "/api/v1/system/runtime", "system runtime", nil, &snap)
	return snap, err
}
