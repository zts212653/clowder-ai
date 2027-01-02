package server

import (
	"context"
	"errors"
	"net/http"
	"strings"

	"github.com/meow-club/clowder-ai-air/internal/store"
)

func topicIDRoutePrefix(pattern string) string {
	switch {
	case strings.Contains(pattern, "/api/v1/peers/topics/{id}"):
		return "/api/v1/peers/topics/"
	case strings.Contains(pattern, "/api/v1/topics/{id}"):
		return "/api/v1/topics/"
	default:
		return ""
	}
}

// resolveTopicIDInRequestPath transparently expands unique short topic ID prefixes
// on /api/v1/topics/{id}... and /api/v1/peers/topics/{id} routes before mux dispatch.
// Ambiguous prefixes return 409 Conflict; exact matches and unknown IDs pass through untouched.
func (s *Server) resolveTopicIDInRequestPath(w http.ResponseWriter, r *http.Request) (*http.Request, bool) {
	if s.store == nil || s.mux == nil {
		return r, true
	}
	_, pattern := s.mux.Handler(r)
	prefix := topicIDRoutePrefix(pattern)
	if prefix == "" || !strings.HasPrefix(r.URL.Path, prefix) {
		return r, true
	}
	rawID, tail, hasTail := strings.Cut(strings.TrimPrefix(r.URL.Path, prefix), "/")
	if rawID == "" {
		return r, true
	}
	resolved, err := s.store.ResolveTopicID(r.Context(), rawID)
	if err != nil {
		if errors.Is(err, store.ErrAmbiguousTopicID) {
			writeErr(w, http.StatusConflict, err)
			return nil, false
		}
		return r, true
	}
	if resolved == rawID {
		return r, true
	}
	reqCopy := *r
	urlCopy := *r.URL
	if hasTail {
		urlCopy.Path = prefix + resolved + "/" + tail
	} else {
		urlCopy.Path = prefix + resolved
	}
	if urlCopy.RawPath != "" && strings.HasPrefix(urlCopy.RawPath, prefix) {
		if _, rawTail, rawHasTail := strings.Cut(strings.TrimPrefix(urlCopy.RawPath, prefix), "/"); rawHasTail {
			urlCopy.RawPath = prefix + resolved + "/" + rawTail
		} else {
			urlCopy.RawPath = prefix + resolved
		}
	}
	reqCopy.URL = &urlCopy
	return &reqCopy, true
}

// resolveOptionalTopicID expands a unique short topic ID prefix when non-empty.
// On ambiguity it writes 409 Conflict and returns ok=false; on ErrNotFound it
// returns the trimmed input unchanged so downstream handlers keep their own 404/validation semantics.
func (s *Server) resolveOptionalTopicID(ctx context.Context, w http.ResponseWriter, raw string) (string, bool) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" || s.store == nil {
		return trimmed, true
	}
	resolved, err := s.store.ResolveTopicID(ctx, trimmed)
	if err == nil {
		return resolved, true
	}
	if errors.Is(err, store.ErrAmbiguousTopicID) {
		writeErr(w, http.StatusConflict, err)
		return "", false
	}
	return trimmed, true
}
