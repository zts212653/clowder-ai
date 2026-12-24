package runtime

import (
	"context"
	"io"
	"sync"
	"testing"
	"time"
)

type discardWriteCloser struct {
	mu     sync.Mutex
	closed bool
}

func (d *discardWriteCloser) Write(p []byte) (int, error) {
	d.mu.Lock()
	defer d.mu.Unlock()
	if d.closed {
		return 0, io.ErrClosedPipe
	}
	return len(p), nil
}

func (d *discardWriteCloser) Close() error {
	d.mu.Lock()
	d.closed = true
	d.mu.Unlock()
	return nil
}

func TestJSONRPCConnStartCallConcurrentCloseNoRace(t *testing.T) {
	t.Parallel()
	for i := 0; i < 64; i++ {
		c := &jsonrpcConn{
			stdin:   &discardWriteCloser{},
			pending: map[int64]pendingRPC{},
		}

		start := make(chan struct{})
		var wg sync.WaitGroup
		wg.Add(2)

		go func() {
			defer wg.Done()
			<-start
			c.Close()
		}()

		go func() {
			defer wg.Done()
			<-start
			ch, cleanup, err := c.StartCall("initialize", map[string]any{"protocolVersion": 1})
			if err != nil {
				return
			}
			defer cleanup()
			select {
			case <-ch:
			case <-time.After(2 * time.Second):
				t.Errorf("pending call blocked after Close")
			}
		}()

		close(start)
		wg.Wait()
	}
}

func TestPiRunHandleRequestConcurrentCloseNoRace(t *testing.T) {
	t.Parallel()
	for i := 0; i < 64; i++ {
		h := &piRunHandle{
			stdin:   &discardWriteCloser{},
			pending: map[string]chan piRPCResponse{},
		}

		start := make(chan struct{})
		var wg sync.WaitGroup
		wg.Add(2)

		go func() {
			defer wg.Done()
			<-start
			h.closeStdin()
		}()

		go func() {
			defer wg.Done()
			<-start
			ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
			defer cancel()
			_, err := h.request(ctx, "get_state", nil)
			if err == nil {
				t.Errorf("expected request to fail on closed handle")
			}
		}()

		close(start)
		wg.Wait()
	}
}
