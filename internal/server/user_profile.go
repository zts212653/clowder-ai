package server

import (
	"context"
	"errors"
	"net/http"
	"os"
	"strings"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func defaultLocalUserName() string {
	host, err := os.Hostname()
	if err != nil || strings.TrimSpace(host) == "" {
		return "我的猫咖"
	}
	return strings.TrimSuffix(strings.TrimSpace(host), ".local")
}

// resolveUserProfile returns the unified human identity (single source of truth).
// Persisted values in SQLite settings take precedence; if not yet saved, it seamlessly
// inherits any existing displayName/avatar from friends.json before falling back to hostname.
func (s *Server) resolveUserProfile(ctx context.Context) store.UserProfile {
	prof, _ := s.store.GetUserProfile(ctx)
	if (prof.Name == "" || prof.Avatar == "") && s.remoteState.friends != nil {
		snap := s.remoteState.friends.Snapshot(ctx)
		if prof.Name == "" {
			if dn := store.SanitizeUserName(snap.Profile.DisplayName); dn != "" {
				prof.Name = dn
			}
		}
		if prof.Avatar == "" {
			if av := store.SanitizeUserAvatarLenient(snap.Profile.Avatar); av != "" {
				prof.Avatar = av
			}
		}
	}
	if prof.Name == "" {
		prof.Name = defaultLocalUserName()
	}
	return prof
}

func (s *Server) publishUserProfileUpdated(prof store.UserProfile) {
	if s.engine != nil {
		s.engine.Broker().Publish(engine.GlobalTopicKey, engine.SSEEvent{
			Type: "user_profile_updated",
			Data: prof,
		})
	}
}

func (s *Server) broadcastGroupProfileAsync() {
	mgr := s.remoteState.groups
	if mgr == nil {
		return
	}
	go func() {
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		mgr.BroadcastLocalProfile(ctx)
	}()
}

func (s *Server) handleGetUserProfile(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, http.StatusOK, s.resolveUserProfile(r.Context()))
}

func (s *Server) handlePutUserProfile(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Name   *string `json:"name"`
		Avatar *string `json:"avatar"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeDecodeErr(w, err, "invalid json body")
		return
	}
	if body.Name == nil && body.Avatar == nil {
		writeErr(w, http.StatusBadRequest, errors.New("at least one of name or avatar is required"))
		return
	}
	var cleanNamePtr *string
	if body.Name != nil {
		if err := store.CheckMaxRunes("name", *body.Name, store.MaxUserNameRunes); err != nil {
			writeErr(w, http.StatusBadRequest, err)
			return
		}
		clean := store.SanitizeUserName(*body.Name)
		if clean == "" {
			writeErr(w, http.StatusBadRequest, errors.New("名称不能为空"))
			return
		}
		cleanNamePtr = &clean
	}
	var cleanAvatarPtr *string
	if body.Avatar != nil {
		clean, err := store.SanitizeUserAvatar(*body.Avatar)
		if err != nil {
			writeErr(w, http.StatusBadRequest, err)
			return
		}
		cleanAvatarPtr = &clean
	}

	if _, err := s.store.SetUserProfile(r.Context(), cleanNamePtr, cleanAvatarPtr); err != nil {
		writeErr(w, http.StatusInternalServerError, err)
		return
	}

	// Keep friends.json synchronized with the single source of truth so "My Card" updates immediately.
	if s.remoteState.friends != nil {
		_, _ = s.remoteState.friends.UpdateUserProfile(r.Context(), cleanNamePtr, cleanAvatarPtr)
	}

	resolved := s.resolveUserProfile(r.Context())
	s.publishUserProfileUpdated(resolved)
	s.broadcastGroupProfileAsync()
	writeJSON(w, http.StatusOK, resolved)
}
