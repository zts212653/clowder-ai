package cliupdate

import (
	"context"
	"sync"
	"time"
)

// ---- keyed per-manager lock ----

type keyedLocker struct {
	mu    sync.Mutex
	locks map[string]chan struct{}
}

func (l *keyedLocker) get(key string) chan struct{} {
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.locks == nil {
		l.locks = map[string]chan struct{}{}
	}
	ch := l.locks[key]
	if ch == nil {
		ch = make(chan struct{}, 1)
		l.locks[key] = ch
	}
	return ch
}

func (l *keyedLocker) tryLock(key string) (func(), bool) {
	ch := l.get(key)
	select {
	case ch <- struct{}{}:
		return func() { <-ch }, true
	default:
		return nil, false
	}
}

func (l *keyedLocker) lock(ctx context.Context, key string) (func(), error) {
	ch := l.get(key)
	select {
	case ch <- struct{}{}:
		return func() { <-ch }, nil
	case <-ctx.Done():
		return nil, ctx.Err()
	}
}

// ---- single-flight TTL memo ----

type memo struct {
	mu sync.Mutex
	m  map[string]*memoEntry
}

type memoEntry struct {
	v     string
	stamp string
	until time.Time
	ready chan struct{}
}

func (m *memo) get(ctx context.Context, key, stamp string, okTTL, failTTL time.Duration, ask func() (string, error)) string {
	if ctx == nil {
		ctx = context.Background()
	}
	m.mu.Lock()
	if m.m == nil {
		m.m = map[string]*memoEntry{}
	}
	e := m.m[key]
	if e != nil && e.stamp == stamp && (e.ready != nil || time.Now().Before(e.until)) {
		ready := e.ready
		prev := e.v
		m.mu.Unlock()
		if ready != nil {
			select {
			case <-ready:
				m.mu.Lock()
				v := e.v
				m.mu.Unlock()
				return v
			case <-ctx.Done():
				return prev
			}
		}
		return prev
	}
	prev := ""
	if e != nil && e.stamp == stamp {
		prev = e.v
	}
	if ctx.Err() != nil {
		m.mu.Unlock()
		return prev
	}
	e = &memoEntry{v: prev, stamp: stamp, ready: make(chan struct{})}
	m.m[key] = e
	m.mu.Unlock()

	v, err := ask()

	m.mu.Lock()
	if err == nil && v != "" {
		e.v = v
		e.until = time.Now().Add(okTTL)
	} else {
		e.until = time.Now().Add(failTTL)
	}
	close(e.ready)
	e.ready = nil
	out := e.v
	m.mu.Unlock()
	return out
}

func (m *memo) forget(key string) {
	m.mu.Lock()
	if e := m.m[key]; e != nil && e.ready == nil {
		delete(m.m, key)
	}
	m.mu.Unlock()
}

func (m *memo) expireAll() {
	m.mu.Lock()
	for _, e := range m.m {
		if e.ready == nil {
			e.until = time.Time{}
		}
	}
	m.mu.Unlock()
}
