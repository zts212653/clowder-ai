package friends

import (
	"bytes"
	"context"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"sort"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/relay"
)

const (
	lanPacketPath        = "/friends/v1/packet"
	lanBundlePath        = "/friends/v1/bundle"
	lanTunnelPath        = "/friends/v1/tunnel"
	lanTunnelStreamPath  = "/friends/v1/tunnel/stream"
	lanHeaderMarker      = "X-Clowder-Friends"
	lanDialTimeout       = 400 * time.Millisecond
	lanProbeGrace        = 25 * time.Millisecond
	lanRequestTimeout    = 3 * time.Second
	lanBundleIdleTimeout = 60 * time.Second
	lanIdleRefreshStep   = 2 * time.Second
)

// activityDeadlineReader extends the HTTP connection's read deadline whenever bytes make
// forward progress so multi-GB direct LAN streams never hit a fixed total-duration ceiling
// while stalled peers still time out within lanBundleIdleTimeout.
type activityDeadlineReader struct {
	r           io.Reader
	setDeadline func(time.Time) error
	idle        time.Duration
	lastRefresh time.Time
}

func (a *activityDeadlineReader) Read(p []byte) (int, error) {
	n, err := a.r.Read(p)
	if n > 0 && a.setDeadline != nil {
		now := time.Now()
		step := lanIdleRefreshStep
		if q := a.idle / 4; q > 0 && q < step {
			step = q
		}
		if now.Sub(a.lastRefresh) >= step {
			a.lastRefresh = now
			_ = a.setDeadline(now.Add(a.idle))
		}
	}
	return n, err
}

// idleDeadlineConn refreshes BOTH read and write deadlines (via SetDeadline) whenever
// either direction makes forward progress. Go's http.Transport concurrently blocks readLoop
// waiting for the response ACK while writeLoop streams a multi-GB request body; refreshing
// only the write deadline would otherwise trigger a false read timeout after idle seconds.
type idleDeadlineConn struct {
	net.Conn
	idle         time.Duration
	mu           sync.Mutex
	lastActivity time.Time
}

func (c *idleDeadlineConn) bump(force bool) {
	step := lanIdleRefreshStep
	if q := c.idle / 4; q > 0 && q < step {
		step = q
	}
	c.mu.Lock()
	now := time.Now()
	if force || c.lastActivity.IsZero() || now.Sub(c.lastActivity) >= step {
		c.lastActivity = now
		_ = c.Conn.SetDeadline(now.Add(c.idle))
	}
	c.mu.Unlock()
}

func (c *idleDeadlineConn) Read(p []byte) (int, error) {
	c.bump(false)
	n, err := c.Conn.Read(p)
	if n > 0 {
		c.bump(false)
	}
	return n, err
}

func (c *idleDeadlineConn) Write(p []byte) (int, error) {
	c.bump(false)
	n, err := c.Conn.Write(p)
	if n > 0 {
		c.bump(false)
	}
	return n, err
}

// Automatic discovery is limited to private IPv4 and CGNAT (including Tailscale).
func isUsableLANIPv4(ip net.IP) bool {
	v4 := ip.To4()
	return v4 != nil && (v4.IsPrivate() || (v4[0] == 100 && v4[1] >= 64 && v4[1] <= 127))
}

// filterLANAddrsExcluding removes addresses belonging to exclude (e.g. local listener addresses)
// and any RFC 2544 fake-IP addresses learned from older peers.
func filterLANAddrsExcluding(addrs, exclude []string) []string {
	if len(addrs) == 0 {
		return nil
	}
	excl := make(map[string]struct{}, len(exclude))
	for _, e := range exclude {
		if n := normalizeLANAddr(e); n != "" {
			excl[n] = struct{}{}
		}
	}
	out := make([]string, 0, len(addrs))
	for _, raw := range addrs {
		n := normalizeLANAddr(raw)
		if n == "" {
			continue
		}
		if _, skip := excl[n]; skip {
			continue
		}
		if host, _, err := net.SplitHostPort(n); err == nil {
			if ip4 := net.ParseIP(host).To4(); ip4 != nil && ip4[0] == 198 && (ip4[1] == 18 || ip4[1] == 19) {
				continue
			}
		}
		out = append(out, n)
	}
	return out
}

// DetectLocalLANAddrs enumerates non-loopback, non-link-local IPv4 addresses on this machine
// (LAN 192.168/10/172.16-31 and VPN/Tailscale 100.64-127 ranges) formatted as ip:port.
func DetectLocalLANAddrs(port int) []string {
	if port <= 0 {
		return nil
	}
	ifaces, err := net.Interfaces()
	if err != nil {
		return nil
	}
	var addrs []string
	seen := make(map[string]struct{})
	for _, iface := range ifaces {
		if iface.Flags&net.FlagUp == 0 || iface.Flags&net.FlagLoopback != 0 {
			continue
		}
		ifAddrs, err := iface.Addrs()
		if err != nil {
			continue
		}
		for _, a := range ifAddrs {
			var ip net.IP
			switch v := a.(type) {
			case *net.IPNet:
				ip = v.IP
			case *net.IPAddr:
				ip = v.IP
			}
			if !isUsableLANIPv4(ip) {
				continue
			}
			ip4 := ip.To4()
			hostPort := net.JoinHostPort(ip4.String(), strconv.Itoa(port))
			if _, dup := seen[hostPort]; dup {
				continue
			}
			seen[hostPort] = struct{}{}
			addrs = append(addrs, hostPort)
		}
	}
	sort.Slice(addrs, func(i, j int) bool {
		pi := lanAddrPriority(addrs[i])
		pj := lanAddrPriority(addrs[j])
		if pi != pj {
			return pi < pj
		}
		return addrs[i] < addrs[j]
	})
	return addrs
}

func lanAddrPriority(hostPort string) int {
	host, _, err := net.SplitHostPort(hostPort)
	if err != nil {
		return 9
	}
	ip := net.ParseIP(host).To4()
	if ip == nil {
		return 9
	}
	switch {
	case ip[0] == 192 && ip[1] == 168:
		return 0
	case ip[0] == 10:
		return 1
	case ip[0] == 100 && ip[1] >= 64 && ip[1] <= 127:
		return 2 // Tailscale / CGNAT mesh beats Docker/WSL 172.16-31 virtual bridges
	case ip[0] == 172 && ip[1] >= 16 && ip[1] <= 31:
		return 3
	default:
		return 4
	}
}

type lanServer struct {
	ln     net.Listener
	srv    *http.Server
	host   string
	port   int
	cancel context.CancelFunc
	done   chan struct{}
}

// lanListenHostFor returns loopback during `go test` so ephemeral test binaries
// do not trigger Windows Defender Firewall prompts on 0.0.0.0 binds.
func lanListenHostFor(inTest bool) string {
	if inTest {
		return "127.0.0.1"
	}
	return "0.0.0.0"
}

// listenLAN binds the isolated LAN thin listener. When binding wildcard 0.0.0.0
// on a fixed port, it first probes 127.0.0.1:<port> so Windows/macOS cannot
// coexist a 0.0.0.0:<port> listener alongside an already-occupied loopback port.
func listenLAN(host string, port int) (net.Listener, error) {
	if host == "0.0.0.0" && port > 0 {
		probe, err := net.Listen("tcp4", fmt.Sprintf("127.0.0.1:%d", port))
		if err != nil {
			return nil, fmt.Errorf("loopback port %d already in use: %w", port, err)
		}
		_ = probe.Close()
	}
	return net.Listen("tcp4", fmt.Sprintf("%s:%d", host, port))
}

func startLANServer(port int, onPacket func(ctx context.Context, raw []byte) ([]byte, int, error)) (*lanServer, error) {
	return startLANServerWithTunnel(port, onPacket, nil)
}

func startLANServerWithTunnel(
	port int,
	onPacket func(ctx context.Context, raw []byte) ([]byte, int, error),
	onTunnel http.HandlerFunc,
) (*lanServer, error) {
	host := lanListenHostFor(testing.Testing())
	ln, err := listenLAN(host, port)
	if err != nil {
		return nil, err
	}
	actualPort := port
	if tcpAddr, ok := ln.Addr().(*net.TCPAddr); ok {
		actualPort = tcpAddr.Port
	}

	mux := http.NewServeMux()
	if onTunnel != nil {
		mux.HandleFunc("GET "+lanTunnelPath, func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set(lanHeaderMarker, "1")
			onTunnel(w, r)
		})
		mux.HandleFunc("GET "+lanTunnelStreamPath, func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set(lanHeaderMarker, "1")
			onTunnel(w, r)
		})
	}
	mux.HandleFunc("POST "+lanPacketPath, func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set(lanHeaderMarker, "1")
		body, err := io.ReadAll(io.LimitReader(r.Body, maxWirePacketBytes+1))
		if err != nil || len(body) == 0 || len(body) > maxWirePacketBytes {
			http.Error(w, "invalid packet", http.StatusBadRequest)
			return
		}
		respBytes, statusCode, err := onPacket(r.Context(), body)
		if err != nil {
			if statusCode == 0 {
				statusCode = http.StatusForbidden
			}
			http.Error(w, err.Error(), statusCode)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write(respBytes)
	})
	mux.HandleFunc("POST "+lanBundlePath, func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set(lanHeaderMarker, "1")
		rc := http.NewResponseController(w)
		_ = rc.SetReadDeadline(time.Now().Add(lanBundleIdleTimeout))
		_ = rc.SetWriteDeadline(time.Time{})

		bodyReader := &activityDeadlineReader{
			r:           r.Body,
			setDeadline: rc.SetReadDeadline,
			idle:        lanBundleIdleTimeout,
			lastRefresh: time.Now(),
		}

		var lenBuf [4]byte
		if _, err := io.ReadFull(bodyReader, lenBuf[:]); err != nil {
			http.Error(w, "invalid bundle header", http.StatusBadRequest)
			return
		}
		packetLen := binary.BigEndian.Uint32(lenBuf[:])
		if packetLen == 0 || packetLen > maxWirePacketBytes {
			http.Error(w, "invalid bundle packet length", http.StatusBadRequest)
			return
		}
		rawPacket := make([]byte, packetLen)
		if _, err := io.ReadFull(bodyReader, rawPacket); err != nil {
			http.Error(w, "invalid bundle packet", http.StatusBadRequest)
			return
		}
		if !relay.IsPeerFileMessage(rawPacket) {
			http.Error(w, "bundle requires file_message packet", http.StatusBadRequest)
			return
		}

		ctx := withLANBundleStream(r.Context(), &lanBundleStream{r: bodyReader})
		respBytes, statusCode, err := onPacket(ctx, rawPacket)
		_ = rc.SetWriteDeadline(time.Now().Add(lanBundleIdleTimeout))
		if err != nil {
			if statusCode == 0 {
				statusCode = http.StatusForbidden
			}
			http.Error(w, err.Error(), statusCode)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write(respBytes)
	})

	baseCtx, cancel := context.WithCancel(context.Background())
	srv := &http.Server{
		Handler:           mux,
		BaseContext:       func(net.Listener) context.Context { return baseCtx },
		ReadHeaderTimeout: 5 * time.Second,
		ReadTimeout:       10 * time.Second,
		WriteTimeout:      12 * time.Second,
	}
	srv.SetKeepAlivesEnabled(false)
	done := make(chan struct{})
	go func() {
		defer close(done)
		_ = srv.Serve(ln)
	}()
	return &lanServer{ln: ln, srv: srv, host: host, port: actualPort, cancel: cancel, done: done}, nil
}

func (l *lanServer) Close() {
	if l == nil {
		return
	}
	if l.cancel != nil {
		l.cancel()
	}
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	if err := l.srv.Shutdown(ctx); err != nil {
		_ = l.srv.Close()
	}
	_ = l.ln.Close()
	if l.done != nil {
		<-l.done
	}
}

// Only the local user can opt into DNS, loopback or public addresses via
// ManualLANAddrs. Remote announcements are limited to LAN/VPN IPv4 endpoints.
func candidateLANAddrs(f Friend) []string {
	return candidateLANAddrsFor(f.ManualLANAddrs, f.LANAddrs)
}

func candidateNodeLANAddrs(n relay.OwnedNode) []string {
	return candidateLANAddrsFor(n.ManualLANAddrs, n.LANAddrs)
}

func candidateLANAddrsFor(manual, remote []string) []string {
	combined := append([]string(nil), manual...)
	for _, addr := range remote {
		host, port, err := net.SplitHostPort(addr)
		ip := net.ParseIP(host)
		n, perr := strconv.ParseUint(port, 10, 16)
		if err != nil || perr != nil || n == 0 {
			continue
		}
		if isUsableLANIPv4(ip) {
			combined = append(combined, addr)
		}
	}
	return cleanAddrList(combined)
}

func rejectLANRedirect(_ *http.Request, _ []*http.Request) error {
	return errors.New("redirects are not allowed for LAN requests")
}

var lanHTTPClient = &http.Client{
	CheckRedirect: rejectLANRedirect,
	Transport: &http.Transport{
		DialContext: (&net.Dialer{
			Timeout:   lanDialTimeout,
			KeepAlive: 30 * time.Second,
		}).DialContext,
		ResponseHeaderTimeout: 2500 * time.Millisecond,
		DisableKeepAlives:     true,
	},
}

var lanFileHTTPClient = &http.Client{
	Transport: &http.Transport{
		DialContext: func(ctx context.Context, network, addr string) (net.Conn, error) {
			d := net.Dialer{Timeout: lanDialTimeout, KeepAlive: 30 * time.Second}
			c, err := d.DialContext(ctx, network, addr)
			if err != nil {
				return nil, err
			}
			return &idleDeadlineConn{Conn: c, idle: lanBundleIdleTimeout}, nil
		},
		DisableKeepAlives: true,
	},
	CheckRedirect: rejectLANRedirect,
}

func sendLANBundle(
	ctx context.Context,
	hostPort string,
	rawPacket []byte,
	files []preparedPeerFile,
) ([]byte, time.Duration, error) {
	hp := normalizeLANAddr(hostPort)
	if hp == "" {
		return nil, 0, errors.New("invalid lan address")
	}

	totalLen := int64(4 + len(rawPacket))
	for _, pf := range files {
		totalLen += 8 + pf.cipherSize
	}

	pr, pw := io.Pipe()
	streamDone := make(chan struct{})
	go func() {
		defer close(streamDone)
		var pktHdr [4]byte
		binary.BigEndian.PutUint32(pktHdr[:], uint32(len(rawPacket)))
		if _, err := pw.Write(pktHdr[:]); err != nil {
			_ = pw.CloseWithError(err)
			return
		}
		if _, err := pw.Write(rawPacket); err != nil {
			_ = pw.CloseWithError(err)
			return
		}
		for _, pf := range files {
			var segHdr [8]byte
			binary.BigEndian.PutUint64(segHdr[:], uint64(pf.cipherSize))
			if _, err := pw.Write(segHdr[:]); err != nil {
				_ = pw.CloseWithError(err)
				return
			}
			if pf.tmpPath != "" {
				f, err := os.Open(pf.tmpPath)
				if err != nil {
					_ = pw.CloseWithError(err)
					return
				}
				n, copyErr := io.Copy(pw, io.LimitReader(f, pf.cipherSize))
				_ = f.Close()
				if copyErr != nil {
					_ = pw.CloseWithError(copyErr)
					return
				}
				if n != pf.cipherSize {
					_ = pw.CloseWithError(errors.New("encrypted file length mismatch"))
					return
				}
				continue
			}
			// Zero-temp-file direct LAN streaming encryption: encrypt source directly into the wire pipe.
			src, err := os.Open(pf.srcPath)
			if err != nil {
				_ = pw.CloseWithError(err)
				return
			}
			encRes, encErr := EncryptFileStreamV1WithKey(io.LimitReader(src, pf.ref.Size+1), pw, pf.keyRaw, pf.nonceRaw)
			_ = src.Close()
			if encErr != nil {
				_ = pw.CloseWithError(encErr)
				return
			}
			if encRes.PlainSize != pf.ref.Size || encRes.PlainSHA256 != pf.ref.SHA256 || encRes.CipherSize != pf.cipherSize {
				_ = pw.CloseWithError(errors.New("待发附件已变更，请重新发送"))
				return
			}
		}
		_ = pw.Close()
	}()
	defer func() {
		_ = pr.Close()
		<-streamDone
	}()

	start := time.Now()
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, "http://"+hp+lanBundlePath, pr)
	if err != nil {
		return nil, 0, err
	}
	req.ContentLength = totalLen
	req.Header.Set("Content-Type", "application/octet-stream")

	resp, err := lanFileHTTPClient.Do(req)
	if err != nil {
		return nil, 0, err
	}
	defer resp.Body.Close()

	isClowder := strings.TrimSpace(resp.Header.Get(lanHeaderMarker)) == "1"
	body, err := io.ReadAll(io.LimitReader(resp.Body, maxWirePacketBytes))
	if err != nil {
		return nil, 0, err
	}
	if resp.StatusCode != http.StatusOK {
		msg := strings.TrimSpace(string(body))
		if msg == "" {
			msg = fmt.Sprintf("http %d", resp.StatusCode)
		}
		return nil, 0, &lanHTTPError{status: resp.StatusCode, msg: msg, isClowder: isClowder}
	}
	if !isClowder {
		return nil, 0, errors.New("unexpected non-clowder response on lan bundle endpoint")
	}
	return body, time.Since(start), nil
}

func tryLANBundleAddrs(
	ctx context.Context,
	addrs []string,
	rawPacket []byte,
	files []preparedPeerFile,
	verifyResp func([]byte) error,
) ([]byte, time.Duration, string, error) {
	if len(addrs) == 0 {
		return nil, 0, "", errors.New("no lan addresses")
	}
	candidates := rankReachableLANAddrs(ctx, addrs)
	if len(candidates) == 0 {
		return nil, 0, "", errors.New("no reachable lan addresses")
	}

	var lastErr error
	var protocolErr error
	for _, addr := range candidates {
		resp, dur, err := sendLANBundle(ctx, addr, rawPacket, files)
		if err != nil {
			var httpErr *lanHTTPError
			if errors.As(err, &httpErr) && httpErr.isClowder {
				if httpErr.status == http.StatusTooManyRequests || httpErr.status == http.StatusRequestEntityTooLarge {
					return nil, dur, addr, err
				}
				if (httpErr.status == http.StatusForbidden || httpErr.status == http.StatusBadRequest) && protocolErr == nil {
					protocolErr = err
				}
			}
			lastErr = err
			continue
		}
		if verifyResp != nil {
			if verr := verifyResp(resp); verr != nil {
				lastErr = verr
				continue
			}
		}
		return resp, dur, addr, nil
	}
	if protocolErr != nil {
		return nil, 0, "", protocolErr
	}
	if lastErr == nil {
		lastErr = errors.New("lan bundle delivery failed")
	}
	return nil, 0, "", lastErr
}

func sendLANPacket(ctx context.Context, hostPort string, rawPacket []byte) ([]byte, time.Duration, error) {
	hp := normalizeLANAddr(hostPort)
	if hp == "" {
		return nil, 0, errors.New("invalid lan address")
	}
	reqCtx, cancel := context.WithTimeout(ctx, lanRequestTimeout)
	defer cancel()

	start := time.Now()
	req, err := http.NewRequestWithContext(reqCtx, http.MethodPost, "http://"+hp+lanPacketPath, bytes.NewReader(rawPacket))
	if err != nil {
		return nil, 0, err
	}
	req.Header.Set("Content-Type", "application/json")

	resp, err := lanHTTPClient.Do(req)
	if err != nil {
		return nil, 0, err
	}
	defer resp.Body.Close()

	isClowder := strings.TrimSpace(resp.Header.Get(lanHeaderMarker)) == "1"
	body, err := io.ReadAll(io.LimitReader(resp.Body, maxWirePacketBytes))
	if err != nil {
		return nil, 0, err
	}
	if resp.StatusCode != http.StatusOK {
		msg := strings.TrimSpace(string(body))
		if msg == "" {
			msg = fmt.Sprintf("http %d", resp.StatusCode)
		}
		return nil, 0, &lanHTTPError{status: resp.StatusCode, msg: msg, isClowder: isClowder}
	}
	return body, time.Since(start), nil
}

type lanHTTPError struct {
	status    int
	msg       string
	isClowder bool
}

func (e *lanHTTPError) Error() string { return e.msg }

// rankReachableLANAddrs probes TCP reachability in parallel with a tight timeout
// without sending any application payload, returning reachable addresses fastest-first.
func rankReachableLANAddrs(ctx context.Context, addrs []string) []string {
	return rankReachableLANAddrsWithDial(ctx, addrs, func(pctx context.Context, target string) error {
		d := net.Dialer{Timeout: lanDialTimeout}
		c, err := d.DialContext(pctx, "tcp4", target)
		if err != nil {
			return err
		}
		_ = c.Close()
		return nil
	})
}

func rankReachableLANAddrsWithDial(ctx context.Context, addrs []string, dial func(context.Context, string) error) []string {
	if len(addrs) <= 1 {
		return addrs
	}
	probeCtx, cancel := context.WithTimeout(ctx, lanDialTimeout)
	defer cancel()

	type probeRes struct {
		addr string
		ok   bool
	}
	ch := make(chan probeRes, len(addrs))
	for _, raw := range addrs {
		a := normalizeLANAddr(raw)
		if a == "" {
			ch <- probeRes{ok: false}
			continue
		}
		go func(target string) {
			if err := dial(probeCtx, target); err != nil {
				ch <- probeRes{addr: target, ok: false}
				return
			}
			ch <- probeRes{addr: target, ok: true}
		}(a)
	}

	var reachable []string
	var graceTimer *time.Timer
	var graceCh <-chan time.Time
	defer func() {
		if graceTimer != nil {
			graceTimer.Stop()
		}
	}()
	for i := 0; i < len(addrs); i++ {
		select {
		case res := <-ch:
			if res.ok {
				reachable = append(reachable, res.addr)
				if graceTimer == nil && i+1 < len(addrs) {
					graceTimer = time.NewTimer(lanProbeGrace)
					graceCh = graceTimer.C
				}
			}
		case <-graceCh:
			return reachable
		}
	}
	return reachable
}

// tryLANAddrs probes candidate LAN addresses by TCP reachability first and then sends
// the encrypted packet sequentially to ONE address at a time (never fanning out live
// payloads to multiple addresses). Responses must pass verifyResp (signature + reqId
// binding) before being accepted; unauthenticated 200/404 responses fall through to
// the next address or blind relay.
func tryLANAddrs(ctx context.Context, addrs []string, rawPacket []byte, verifyResp func([]byte) error) ([]byte, time.Duration, string, error) {
	if len(addrs) == 0 {
		return nil, 0, "", errors.New("no lan addresses")
	}
	candidates := rankReachableLANAddrs(ctx, addrs)
	if len(candidates) == 0 {
		return nil, 0, "", errors.New("no reachable lan addresses")
	}

	var lastErr error
	for _, addr := range candidates {
		resp, dur, err := sendLANPacket(ctx, addr, rawPacket)
		if err != nil {
			var httpErr *lanHTTPError
			// 403/400 on a LAN IP may come from a different Clowder instance colliding on the
			// same private subnet (e.g. two LANs both using 192.168.1.x:18991) or a stale DHCP IP,
			// so keep trying remaining LAN candidates and fall back to the authenticated blind relay.
			// Only 429 (rate limited) is an unambiguous stop.
			if errors.As(err, &httpErr) && httpErr.isClowder && httpErr.status == http.StatusTooManyRequests {
				return nil, dur, addr, err
			}
			lastErr = err
			continue
		}
		if verifyResp != nil {
			if verr := verifyResp(resp); verr != nil {
				// Unrelated HTTP 200 (wrong service on stale LAN IP) — try next candidate or relay.
				lastErr = verr
				continue
			}
		}
		return resp, dur, addr, nil
	}
	if lastErr == nil {
		lastErr = errors.New("lan delivery failed")
	}
	return nil, 0, "", lastErr
}
