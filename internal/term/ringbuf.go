package term

import "sync"

// ringBuffer stores the most recent capacity bytes of PTY output for tab re-attach replay.
type ringBuffer struct {
	mu    sync.Mutex
	buf   []byte
	start int
	size  int
}

func newRingBuffer(capacity int) *ringBuffer {
	return &ringBuffer{buf: make([]byte, capacity)}
}

func (r *ringBuffer) Write(p []byte) {
	if len(p) == 0 {
		return
	}
	r.mu.Lock()
	defer r.mu.Unlock()

	capN := len(r.buf)
	if len(p) >= capN {
		copy(r.buf, p[len(p)-capN:])
		r.start = 0
		r.size = capN
		return
	}

	writePos := (r.start + r.size) % capN
	first := min(len(p), capN-writePos)
	copy(r.buf[writePos:], p[:first])
	if first < len(p) {
		copy(r.buf[0:], p[first:])
	}

	if r.size+len(p) > capN {
		overflow := r.size + len(p) - capN
		r.start = (r.start + overflow) % capN
		r.size = capN
	} else {
		r.size += len(p)
	}
}

func (r *ringBuffer) Bytes() []byte {
	r.mu.Lock()
	defer r.mu.Unlock()

	if r.size == 0 {
		return nil
	}
	out := make([]byte, r.size)
	first := min(r.size, len(r.buf)-r.start)
	copy(out, r.buf[r.start:r.start+first])
	if first < r.size {
		copy(out[first:], r.buf[:r.size-first])
	}
	return out
}

func (r *ringBuffer) Clear() {
	r.mu.Lock()
	r.start = 0
	r.size = 0
	r.mu.Unlock()
}
