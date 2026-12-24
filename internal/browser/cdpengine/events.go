package cdpengine

import (
	"encoding/json"
	"fmt"
	"github.com/meow-club/clowder-ai-air/internal/netproxy"
	"net"
	"net/url"
	"strconv"
	"strings"
	"sync"
)

type Entry struct {
	Method string
	Data   json.RawMessage
}
type Events struct {
	mu      sync.Mutex
	entries []Entry
	dialog  json.RawMessage
}

func (e *Events) Record(method string, data json.RawMessage) {
	e.mu.Lock()
	defer e.mu.Unlock()
	switch method {
	case "Page.javascriptDialogOpening":
		e.dialog = append(json.RawMessage(nil), data...)
	case "Page.javascriptDialogClosed":
		e.dialog = nil
	case "Runtime.consoleAPICalled", "Runtime.exceptionThrown", "Network.loadingFailed":
		if len(e.entries) == 200 {
			e.entries = e.entries[1:]
		}
		e.entries = append(e.entries, Entry{method, append(json.RawMessage(nil), data...)})
	}
}
func (e *Events) Dialog() json.RawMessage { e.mu.Lock(); defer e.mu.Unlock(); return e.dialog }
func (e *Events) Console(level string, limit int) []Entry {
	e.mu.Lock()
	defer e.mu.Unlock()
	if limit <= 0 {
		limit = 50
	}
	var out []Entry
	for _, v := range e.entries {
		if level == "network" && v.Method != "Network.loadingFailed" {
			continue
		}
		if level == "errors" && v.Method == "Runtime.consoleAPICalled" {
			var log struct{ Type string }
			if json.Unmarshal(v.Data, &log) != nil || log.Type != "error" {
				continue
			}
		}
		out = append(out, v)
	}
	return out[max(0, len(out)-limit):]
}
func port(u *url.URL) int {
	if u.Port() != "" {
		n, _ := strconv.Atoi(u.Port())
		return n
	}
	if u.Scheme == "https" {
		return 443
	}
	return 80
}
func ValidateTargetURL(rawURL string, blockedOrigins []string) (string, error) {
	u, err := url.Parse(strings.TrimSpace(rawURL))
	if err != nil {
		return "", fmt.Errorf("invalid browser URL")
	}
	if (u.Scheme != "http" && u.Scheme != "https") || u.Hostname() == "" || u.User != nil || strings.Contains(u.Host, "\\") || port(u) < 1 || port(u) > 65535 {
		return "", fmt.Errorf("invalid browser target")
	}
	host := strings.TrimSuffix(strings.ToLower(u.Hostname()), ".")
	if net.ParseIP(host) == nil {
		last := host[strings.LastIndex(host, ".")+1:]
		if _, err := strconv.ParseUint(last, 10, 64); err == nil || strings.HasPrefix(last, "0x") {
			return "", fmt.Errorf("ambiguous numeric host")
		}
	}
	for _, origin := range blockedOrigins {
		b, err := url.Parse(origin)
		if err != nil || b.Hostname() == "" {
			return "", fmt.Errorf("invalid blocked origin")
		}
		blocked := strings.TrimSuffix(strings.ToLower(b.Hostname()), ".")
		if port(u) == port(b) && (host == blocked || localHost(host) && localHost(blocked)) {
			return "", fmt.Errorf("blocked host origin")
		}
	}
	return u.String(), nil
}

func localHost(host string) bool {
	if ip := net.ParseIP(host); ip != nil {
		return ip.IsLoopback() || ip.IsUnspecified()
	}
	return netproxy.IsLoopbackTarget(&url.URL{Host: host})
}
