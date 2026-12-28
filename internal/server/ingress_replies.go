package server

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func (s *Server) handleLocalReplies(w http.ResponseWriter, r *http.Request) {
	if !isLoopbackRequest(r) {
		writeErr(w, http.StatusForbidden, errors.New("direct loopback required"))
		return
	}
	s.streamIngressReplies(w, r, true)
}

func (s *Server) handleIngressReplies(w http.ResponseWriter, r *http.Request) {
	s.streamIngressReplies(w, r, false)
}

func (s *Server) streamIngressReplies(w http.ResponseWriter, r *http.Request, local bool) {
	ctx := r.Context()
	source, err := store.NormalizeIngressSourceID(r.PathValue("sourceId"))
	if err != nil {
		writeErr(w, 400, err)
		return
	}
	authorized := func() bool {
		if local {
			return true
		}
		src, err := s.store.GetIngressSource(ctx, source)
		return err == nil && src.Enabled && verifyBearerOrHeaderToken(r, src.TokenHash)
	}
	if !authorized() {
		writeErr(w, 401, errors.New("invalid or disabled ingress source"))
		return
	}
	q := r.URL.Query()
	request := q.Get("requestMessageId")
	cursor := strings.TrimSpace(r.Header.Get("Last-Event-ID"))
	if cursor == "" {
		cursor = q.Get("after")
	}
	var after int64
	if cursor != "" {
		after, err = strconv.ParseInt(cursor, 10, 64)
		if err != nil || after < 0 {
			writeErr(w, 400, errors.New("invalid reply cursor"))
			return
		}
	}
	flusher, ok := w.(http.Flusher)
	if !ok {
		writeErr(w, 500, errors.New("streaming unsupported"))
		return
	}
	ch, cancel := s.engine.Broker().Subscribe(engine.IngressStreamKey(source))
	defer cancel()
	if err = s.engine.RecoverIngressReplies(ctx, source); err != nil {
		writeErr(w, 500, err)
		return
	}
	w.Header().Set("Content-Type", "text/event-stream")
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("X-Accel-Buffering", "no")
	if _, err = fmt.Fprint(w, "retry: 1000\n\n"); err != nil {
		return
	}
	flusher.Flush()
	heartbeat := time.NewTicker(15 * time.Second)
	defer heartbeat.Stop()
	for authorized() {
		// Check pending first: a terminal frame committed between the two
		// reads must be delivered before we decide to close the stream.
		pending := true
		if request != "" {
			pending, err = s.store.IngressReplyPending(ctx, source, request, local)
			if err != nil {
				return
			}
		}
		replies, err := s.store.IngressReplies(ctx, source, request, local, after)
		if err != nil {
			return
		}
		for _, reply := range replies {
			data, err := json.Marshal(reply)
			if err != nil {
				return
			}
			if _, err = fmt.Fprintf(w, "id: %d\nevent: reply\ndata: %s\n\n", reply.Cursor, data); err != nil {
				return
			}
			flusher.Flush()
			after = reply.Cursor
			if request != "" && reply.Final {
				return
			}
		}
		if len(replies) > 0 {
			continue
		}
		if !pending {
			return
		}
		select {
		case <-ctx.Done():
			return
		case <-s.lifecycle.sseStopCh:
			return
		case _, ok := <-ch:
			if !ok {
				return
			}
		case <-heartbeat.C:
			if _, err = fmt.Fprint(w, ": heartbeat\n\n"); err != nil {
				return
			}
			flusher.Flush()
		}
	}
}
