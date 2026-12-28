package relay

import (
	_ "embed"
	"net"
	"net/http"
	"strconv"
	"strings"
)

//go:embed protocol_doc.md
var relayProtocolDocTemplate string

const relayProtocolLinkHeader = `</relay/protocol>; rel="describedby"; type="text/markdown", </llms.txt>; rel="alternate"; type="text/markdown"`

func (h *Hub) handleProtocolDoc(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	doc := h.renderProtocolDoc(r)
	w.Header().Set("Content-Type", "text/markdown; charset=utf-8")
	w.Header().Set("Cache-Control", "no-cache")
	w.Header().Set("Vary", "Accept, User-Agent")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.WriteHeader(http.StatusOK)
	if r.Method != http.MethodHead {
		_, _ = w.Write([]byte(doc))
	}
}

func (h *Hub) renderProtocolDoc(r *http.Request) string {
	httpBase, wsBase := relayPublicBaseURLs(r)

	h.mu.RLock()
	rs := h.rooms
	roomsEnabled := rs != nil
	tokenRequired := h.token != ""
	version := strings.TrimSpace(h.version)
	h.mu.RUnlock()
	if version == "" {
		version = "dev"
	}

	maxRoomMembers := DefaultMaxRoomMembers
	maxRoomFileBytes := int64(DefaultMaxRoomFileBytes)
	maxRoomBlobQuota := int64(DefaultMaxRoomBlobQuota)
	if rs != nil {
		if rs.opts.MaxMembers > 0 {
			maxRoomMembers = rs.opts.MaxMembers
		}
		if rs.opts.MaxFileBytes != 0 {
			maxRoomFileBytes = rs.opts.MaxFileBytes
		}
		if rs.opts.MaxBlobQuota > 0 {
			maxRoomBlobQuota = rs.opts.MaxBlobQuota
		}
	}

	maxFileLabel := strconv.FormatInt(maxRoomFileBytes>>20, 10)
	if maxRoomFileBytes < 0 {
		maxFileLabel = "unlimited"
	}

	replacer := strings.NewReplacer(
		"{{HTTP_BASE}}", httpBase,
		"{{WS_BASE}}", wsBase,
		"{{VERSION}}", version,
		"{{TOKEN_REQUIRED}}", strconv.FormatBool(tokenRequired),
		"{{ROOMS_ENABLED}}", strconv.FormatBool(roomsEnabled),
		"{{WS_READ_LIMIT_MIB}}", strconv.Itoa(wsReadLimit>>20),
		"{{WS_PING_INTERVAL_SEC}}", strconv.Itoa(int(wsPingInterval.Seconds())),
		"{{REGISTER_TIMEOUT_SEC}}", strconv.Itoa(int(registerTimeout.Seconds())),
		"{{ROOM_JSON_LIMIT_KIB}}", strconv.Itoa(roomJSONBodyLimit>>10),
		"{{MAILBOX_MAX_PACKET_KIB}}", strconv.Itoa(maxPeerMailboxPacketBytes>>10),
		"{{MAILBOX_MAX_PER_RECIPIENT}}", strconv.Itoa(DefaultPeerMailboxMaxPerRecipient),
		"{{MAILBOX_TTL_DAYS}}", strconv.Itoa(int(DefaultPeerMailboxTTL.Hours()/24)),
		"{{MAX_ROOM_MEMBERS}}", strconv.Itoa(maxRoomMembers),
		"{{MAX_ROOM_FILE_MIB}}", maxFileLabel,
		"{{MAX_ROOM_BLOB_QUOTA_MIB}}", strconv.FormatInt(maxRoomBlobQuota>>20, 10),
	)
	return replacer.Replace(relayProtocolDocTemplate)
}

func relayPublicBaseURLs(r *http.Request) (httpBase, wsBase string) {
	const fallbackHTTP = "https://<relay-host>"
	const fallbackWS = "wss://<relay-host>"
	if r == nil {
		return fallbackHTTP, fallbackWS
	}
	host := strings.TrimSpace(r.Host)
	if host == "" || strings.ContainsAny(host, "/?#@\\") {
		return fallbackHTTP, fallbackWS
	}
	scheme := "http"
	if r.TLS != nil {
		scheme = "https"
	}
	// Only trust X-Forwarded-Proto when the direct peer is a local reverse proxy.
	if isTrustedProxyRemoteAddr(r.RemoteAddr) {
		if xfp := strings.TrimSpace(r.Header.Get("X-Forwarded-Proto")); xfp != "" {
			first := strings.ToLower(strings.TrimSpace(strings.Split(xfp, ",")[0]))
			if first == "https" || first == "http" {
				scheme = first
			}
		}
	}
	norm := NormalizeRelayHTTPBase(scheme + "://" + host)
	if norm == "" {
		return fallbackHTTP, fallbackWS
	}
	if strings.HasPrefix(norm, "https://") {
		return norm, "wss://" + strings.TrimPrefix(norm, "https://")
	}
	return norm, "ws://" + strings.TrimPrefix(norm, "http://")
}

func isTrustedProxyRemoteAddr(remoteAddr string) bool {
	host := strings.TrimSpace(remoteAddr)
	if h, _, err := net.SplitHostPort(host); err == nil {
		host = h
	}
	ip := net.ParseIP(host)
	return ip != nil && (ip.IsLoopback() || ip.IsPrivate())
}

// wantsRelayProtocolDoc decides whether a request to "/" expects the self-describing
// Markdown protocol document (curl, wget, scripts, AI agent web_fetch) rather than
// the browser PWA HTML or headless JSON status.
func wantsRelayProtocolDoc(r *http.Request, hasWebUI bool) bool {
	if r == nil || (r.Method != http.MethodGet && r.Method != http.MethodHead) {
		return false
	}
	if q := strings.ToLower(strings.TrimSpace(r.URL.Query().Get("format"))); q != "" {
		switch q {
		case "md", "markdown", "txt", "text", "protocol":
			return true
		case "html", "json":
			return false
		}
	}

	accept := strings.TrimSpace(r.Header.Get("Accept"))
	if accept == "" {
		return true
	}

	qHTML := acceptQuality(accept, "text/html")
	qMarkdown := acceptQuality(accept, "text/markdown")
	qPlain := acceptQuality(accept, "text/plain")
	qJSON := acceptQuality(accept, "application/json")

	// AI agent fetchers commonly advertise text/markdown alongside text/html, while browsers never do.
	if qMarkdown > 0 {
		return true
	}
	if qPlain > 0 && qPlain >= qHTML {
		return true
	}
	if qHTML > 0 {
		return false
	}
	// Preserve JSON responses for explicit Accept: application/json callers on headless hubs.
	if !hasWebUI && qJSON > 0 {
		return false
	}
	return true
}

// acceptQuality returns the highest quality factor (0..1) explicitly declared for mimeType
// in an HTTP Accept header (ignoring wildcards like */*). Returns 0 when absent or q=0.
func acceptQuality(accept, mimeType string) float64 {
	best := 0.0
	for _, part := range strings.Split(accept, ",") {
		part = strings.TrimSpace(part)
		if part == "" {
			continue
		}
		segs := strings.Split(part, ";")
		media := strings.ToLower(strings.TrimSpace(segs[0]))
		if media != mimeType {
			continue
		}
		q := 1.0
		for _, param := range segs[1:] {
			kv := strings.SplitN(strings.TrimSpace(param), "=", 2)
			if len(kv) == 2 && strings.EqualFold(strings.TrimSpace(kv[0]), "q") {
				if parsed, err := strconv.ParseFloat(strings.TrimSpace(kv[1]), 64); err == nil {
					if parsed < 0 {
						parsed = 0
					}
					if parsed > 1 {
						parsed = 1
					}
					q = parsed
				}
			}
		}
		if q > best {
			best = q
		}
	}
	return best
}
