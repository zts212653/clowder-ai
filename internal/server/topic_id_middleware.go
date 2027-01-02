package server

import (
	"context"
	"errors"
	"net/http"
	"strings"

	"github.com/meow-club/clowder-ai-air/internal/store"
)

var topicIDQueryParams = [...]string{"topicId", "currentTopicId", "viewerTopicId"}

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
// on /api/v1/topics/{id}... and /api/v1/peers/topics/{id} routes as well as standard
// topicId query parameters before mux dispatch. Ambiguous prefixes return 409 Conflict;
// exact matches and unknown IDs pass through untouched.
func (s *Server) resolveTopicIDInRequestPath(w http.ResponseWriter, r *http.Request) (*http.Request, bool) {
	if s.store == nil || s.mux == nil {
		return r, true
	}
	var (
		newPath    string
		newRawPath string
		pathDirty  bool
	)
	_, pattern := s.mux.Handler(r)
	if prefix := topicIDRoutePrefix(pattern); prefix != "" && strings.HasPrefix(r.URL.Path, prefix) {
		rawID, tail, hasTail := strings.Cut(strings.TrimPrefix(r.URL.Path, prefix), "/")
		if rawID != "" {
			resolved, err := s.resolveOptionalTopicIDErr(r.Context(), rawID)
			if err != nil {
				writeErr(w, http.StatusConflict, err)
				return nil, false
			}
			if resolved != rawID {
				pathDirty = true
				if hasTail {
					newPath = prefix + resolved + "/" + tail
				} else {
					newPath = prefix + resolved
				}
				if r.URL.RawPath != "" && strings.HasPrefix(r.URL.RawPath, prefix) {
					if _, rawTail, rawHasTail := strings.Cut(strings.TrimPrefix(r.URL.RawPath, prefix), "/"); rawHasTail {
						newRawPath = prefix + resolved + "/" + rawTail
					} else {
						newRawPath = prefix + resolved
					}
				}
			}
		}
	}

	var (
		newRawQuery string
		queryDirty  bool
	)
	if r.URL.RawQuery != "" && (strings.Contains(r.URL.RawQuery, "TopicId=") || strings.Contains(r.URL.RawQuery, "topicId=")) {
		q := r.URL.Query()
		for _, key := range topicIDQueryParams {
			rawVal := strings.TrimSpace(q.Get(key))
			if rawVal == "" {
				continue
			}
			resolved, err := s.resolveOptionalTopicIDErr(r.Context(), rawVal)
			if err != nil {
				writeErr(w, http.StatusConflict, err)
				return nil, false
			}
			if resolved != rawVal {
				q.Set(key, resolved)
				queryDirty = true
			}
		}
		if queryDirty {
			newRawQuery = q.Encode()
		}
	}

	if !pathDirty && !queryDirty {
		return r, true
	}
	reqCopy := *r
	urlCopy := *r.URL
	if pathDirty {
		urlCopy.Path = newPath
		urlCopy.RawPath = newRawPath
	}
	if queryDirty {
		urlCopy.RawQuery = newRawQuery
	}
	reqCopy.URL = &urlCopy
	return &reqCopy, true
}

// resolveOptionalTopicIDErr expands a unique short topic ID prefix when non-empty.
// Returns store.ErrAmbiguousTopicID on conflict; returns the trimmed input unchanged
// on store.ErrNotFound so callers keep their existing 404/validation semantics.
func (s *Server) resolveOptionalTopicIDErr(ctx context.Context, raw string) (string, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" || s.store == nil {
		return trimmed, nil
	}
	resolved, err := s.store.ResolveTopicID(ctx, trimmed)
	if err == nil {
		return resolved, nil
	}
	if errors.Is(err, store.ErrAmbiguousTopicID) {
		return "", err
	}
	return trimmed, nil
}

// resolveOptionalTopicID expands a unique short topic ID prefix when non-empty.
// On ambiguity it writes 409 Conflict and returns ok=false; on ErrNotFound it
// returns the trimmed input unchanged so downstream handlers keep their own 404/validation semantics.
func (s *Server) resolveOptionalTopicID(ctx context.Context, w http.ResponseWriter, raw string) (string, bool) {
	resolved, err := s.resolveOptionalTopicIDErr(ctx, raw)
	if err != nil {
		writeErr(w, http.StatusConflict, err)
		return "", false
	}
	return resolved, true
}
