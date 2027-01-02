//go:build darwin || linux

package handoff

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"time"

	"golang.org/x/sys/unix"
)

// Supported reports whether this platform supports Unix socket FD handover.
func Supported() bool { return true }

// sockRoom keeps Unix socket paths well inside sun_path limits (104B darwin / 108B linux)
// while leaving room for sibling socket names ("s" and "b").
const (
	sockRoom = 100
	// Keep the SCM_RIGHTS frame below macOS's default 8 KiB Unix stream socket
	// buffer so WriteMsgUnix never truncates on large Meta payloads, while still
	// sending small payloads in a single message for older readers.
	handoverFirstChunkMax = 4096
	maxHandoverMetaBytes  = 4 << 20
)

func sockDir() (string, error) {
	var tmp string
	var err error
	for _, root := range []string{"", "/tmp"} {
		if tmp, err = os.MkdirTemp(root, "clowder-ho-"); err != nil {
			continue
		}
		if len(filepath.Join(tmp, "b")) <= sockRoom {
			break
		}
		_ = os.RemoveAll(tmp)
		tmp, err = "", fmt.Errorf("no temp dir with room for unix socket path (%s)", os.TempDir())
	}
	if err != nil {
		return "", err
	}
	if err := os.Chmod(tmp, 0o700); err != nil {
		_ = os.RemoveAll(tmp)
		return "", err
	}
	return tmp, nil
}

// Offer advertises a listening socket for a successor process to take over.
type Offer struct {
	dir     string
	pointer string
	ln      *net.UnixListener
}

// Open creates a private Unix socket and writes handover.json in dataDir.
func Open(dataDir, dataPath string) (*Offer, error) {
	if err := os.MkdirAll(dataDir, 0o755); err != nil {
		return nil, err
	}
	tmp, err := sockDir()
	if err != nil {
		return nil, err
	}
	sock := filepath.Join(tmp, "s")
	ln, err := net.ListenUnix("unix", &net.UnixAddr{Name: sock, Net: "unix"})
	if err != nil {
		_ = os.RemoveAll(tmp)
		return nil, err
	}
	absData := dataPath
	if a, aerr := filepath.Abs(dataPath); aerr == nil {
		absData = a
	}
	o := &Offer{
		dir:     tmp,
		pointer: filepath.Join(dataDir, pointerName),
		ln:      ln,
	}
	b, _ := json.Marshal(pointer{
		PID:      os.Getpid(),
		Sock:     sock,
		DataPath: absData,
		At:       time.Now().UTC(),
	})
	part := o.pointer + ".tmp"
	if err := os.WriteFile(part, b, 0o600); err != nil {
		o.Close()
		return nil, err
	}
	if err := os.Rename(part, o.pointer); err != nil {
		_ = os.Remove(part)
		o.Close()
		return nil, err
	}
	return o, nil
}

// Dir returns the private 0700 directory holding the handover sockets (also used for the drain bridge "b").
func (o *Offer) Dir() string {
	if o == nil {
		return ""
	}
	return o.dir
}

// Withdraw removes handover.json and stops accepting handover connections while
// keeping Dir alive for the drain bridge socket.
func (o *Offer) Withdraw() {
	if o == nil {
		return
	}
	o.removeOwnPointer()
	if o.ln != nil {
		_ = o.ln.Close()
	}
}

// Close removes handover.json, closes the listener, and removes Dir completely.
func (o *Offer) Close() {
	if o == nil {
		return
	}
	o.removeOwnPointer()
	if o.ln != nil {
		_ = o.ln.Close()
	}
	if o.dir != "" {
		_ = os.RemoveAll(o.dir)
	}
}

func (o *Offer) removeOwnPointer() {
	if b, err := os.ReadFile(o.pointer); err == nil {
		var p pointer
		if json.Unmarshal(b, &p) == nil && p.PID == os.Getpid() {
			_ = os.Remove(o.pointer)
		}
	}
}

// Conn represents a successor process connected to an Offer.
type Conn struct {
	c     *net.UnixConn
	r     *bufio.Reader
	Hello Hello
}

// Accept waits until a same-UID successor connects and sends Hello, or ctx ends.
func (o *Offer) Accept(ctx context.Context) (*Conn, error) {
	stop := context.AfterFunc(ctx, func() { _ = o.ln.SetDeadline(time.Now()) })
	defer stop()
	for {
		c, err := o.ln.AcceptUnix()
		if err != nil {
			if ctx.Err() != nil {
				return nil, ctx.Err()
			}
			return nil, err
		}
		if !ownUser(c) {
			_ = c.Close()
			continue
		}
		_ = c.SetReadDeadline(time.Now().Add(10 * time.Second))
		r := bufio.NewReader(c)
		line, err := r.ReadBytes('\n')
		var h Hello
		if err != nil || json.Unmarshal(line, &h) != nil || h.PID <= 0 {
			_ = c.Close()
			continue
		}
		_ = c.SetReadDeadline(time.Time{})
		return &Conn{c: c, r: r, Hello: h}, nil
	}
}

// Give sends the listening TCP socket file descriptor (obtained via TCPListener.File())
// together with Meta. Uses SyscallConn (not Fd()) so the shared open file description
// stays non-blocking and never blocks the predecessor's Accept loop on Close.
func (c *Conn) Give(f *os.File, m Meta) error {
	b, err := json.Marshal(m)
	if err != nil {
		return err
	}
	b = append(b, '\n')
	rc, err := f.SyscallConn()
	if err != nil {
		return err
	}
	var fd int
	if err := rc.Control(func(p uintptr) { fd = int(p) }); err != nil {
		return err
	}
	_ = c.c.SetWriteDeadline(time.Now().Add(10 * time.Second))
	defer func() { _ = c.c.SetWriteDeadline(time.Time{}) }()

	first := b
	if len(first) > handoverFirstChunkMax {
		first = b[:handoverFirstChunkMax]
	}
	n, oobn, err := c.c.WriteMsgUnix(first, unix.UnixRights(fd), nil)
	if err != nil {
		return err
	}
	if n == 0 || oobn == 0 {
		return errors.New("handover socket write truncated")
	}
	if n < len(b) {
		rem := b[n:]
		wn, werr := c.c.Write(rem)
		if werr != nil {
			return werr
		}
		if wn != len(rem) {
			return io.ErrShortWrite
		}
	}
	return nil
}

// AwaitAck waits up to timeout for the successor to confirm it is serving on the listener.
func (c *Conn) AwaitAck(timeout time.Duration) error {
	_ = c.c.SetReadDeadline(time.Now().Add(timeout))
	line, err := c.r.ReadString('\n')
	if err != nil {
		return fmt.Errorf("successor did not acknowledge serving: %w", err)
	}
	if line != ackLine {
		return fmt.Errorf("unexpected successor ack: %q", strings.TrimSpace(line))
	}
	return nil
}

// Close closes the handover control socket.
func (c *Conn) Close() {
	if c != nil && c.c != nil {
		_ = c.c.Close()
	}
}

// Taken is the listener and metadata received by the successor.
type Taken struct {
	Listener net.Listener
	Meta     Meta
	c        *net.UnixConn
}

// Take connects to a fresh Offer in dataDir for dataPath and receives the TCP listener FD.
// Returns (nil, nil) if no fresh handover offer is present.
func Take(dataDir, dataPath string, hello Hello, timeout time.Duration) (*Taken, error) {
	p, ok := readPointer(dataDir, dataPath)
	if !ok {
		return nil, nil
	}
	if timeout <= 0 {
		timeout = 20 * time.Second
	}
	deadline := time.Now().Add(timeout)
	c, err := net.DialTimeout("unix", p.Sock, timeout)
	if err != nil {
		return nil, err
	}
	uc := c.(*net.UnixConn)
	fail := func(err error) (*Taken, error) {
		_ = uc.Close()
		return nil, err
	}
	_ = uc.SetDeadline(deadline)
	b, _ := json.Marshal(hello)
	if _, err := uc.Write(append(b, '\n')); err != nil {
		return fail(err)
	}

	buf := make([]byte, 16*1024)
	oob := make([]byte, unix.CmsgSpace(4))
	n, oobn, _, _, err := uc.ReadMsgUnix(buf, oob)
	if err != nil {
		return fail(err)
	}
	msgs, err := unix.ParseSocketControlMessage(oob[:oobn])
	if err != nil || len(msgs) == 0 {
		return fail(errors.New("no socket control message received during handover"))
	}
	fds, err := unix.ParseUnixRights(&msgs[0])
	if err != nil || len(fds) == 0 {
		return fail(errors.New("no socket fd received during handover"))
	}
	for _, fd := range fds[1:] {
		_ = unix.Close(fd)
	}
	unix.CloseOnExec(fds[0])

	raw := append([]byte(nil), buf[:n]...)
	nl := bytes.IndexByte(raw, '\n')
	for nl < 0 {
		if len(raw) >= maxHandoverMetaBytes {
			_ = unix.Close(fds[0])
			return fail(errors.New("handover metadata exceeds size limit"))
		}
		rn, rerr := uc.Read(buf)
		if rn > 0 {
			raw = append(raw, buf[:rn]...)
			nl = bytes.IndexByte(raw, '\n')
		}
		if nl >= 0 {
			break
		}
		if rerr != nil {
			_ = unix.Close(fds[0])
			return fail(fmt.Errorf("read handover metadata: %w", rerr))
		}
	}

	var m Meta
	if err := json.Unmarshal(bytes.TrimSpace(raw[:nl]), &m); err != nil {
		_ = unix.Close(fds[0])
		return fail(fmt.Errorf("parse handover metadata: %w", err))
	}
	f := os.NewFile(uintptr(fds[0]), "clowder-handover-listener")
	ln, err := net.FileListener(f)
	_ = f.Close()
	if err != nil {
		return fail(err)
	}
	_ = uc.SetDeadline(time.Time{})
	return &Taken{Listener: ln, Meta: m, c: uc}, nil
}

// Ack signals to the predecessor that the successor is now serving on Listener.
func (t *Taken) Ack() error {
	if t == nil || t.c == nil {
		return nil
	}
	_ = t.c.SetWriteDeadline(time.Now().Add(5 * time.Second))
	_, err := t.c.Write([]byte(ackLine))
	_ = t.c.Close()
	return err
}

// Close closes the handover connection without acknowledging (predecessor keeps serving).
func (t *Taken) Close() {
	if t != nil && t.c != nil {
		_ = t.c.Close()
	}
}

func ownUser(c *net.UnixConn) bool {
	raw, err := c.SyscallConn()
	if err != nil {
		return false
	}
	uid := -1
	_ = raw.Control(func(fd uintptr) { uid = peerUID(int(fd)) })
	return uid == os.Getuid()
}

func processAlive(pid int) bool {
	if pid <= 0 {
		return false
	}
	err := syscall.Kill(pid, 0)
	return err == nil || errors.Is(err, syscall.EPERM)
}
