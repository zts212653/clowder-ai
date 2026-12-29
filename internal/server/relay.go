package server

import (
	"context"
	"errors"
	"io/fs"
	"net/http"
	"strings"

	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/relay"
)

// EmbeddedWebFS returns the embedded React PWA dist filesystem for reuse by `clowder relay`.
func EmbeddedWebFS() (fs.FS, error) {
	return fs.Sub(embeddedWeb, "webdist")
}

// SetRelayManager wires the optional remote E2EE relay tunnel manager onto the HTTP server.
func (s *Server) SetRelayManager(mgr *relay.Manager) {
	s.remoteState.relay = mgr
	if mgr != nil {
		mgr.SetTunnelWSHandler(s.handleTunnelWS)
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
}

func (s *Server) currentHostRelayPolicy() relay.Policy {
	if s.plugins == nil {
		return relay.Policy{}
	}
	hp := s.plugins.EffectiveHostRelayPolicy()
	return relay.Policy{
		DisableRemoteDevices:    hp.DisableRemoteDevices,
		DisablePublicRelay:      hp.DisablePublicRelay,
		DefaultRelayURL:         hp.DefaultRelayURL,
		PreferDirectFriendTopic: hp.PreferDirectFriendTopic,
	}
}

func (s *Server) syncHostRelayPolicy() {
	policy := s.currentHostRelayPolicy()
	if s.remoteState.relay != nil {
		prev := s.remoteState.relay.Policy()
		prevURL := s.remoteState.relay.EffectiveRelayURL()
		s.remoteState.relay.SetPolicy(policy)
		if (prev != policy || prevURL != s.remoteState.relay.EffectiveRelayURL()) && s.engine != nil {
			if fm := s.friendsManager(); fm != nil {
				s.engine.Broker().Publish(engine.GlobalTopicKey, engine.SSEEvent{
					Type: "friends_updated",
					Data: fm.Snapshot(context.Background()),
				})
			}
			if s.remoteState.groups != nil {
				s.remoteState.groups.NotifyUpdated(context.Background())
			}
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
	status, err := s.remoteState.relay.UpdateConfig(body.Enabled, body.RelayURL, tokenArg, body.DeviceName)
	if err != nil {
		writeRelayError(w, err)
		return
	}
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
