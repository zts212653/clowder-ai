package usage

import (
	"errors"
	"io"
	"net/http"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/netproxy"
)

// NewQuotaHTTPClient builds the shared HTTP client for low-frequency quota probes.
// Keep-alives are disabled so proxies/CDNs cannot leave stale half-closed sockets
// between periodic refreshes, and idempotent GET requests retry once on transient EOF/reset.
func NewQuotaHTTPClient() *http.Client {
	tr := netproxy.NewTransport()
	tr.DisableKeepAlives = true
	return &http.Client{
		Timeout:   12 * time.Second,
		Transport: &quotaRetryTransport{base: tr},
	}
}

type quotaRetryTransport struct {
	base http.RoundTripper
}

func (t *quotaRetryTransport) RoundTrip(req *http.Request) (*http.Response, error) {
	base := t.base
	if base == nil {
		base = http.DefaultTransport
	}
	resp, err := base.RoundTrip(req)
	if err == nil || req.Method != http.MethodGet || !isTransientConnErr(err) || req.Context().Err() != nil {
		return resp, err
	}
	return base.RoundTrip(req.Clone(req.Context()))
}

func isTransientConnErr(err error) bool {
	return errors.Is(err, io.EOF) || errors.Is(err, io.ErrUnexpectedEOF) || isConnResetErr(err)
}
