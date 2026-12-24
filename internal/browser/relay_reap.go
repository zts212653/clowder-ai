package browser

import (
	"context"
	"encoding/json"
	"fmt"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/applog"
)

// CloseSession immediately reaps all agent-owned tabs belonging to sessionID
// (Layer 1 auto-reap: invoked when a `clowder mcp browser` stdio process exits).
func (r *Relay) CloseSession(ctx context.Context, sessionID string) int {
	if sessionID == "" {
		return 0
	}
	r.mu.Lock()
	conns := append([]*extConn(nil), r.conns...)
	delete(r.sessions, sessionID)
	delete(r.chosen, sessionID)
	r.mu.Unlock()

	closed := 0
	for _, ec := range conns {
		closed += r.sendReapAndCount(ctx, ec, map[string]any{
			"type":      "reap_session",
			"sessionId": sessionID,
		})
	}
	return closed
}

// CleanAll immediately closes every agent-owned tab across all connected browsers.
func (r *Relay) CleanAll(ctx context.Context) int {
	r.mu.Lock()
	r.sessions = map[string]*sessionState{}
	clear(r.chosen)
	conns := append([]*extConn(nil), r.conns...)
	r.mu.Unlock()

	closed := 0
	for _, ec := range conns {
		closed += r.sendReapAndCount(ctx, ec, map[string]any{
			"type": "clean_all",
		})
	}
	return closed
}

func (r *Relay) sendReapAndCount(ctx context.Context, ec *extConn, payload map[string]any) int {
	callID := fmt.Sprintf("r%d", r.nextID.Add(1))
	payload["id"] = callID
	ch := make(chan wsResponse, 1)
	r.mu.Lock()
	if ec.retired {
		r.mu.Unlock()
		return 0
	}
	r.pending[callID] = pendingCall{ec, ch}
	r.mu.Unlock()
	defer func() {
		r.mu.Lock()
		delete(r.pending, callID)
		r.mu.Unlock()
	}()

	if err := ec.sendJSON(ctx, payload); err != nil {
		return 0
	}
	timer := time.NewTimer(5 * time.Second)
	defer timer.Stop()
	select {
	case resp := <-ch:
		var res struct {
			ClosedTabIDs []int `json:"closedTabIds"`
		}
		if json.Unmarshal(resp.Result, &res) == nil {
			return len(res.ClosedTabIDs)
		}
	case <-timer.C:
	case <-ctx.Done():
	}
	return 0
}

// reapLoop implements Layer 2 auto-reap: closes agent-owned tabs whose session
// has been idle longer than cfg.IdleTimeoutSec.
func (r *Relay) reapLoop() {
	defer r.wg.Done()
	ticker := time.NewTicker(reapScanInterval)
	defer ticker.Stop()
	for {
		select {
		case <-r.stopCh:
			return
		case <-ticker.C:
			r.reapIdleSessions(time.Now())
		}
	}
}

func (r *Relay) reapIdleSessions(now time.Time) int {
	r.mu.Lock()
	idleSec := r.cfg.IdleTimeoutSec
	if idleSec <= 0 {
		r.mu.Unlock()
		return 0
	}
	cutoff := now.Add(-time.Duration(idleSec) * time.Second)
	var expired []string
	conns := append([]*extConn(nil), r.conns...)
	for sid, st := range r.sessions {
		if st.lastActivityAt.Before(cutoff) {
			expired = append(expired, sid)
			delete(r.sessions, sid)
			delete(r.chosen, sid)
		}
	}
	r.mu.Unlock()
	if len(expired) == 0 {
		return 0
	}
	closed := 0
	ctx, cancel := context.WithTimeout(context.Background(), 8*time.Second)
	defer cancel()
	for _, sid := range expired {
		for _, ec := range conns {
			closed += r.sendReapAndCount(ctx, ec, map[string]any{
				"type":      "reap_session",
				"sessionId": sid,
			})
		}
	}
	if closed > 0 {
		applog.Info("browser", "tabs.reaped", "tabs", closed, "sessions", len(expired))
	}
	return closed
}
