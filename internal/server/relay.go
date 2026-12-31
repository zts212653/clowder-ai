package server

import (
	"context"
	"errors"
	"io/fs"
	"log"
	"net/http"
	"strings"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/relay"
)

const defaultRelayHealthProbeTimeout = 3 * time.Second

// EmbeddedWebFS returns the embedded React PWA dist filesystem for reuse by `clowder relay`.
func EmbeddedWebFS() (fs.FS, error) {
	return fs.Sub(embeddedWeb, "webdist")
}

// SetRelayManager wires the optional remote E2EE relay tunnel manager onto the HTTP server.
func (s *Server) SetRelayManager(mgr *relay.Manager) {
	s.remoteState.relay = mgr
	if mgr != nil {
		mgr.SetTunnelWSHandler(s.handleTunnelWS)
		mgr.SetWebhookHandler(
			func() { s.triggerWebhookSync(false) },
			func() { s.triggerWebhookSync(true) },
		)
	}
	if mgr != nil && s.engine != nil {
		mgr.SetStatusObserver(func(status relay.StatusView) {
			s.engine.Broker().Publish(engine.GlobalTopicKey, engine.SSEEvent{
				Type: "relay_status_updated",
				Data: status,
			})
		})
		mgr.SetPairedObserver(func(client relay.PairedClient) {
			s.engine.Broker().Publish(engine.GlobalTopicKey, engine.SSEEvent{
				Type: "relay_client_paired",
				Data: client,
			})
		})
	}
	s.syncHostRelayPolicy()
	s.reconcileWebhookRelayDemand(s.lifeCtxOrBg())
}

func (s *Server) currentHostRelayPolicy() relay.Policy {
	if s.plugins == nil {
		return relay.Policy{}
	}
	hp := s.plugins.EffectiveHostRelayPolicy()
	p := relay.Policy{
		DisableRemoteDevices:    hp.DisableRemoteDevices,
		DisablePublicRelay:      hp.DisablePublicRelay,
		DefaultRelayURL:         hp.DefaultRelayURL,
		PreferDirectFriendTopic: hp.PreferDirectFriendTopic,
	}
	if hp.DisableWhenUnreachable {
		if normURL := relay.NormalizeRelayHTTPBase(hp.DefaultRelayURL); normURL != "" {
			s.remoteState.relayProbeMu.Lock()
			reachable := s.remoteState.relayProbeURL == normURL && s.remoteState.relayProbeDone && s.remoteState.relayProbeReachable
			s.remoteState.relayProbeMu.Unlock()
			if !reachable {
				p.DisableRemoteDevices = true
				p.DisablePublicRelay = true
				p.DefaultRelayURL = ""
			}
		}
	}
	return p
}

func (s *Server) resetDefaultRelayProbe() {
	s.remoteState.relayProbeMu.Lock()
	s.remoteState.relayProbeGen++
	s.remoteState.relayProbeDone = false
	s.remoteState.relayProbeReachable = false
	s.remoteState.relayProbeInFlight = false
	s.remoteState.relayProbeMu.Unlock()
}

func (s *Server) ensureDefaultRelayProbe() {
	if s.plugins == nil {
		return
	}
	hp := s.plugins.EffectiveHostRelayPolicy()
	normURL := ""
	if hp.DisableWhenUnreachable {
		normURL = relay.NormalizeRelayHTTPBase(hp.DefaultRelayURL)
	}
	if normURL == "" {
		s.remoteState.relayProbeMu.Lock()
		if s.remoteState.relayProbeURL != "" || s.remoteState.relayProbeDone || s.remoteState.relayProbeInFlight {
			s.remoteState.relayProbeGen++
			s.remoteState.relayProbeURL = ""
			s.remoteState.relayProbeDone = false
			s.remoteState.relayProbeReachable = false
			s.remoteState.relayProbeInFlight = false
		}
		s.remoteState.relayProbeMu.Unlock()
		return
	}

	s.remoteState.relayProbeMu.Lock()
	if s.remoteState.relayProbeURL == normURL && (s.remoteState.relayProbeDone || s.remoteState.relayProbeInFlight) {
		s.remoteState.relayProbeMu.Unlock()
		return
	}
	s.remoteState.relayProbeGen++
	gen := s.remoteState.relayProbeGen
	s.remoteState.relayProbeURL = normURL
	s.remoteState.relayProbeDone = false
	s.remoteState.relayProbeReachable = false
	s.remoteState.relayProbeInFlight = true
	probeFn := s.remoteState.relayProbeFn
	s.remoteState.relayProbeMu.Unlock()

	if probeFn == nil {
		probeFn = func(ctx context.Context, baseURL string) bool {
			return relay.ProbeRelayHealth(ctx, baseURL, defaultRelayHealthProbeTimeout)
		}
	}

	s.lifecycle.mu.Lock()
	ctx := s.lifecycle.ctx
	if s.lifecycle.closed || ctx == nil || ctx.Err() != nil {
		s.lifecycle.mu.Unlock()
		s.remoteState.relayProbeMu.Lock()
		if s.remoteState.relayProbeGen == gen {
			s.remoteState.relayProbeInFlight = false
		}
		s.remoteState.relayProbeMu.Unlock()
		return
	}
	s.lifecycle.bgWG.Add(1)
	s.lifecycle.mu.Unlock()

	go func() {
		defer s.lifecycle.bgWG.Done()
		ok := probeFn(ctx, normURL)
		if ctx.Err() != nil {
			return
		}
		s.remoteState.relayProbeMu.Lock()
		stale := s.remoteState.relayProbeGen != gen || s.remoteState.relayProbeURL != normURL
		if !stale {
			s.remoteState.relayProbeDone = true
			s.remoteState.relayProbeReachable = ok
			s.remoteState.relayProbeInFlight = false
		}
		s.remoteState.relayProbeMu.Unlock()
		if stale {
			return
		}
		log.Printf("[relay] default relay reachability probe %s: reachable=%v", normURL, ok)
		if ok {
			s.syncHostRelayPolicy()
		}
	}()
}

func (s *Server) syncHostRelayPolicy() {
	s.ensureDefaultRelayProbe()
	policy := s.currentHostRelayPolicy()
	if s.remoteState.relay != nil {
		prev := s.remoteState.relay.Policy()
		prevURL := s.remoteState.relay.EffectiveRelayURL()
		prevToken := s.remoteState.relay.RelayAuthToken()
		s.remoteState.relay.SetPolicy(policy)
		nextURL := s.remoteState.relay.EffectiveRelayURL()
		if (prev != policy || prevURL != nextURL) && s.engine != nil {
			if fm := s.friendsManager(); fm != nil {
				s.engine.Broker().Publish(engine.GlobalTopicKey, engine.SSEEvent{
					Type: "friends_updated",
					Data: fm.Snapshot(context.Background()),
				})
			}
			if s.remoteState.groups != nil {
				s.remoteState.groups.NotifyUpdated(context.Background())
			}
			if prevURL != "" && prevURL != nextURL {
				s.cleanupOldRelayWebhookRoutes(s.lifeCtxOrBg(), prevURL, prevToken)
			}
			s.triggerWebhookSync(true)
		}
	}
}

func writeRelayError(w http.ResponseWriter, err error) {
	switch {
	case errors.Is(err, relay.ErrRemoteAccessOff), errors.Is(err, relay.ErrRemoteDevicesDisabled), errors.Is(err, relay.ErrPublicRelayDisabled):
		writeErr(w, http.StatusForbidden, err)
	case errors.Is(err, relay.ErrClientNotFound), errors.Is(err, relay.ErrNodeNotFound):
		writeErr(w, http.StatusNotFound, err)
	default:
		writeErr(w, http.StatusBadRequest, err)
	}
}

func (s *Server) handleGetRelayStatus(w http.ResponseWriter, r *http.Request) {
	if s.remoteState.relay == nil {
		p := s.currentHostRelayPolicy()
		defURL := relay.EffectiveDefaultRelayURL(p)
		writeJSON(w, http.StatusOK, relay.StatusView{
			RemoteDisabled:      p.DisableRemoteDevices,
			PublicRelayDisabled: p.DisablePublicRelay,
			RelayURL:            defURL,
			DefaultRelayURL:     defURL,
			Clients:             []relay.PairedClient{},
		})
		return
	}
	writeJSON(w, http.StatusOK, s.remoteState.relay.Status())
}

func (s *Server) handleUpdateRelayConfig(w http.ResponseWriter, r *http.Request) {
	if s.remoteState.relay == nil {
		writeErr(w, http.StatusServiceUnavailable, errors.New("relay manager unavailable"))
		return
	}
	var body struct {
		Enabled    *bool   `json:"enabled"`
		RelayURL   *string `json:"relayUrl"`
		Token      *string `json:"token"`
		ClearToken bool    `json:"clearToken"`
		DeviceName *string `json:"deviceName"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeDecodeErr(w, err, "invalid json body")
		return
	}
	tokenArg := body.Token
	if body.ClearToken {
		empty := ""
		tokenArg = &empty
	} else if tokenArg != nil && strings.TrimSpace(*tokenArg) == "" {
		// Empty string without explicit clearToken preserves existing stored token.
		tokenArg = nil
	}
	nextURL, nextToken, err := s.remoteState.relay.PreviewConfig(body.Enabled, body.RelayURL, tokenArg, body.DeviceName)
	if err != nil {
		writeRelayError(w, err)
		return
	}

	s.remoteState.webhookRouteMu.Lock()
	prevURL := s.remoteState.relay.EffectiveRelayURL()
	prevToken := s.remoteState.relay.RelayAuthToken()
	var preRegistered []string
	if nextURL != "" && (prevURL != nextURL || prevToken != nextToken) {
		var regErr error
		preRegistered, regErr = s.preRegisterWebhookRoutesForSwitch(r.Context(), prevURL, nextURL, nextToken)
		if regErr != nil {
			s.remoteState.webhookRouteMu.Unlock()
			st, msgErr := webhookRelaySyncStatusAndErr(regErr)
			writeErr(w, st, msgErr)
			return
		}
	}
	status, err := s.remoteState.relay.UpdateConfig(body.Enabled, body.RelayURL, tokenArg, body.DeviceName)
	if err != nil {
		if prevURL != nextURL {
			s.rollbackWebhookRoutesAt(nextURL, nextToken, preRegistered)
		}
		s.remoteState.webhookRouteMu.Unlock()
		writeRelayError(w, err)
		return
	}
	switchedURL := s.remoteState.relay.EffectiveRelayURL()
	if prevURL != "" && prevURL != switchedURL {
		s.cleanupOldRelayWebhookRoutes(r.Context(), prevURL, prevToken)
	}
	s.remoteState.webhookRouteMu.Unlock()

	s.triggerWebhookSync(true)
	if s.engine != nil {
		if fm := s.friendsManager(); fm != nil {
			s.engine.Broker().Publish(engine.GlobalTopicKey, engine.SSEEvent{
				Type: "friends_updated",
				Data: fm.Snapshot(r.Context()),
			})
		}
	}
	if s.remoteState.groups != nil {
		s.remoteState.groups.NotifyUpdated(r.Context())
	}
	writeJSON(w, http.StatusOK, status)
}

func (s *Server) handleCreateRelayPairing(w http.ResponseWriter, r *http.Request) {
	if s.remoteState.relay == nil {
		writeErr(w, http.StatusServiceUnavailable, errors.New("relay manager unavailable"))
		return
	}
	pair, err := s.remoteState.relay.CreatePairing()
	if err != nil {
		writeRelayError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, pair)
}

func (s *Server) handleRenameRelayClient(w http.ResponseWriter, r *http.Request) {
	if s.remoteState.relay == nil {
		writeErr(w, http.StatusServiceUnavailable, errors.New("relay manager unavailable"))
		return
	}
	id := strings.TrimSpace(r.PathValue("id"))
	var body struct {
		Name string `json:"name"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeDecodeErr(w, err, "invalid json body")
		return
	}
	if err := s.remoteState.relay.RenameClient(id, body.Name); err != nil {
		writeRelayError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, s.remoteState.relay.Status())
}

func (s *Server) handleRevokeRelayClient(w http.ResponseWriter, r *http.Request) {
	if s.remoteState.relay == nil {
		writeErr(w, http.StatusServiceUnavailable, errors.New("relay manager unavailable"))
		return
	}
	id := strings.TrimSpace(r.PathValue("id"))
	if err := s.remoteState.relay.RevokeClient(id); err != nil {
		writeRelayError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, s.remoteState.relay.Status())
}
