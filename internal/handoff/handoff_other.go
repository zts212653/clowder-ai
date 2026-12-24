//go:build !darwin && !linux

package handoff

import (
	"context"
	"net"
	"os"
	"time"
)

func Supported() bool { return false }

type Offer struct{}

func Open(dataDir, dataPath string) (*Offer, error) { return nil, ErrUnsupported }
func (o *Offer) Dir() string                        { return "" }
func (o *Offer) Withdraw()                          {}
func (o *Offer) Close()                             {}
func (o *Offer) Accept(ctx context.Context) (*Conn, error) {
	return nil, ErrUnsupported
}

type Conn struct{ Hello Hello }

func (c *Conn) Give(f *os.File, m Meta) error        { return ErrUnsupported }
func (c *Conn) AwaitAck(timeout time.Duration) error { return ErrUnsupported }
func (c *Conn) Close()                               {}

type Taken struct {
	Listener net.Listener
	Meta     Meta
}

func Take(dataDir, dataPath string, hello Hello, timeout time.Duration) (*Taken, error) {
	return nil, nil
}
func (t *Taken) Ack() error { return nil }
func (t *Taken) Close()     {}

func processAlive(pid int) bool { return false }
