package server

import (
	"sync"
	"time"
)

const (
	defaultIngestRateLimit  = 60
	defaultIngestRateWindow = time.Minute
)

type ingestSourceBucket struct {
	mu       sync.Mutex
	hits     []time.Time
	lastSeen time.Time
}

// ingestRateLimiter enforces per-source sliding-window request rate limits in memory
// for external webhook ingestion (POST /api/v1/ingest/{sourceId}).
type ingestRateLimiter struct {
	limit  int
	window time.Duration
	nowFn  func() time.Time

	mu        sync.RWMutex
	buckets   map[string]*ingestSourceBucket
	lastSweep time.Time
}

func newIngestRateLimiter(limit int, window time.Duration) *ingestRateLimiter {
	if limit <= 0 {
		limit = defaultIngestRateLimit
	}
	if window <= 0 {
		window = defaultIngestRateWindow
	}
	return &ingestRateLimiter{
		limit:   limit,
		window:  window,
		nowFn:   time.Now,
		buckets: make(map[string]*ingestSourceBucket),
	}
}

func (l *ingestRateLimiter) getOrCreateBucket(sourceID string, now time.Time) *ingestSourceBucket {
	l.mu.RLock()
	b := l.buckets[sourceID]
	needsSweep := len(l.buckets) > 0 && !l.lastSweep.IsZero() && now.Sub(l.lastSweep) >= l.window
	l.mu.RUnlock()

	if b != nil && !needsSweep {
		return b
	}

	l.mu.Lock()
	defer l.mu.Unlock()

	if l.lastSweep.IsZero() {
		l.lastSweep = now
	} else if now.Sub(l.lastSweep) >= l.window {
		l.sweepLocked(now)
		l.lastSweep = now
	}

	b = l.buckets[sourceID]
	if b == nil {
		b = &ingestSourceBucket{
			hits:     make([]time.Time, 0, min(l.limit, 16)),
			lastSeen: now,
		}
		l.buckets[sourceID] = b
	}
	return b
}

func (l *ingestRateLimiter) sweepLocked(now time.Time) {
	cutoff := now.Add(-l.window)
	for id, b := range l.buckets {
		b.mu.Lock()
		expired := !b.lastSeen.After(cutoff)
		b.mu.Unlock()
		if expired {
			delete(l.buckets, id)
		}
	}
}

// Allow checks whether sourceID is within its sliding-window rate limit.
// When rejected, retryAfter reports the remaining wait duration until a slot frees up.
func (l *ingestRateLimiter) Allow(sourceID string) (allowed bool, retryAfter time.Duration) {
	if l == nil || l.limit <= 0 || l.window <= 0 {
		return true, 0
	}
	now := l.nowFn()
	b := l.getOrCreateBucket(sourceID, now)

	b.mu.Lock()
	defer b.mu.Unlock()

	cutoff := now.Add(-l.window)
	firstValid := 0
	for firstValid < len(b.hits) && !b.hits[firstValid].After(cutoff) {
		firstValid++
	}
	if firstValid > 0 {
		remaining := copy(b.hits, b.hits[firstValid:])
		b.hits = b.hits[:remaining]
	}

	b.lastSeen = now
	if len(b.hits) >= l.limit {
		wait := b.hits[0].Add(l.window).Sub(now)
		if wait <= 0 {
			wait = time.Second
		}
		return false, wait
	}

	b.hits = append(b.hits, now)
	return true, 0
}

// Delete drops the in-memory bucket for a deleted ingress source immediately.
func (l *ingestRateLimiter) Delete(sourceID string) {
	if l == nil {
		return
	}
	l.mu.Lock()
	delete(l.buckets, sourceID)
	l.mu.Unlock()
}

func retryAfterSeconds(wait time.Duration) int {
	secs := int((wait + time.Second - 1) / time.Second)
	if secs < 1 {
		return 1
	}
	return secs
}
