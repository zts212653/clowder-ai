package server

import (
	"context"
	"log"
	"net/http"
	"sync"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

const autoArchiveTickInterval = time.Hour

type autoArchiveLoop struct {
	engine    *engine.Engine
	tickEvery time.Duration

	mu      sync.Mutex
	started bool
	stopCh  chan struct{}
	cancel  context.CancelFunc
	wg      sync.WaitGroup
}

func newAutoArchiveLoop(eng *engine.Engine) *autoArchiveLoop {
	return &autoArchiveLoop{
		engine:    eng,
		tickEvery: autoArchiveTickInterval,
	}
}

func (l *autoArchiveLoop) Start() {
	if l == nil || l.engine == nil {
		return
	}
	l.mu.Lock()
	if l.started {
		l.mu.Unlock()
		return
	}
	l.started = true
	l.stopCh = make(chan struct{})
	loopCtx, cancel := context.WithCancel(context.Background())
	l.cancel = cancel
	stopCh := l.stopCh
	l.mu.Unlock()

	l.wg.Add(1)
	go func() {
		defer l.wg.Done()
		l.runOnce(loopCtx)
		ticker := time.NewTicker(l.tickEvery)
		defer ticker.Stop()
		for {
			select {
			case <-stopCh:
				return
			case <-ticker.C:
				l.runOnce(loopCtx)
			}
		}
	}()
}

func (l *autoArchiveLoop) Stop() {
	if l == nil {
		return
	}
	l.mu.Lock()
	if !l.started {
		l.mu.Unlock()
		return
	}
	l.started = false
	cancel := l.cancel
	l.cancel = nil
	close(l.stopCh)
	l.mu.Unlock()
	if cancel != nil {
		cancel()
	}
	l.wg.Wait()
}

func (l *autoArchiveLoop) runOnce(parent context.Context) {
	if parent == nil {
		parent = context.Background()
	}
	ctx, cancel := context.WithTimeout(parent, 30*time.Second)
	res, err := l.engine.SweepAutoArchive(ctx)
	if err != nil {
		if ctx.Err() == nil {
			log.Printf("warn: topic auto-archive sweep failed: %v", err)
		}
		cancel()
		return
	}
	l.engine.CleanupStaleScratch(ctx, 72*time.Hour)
	cancel()
	if res.ArchivedCount > 0 {
		log.Printf("auto-archived %d inactive topic(s)", res.ArchivedCount)
	}
	gcCtx, gcCancel := context.WithTimeout(parent, 2*time.Minute)
	defer gcCancel()
	l.engine.CleanupStaleAntigravitySessions(gcCtx, engine.DefaultAntigravitySessionMaxAge)
}

type topicAutoArchiveResponse struct {
	Enabled       bool `json:"enabled"`
	Days          int  `json:"days"`
	EligibleCount int  `json:"eligibleCount"`
}

func (s *Server) buildTopicAutoArchiveResponse(ctx context.Context, cfg store.TopicAutoArchiveConfig) (topicAutoArchiveResponse, error) {
	cands, err := s.engine.ListAutoArchiveCandidates(ctx, cfg.Days, time.Now().UTC())
	if err != nil {
		return topicAutoArchiveResponse{}, err
	}
	return topicAutoArchiveResponse{
		Enabled:       cfg.Enabled,
		Days:          cfg.Days,
		EligibleCount: len(cands),
	}, nil
}

func (s *Server) handleGetTopicAutoArchive(w http.ResponseWriter, r *http.Request) {
	cfg, err := s.store.GetTopicAutoArchiveConfig(r.Context())
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err)
		return
	}
	resp, err := s.buildTopicAutoArchiveResponse(r.Context(), cfg)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err)
		return
	}
	writeJSON(w, http.StatusOK, resp)
}

func (s *Server) handleSaveTopicAutoArchive(w http.ResponseWriter, r *http.Request) {
	var body store.TopicAutoArchiveConfig
	if err := decodeJSON(r, &body); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	saved, err := s.store.SetTopicAutoArchiveConfig(r.Context(), body)
	if err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	resp, err := s.buildTopicAutoArchiveResponse(r.Context(), saved)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err)
		return
	}
	s.engine.Broker().Publish(engine.GlobalTopicKey, engine.SSEEvent{
		Type: "auto_archive_changed",
		Data: resp,
	})
	writeJSON(w, http.StatusOK, resp)
}

func (s *Server) handleRunTopicAutoArchive(w http.ResponseWriter, r *http.Request) {
	res, err := s.engine.SweepAutoArchive(r.Context())
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err)
		return
	}
	cfg, err := s.store.GetTopicAutoArchiveConfig(r.Context())
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err)
		return
	}
	cands, err := s.engine.ListAutoArchiveCandidates(r.Context(), cfg.Days, time.Now().UTC())
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"archivedCount": res.ArchivedCount,
		"archivedIds":   res.ArchivedIDs,
		"eligibleCount": len(cands),
	})
}
