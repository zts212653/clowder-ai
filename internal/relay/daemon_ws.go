package relay

import (
	"context"
	"encoding/base64"
	"errors"
	"io"
	"sync"

	"github.com/coder/websocket"
)

const (
	tunnelWSQueueSize  = 64
	tunnelWSMaxPayload = 64 * 1024
)

type ownedNodeTunnelCtxKey struct{}

// IsOwnedNodeTunnel reports whether a tunneled request came from a mutually-paired
// same-sovereignty computer (Nodes[]), granting full desktop parity control.
func IsOwnedNodeTunnel(ctx context.Context) bool {
	if !IsRemoteTunnel(ctx) {
		return false
	}
	v, _ := ctx.Value(ownedNodeTunnelCtxKey{}).(bool)
	return v
}

// WithOwnedNodeTunnel marks ctx as originating from an authenticated same-sovereignty computer.
func WithOwnedNodeTunnel(ctx context.Context) context.Context {
	return context.WithValue(ctx, ownedNodeTunnelCtxKey{}, true)
}

// IsRestrictedRemoteTunnel reports whether a request arrived from a non-owned remote client
// (such as a paired phone or mobile web browser) subject to the mobile allowlist restrictions.
func IsRestrictedRemoteTunnel(ctx context.Context) bool {
	return IsRemoteTunnel(ctx) && !IsOwnedNodeTunnel(ctx)
}

// TunnelWSConn represents a multiplexed bidirectional message channel inside an E2EE tunnel.
type TunnelWSConn interface {
	Read(ctx context.Context) (binary bool, data []byte, err error)
	Write(ctx context.Context, binary bool, data []byte) error
	Close(reason string)
}

// TunnelWSHandler serves an allowlisted bidirectional stream (such as an interactive PTY terminal)
// over an authenticated same-sovereignty E2EE tunnel.
type TunnelWSHandler func(ctx context.Context, path string, conn TunnelWSConn)

// SetTunnelWSHandler registers the handler for multiplexed bidirectional streams (e.g. PTY terminals)
// opened by authenticated same-sovereignty desktop nodes.
func (m *Manager) SetTunnelWSHandler(fn TunnelWSHandler) {
	m.mu.Lock()
	m.wsHandler = fn
	m.mu.Unlock()
}

type tunnelWSPacket struct {
	binary bool
	data   []byte
}

type tunnelWSConn struct {
	id         string
	connCtx    context.Context
	cancel     context.CancelFunc
	sendFrame  func(TunnelFrame) error
	inCh       chan tunnelWSPacket
	done       chan struct{}
	closeOnce  sync.Once
	notifyOnce sync.Once
}

func newTunnelWSConn(connCtx context.Context, id string, sendFrame func(TunnelFrame) error) (*tunnelWSConn, context.Context) {
	wsCtx, cancel := context.WithCancel(connCtx)
	return &tunnelWSConn{
		id:        id,
		connCtx:   connCtx,
		cancel:    cancel,
		sendFrame: sendFrame,
		inCh:      make(chan tunnelWSPacket, tunnelWSQueueSize),
		done:      make(chan struct{}),
	}, wsCtx
}

func (c *tunnelWSConn) pushIncoming(pkt tunnelWSPacket) bool {
	select {
	case <-c.done:
		return false
	case c.inCh <- pkt:
		return true
	default:
		// Drop slow/stalled reader to prevent blocking the shared tunnel read loop.
		c.closeLocal()
		return false
	}
}

func (c *tunnelWSConn) closeLocal() {
	c.closeOnce.Do(func() {
		c.cancel()
		close(c.done)
	})
}

func (c *tunnelWSConn) Read(ctx context.Context) (bool, []byte, error) {
	select {
	case pkt := <-c.inCh:
		return pkt.binary, pkt.data, nil
	case <-c.done:
		return false, nil, io.EOF
	case <-ctx.Done():
		return false, nil, ctx.Err()
	}
}

func (c *tunnelWSConn) Write(ctx context.Context, binary bool, data []byte) error {
	select {
	case <-c.done:
		return io.EOF
	case <-ctx.Done():
		return ctx.Err()
	default:
	}
	if len(data) == 0 {
		return c.sendFrame(TunnelFrame{Type: "ws_msg", ID: c.id, Binary: binary})
	}
	if !binary {
		return c.sendFrame(TunnelFrame{
			Type:    "ws_msg",
			ID:      c.id,
			Binary:  false,
			BodyB64: base64.StdEncoding.EncodeToString(data),
		})
	}
	for len(data) > 0 {
		n := len(data)
		if n > tunnelWSMaxPayload {
			n = tunnelWSMaxPayload
		}
		if err := c.sendFrame(TunnelFrame{
			Type:    "ws_msg",
			ID:      c.id,
			Binary:  true,
			BodyB64: base64.StdEncoding.EncodeToString(data[:n]),
		}); err != nil {
			return err
		}
		data = data[n:]
	}
	return nil
}

func (c *tunnelWSConn) Close(reason string) {
	c.closeLocal()
	c.notifyOnce.Do(func() {
		_ = c.sendFrame(TunnelFrame{Type: "ws_close", ID: c.id, Error: reason})
	})
}

func (m *Manager) dispatchWS(ctx context.Context, conn *websocket.Conn, sess *daemonSession, tf TunnelFrame, work *sync.WaitGroup) {
	if tf.ID == "" || !sess.isOwnedNode || !IsAllowedOwnedNodeWSPath(tf.Path) {
		work.Go(func() {
			_ = m.sendEncryptedFrame(ctx, conn, sess, TunnelFrame{Type: "ws_close", ID: tf.ID, Error: "forbidden"})
		})
		return
	}
	m.mu.RLock()
	handler := m.wsHandler
	m.mu.RUnlock()
	if handler == nil {
		work.Go(func() {
			_ = m.sendEncryptedFrame(ctx, conn, sess, TunnelFrame{Type: "ws_close", ID: tf.ID, Error: "unavailable"})
		})
		return
	}

	// Register wc synchronously on the ordered decrypt loop BEFORE launching the handler
	// goroutine so an immediately following ws_msg / ws_close frame can never race ahead
	// of ws_open and be dropped.
	wc, wsCtx := newTunnelWSConn(ctx, tf.ID, func(frame TunnelFrame) error {
		return m.sendEncryptedFrame(ctx, conn, sess, frame)
	})
	reqCtx := WithOwnedNodeTunnel(WithRemoteClientID(WithRemoteTunnel(wsCtx), sess.clientID))
	if sess.isDirect {
		reqCtx = WithDirectTunnel(reqCtx)
	}

	sess.mu.Lock()
	if sess.closed {
		sess.mu.Unlock()
		wc.closeLocal()
		return
	}
	if sess.wsConns == nil {
		sess.wsConns = make(map[string]*tunnelWSConn)
	}
	if prev := sess.wsConns[tf.ID]; prev != nil {
		prev.closeLocal()
	}
	sess.wsConns[tf.ID] = wc
	sess.mu.Unlock()

	work.Go(func() {
		defer func() {
			sess.mu.Lock()
			if sess.wsConns != nil && sess.wsConns[tf.ID] == wc {
				delete(sess.wsConns, tf.ID)
			}
			sess.mu.Unlock()
			wc.Close("")
		}()
		handler(reqCtx, tf.Path, wc)
	})
}

func (m *Manager) handleWSMsg(sess *daemonSession, tf TunnelFrame) {
	if tf.ID == "" || !sess.isOwnedNode {
		return
	}
	sess.mu.Lock()
	wc := sess.wsConns[tf.ID]
	sess.mu.Unlock()
	if wc == nil {
		return
	}
	var raw []byte
	if tf.BodyB64 != "" {
		dec, err := base64.StdEncoding.DecodeString(tf.BodyB64)
		if err != nil {
			wc.Close("invalid_payload")
			return
		}
		if len(dec) > 256*1024 {
			wc.Close(errors.New("payload_too_large").Error())
			return
		}
		raw = dec
	}
	wc.pushIncoming(tunnelWSPacket{binary: tf.Binary, data: raw})
}

func (m *Manager) handleWSClose(sess *daemonSession, tf TunnelFrame) {
	if tf.ID == "" {
		return
	}
	sess.mu.Lock()
	wc := sess.wsConns[tf.ID]
	if wc != nil {
		delete(sess.wsConns, tf.ID)
	}
	sess.mu.Unlock()
	if wc != nil {
		wc.notifyOnce.Do(func() {}) // Peer initiated close; avoid echoing ws_close back.
		wc.closeLocal()
	}
}
