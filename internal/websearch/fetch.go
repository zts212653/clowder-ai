package websearch

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"mime"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"strings"
	"time"
	"unicode/utf8"

	"golang.org/x/net/html"
)

// nonPublicIPPrefixes lists IANA special-purpose and non-publicly-routable IPv4/IPv6 ranges
// that web_fetch must never connect to (including CGNAT 100.64.0.0/10 / Alibaba Cloud metadata
// 100.100.100.200, benchmarking, documentation, NAT64, 6to4, Teredo, and reserved blocks).
var nonPublicIPPrefixes = []netip.Prefix{
	// IPv4 non-public / reserved ranges
	netip.MustParsePrefix("0.0.0.0/8"),       // "This network" (RFC 1122 / RFC 6890)
	netip.MustParsePrefix("10.0.0.0/8"),      // Private-Use (RFC 1918)
	netip.MustParsePrefix("100.64.0.0/10"),   // Shared Address Space / CGNAT (RFC 6598, Alibaba metadata 100.100.100.200)
	netip.MustParsePrefix("127.0.0.0/8"),     // Loopback (RFC 1122)
	netip.MustParsePrefix("169.254.0.0/16"),  // Link-Local (RFC 3927, AWS/GCP/Azure/Tencent metadata)
	netip.MustParsePrefix("172.16.0.0/12"),   // Private-Use (RFC 1918)
	netip.MustParsePrefix("192.0.0.0/24"),    // IETF Protocol Assignments (RFC 6890)
	netip.MustParsePrefix("192.0.2.0/24"),    // Documentation TEST-NET-1 (RFC 5737)
	netip.MustParsePrefix("192.88.99.0/24"),  // 6to4 Relay Anycast (deprecated, RFC 7526)
	netip.MustParsePrefix("192.168.0.0/16"),  // Private-Use (RFC 1918)
	netip.MustParsePrefix("198.18.0.0/15"),   // Benchmarking (RFC 2544)
	netip.MustParsePrefix("198.51.100.0/24"), // Documentation TEST-NET-2 (RFC 5737)
	netip.MustParsePrefix("203.0.113.0/24"),  // Documentation TEST-NET-3 (RFC 5737)
	netip.MustParsePrefix("224.0.0.0/4"),     // Multicast (RFC 5771)
	netip.MustParsePrefix("240.0.0.0/4"),     // Reserved for Future Use & Broadcast 255.255.255.255 (RFC 1112)

	// IPv6 non-public / reserved ranges
	netip.MustParsePrefix("::/96"),           // Unspecified (::/128), Loopback (::1/128), deprecated IPv4-compatible
	netip.MustParsePrefix("::ffff:0:0/96"),   // IPv4-mapped (also unmapped via Addr.Unmap)
	netip.MustParsePrefix("::ffff:0:0:0/96"), // IPv4-translated (RFC 2765)
	netip.MustParsePrefix("64:ff9b::/96"),    // NAT64 Well-Known Prefix (RFC 6052)
	netip.MustParsePrefix("64:ff9b:1::/48"),  // NAT64 Local-Use Prefix (RFC 8215)
	netip.MustParsePrefix("100::/64"),        // Discard-Only (RFC 6666)
	netip.MustParsePrefix("2001::/32"),       // Teredo (RFC 4380)
	netip.MustParsePrefix("2001:2::/48"),     // Benchmarking (RFC 5180)
	netip.MustParsePrefix("2001:10::/28"),    // Deprecated ORCHID (RFC 4843)
	netip.MustParsePrefix("2001:20::/28"),    // ORCHIDv2 (RFC 7343)
	netip.MustParsePrefix("2001:db8::/32"),   // Documentation (RFC 3849)
	netip.MustParsePrefix("2002::/16"),       // 6to4 (RFC 3056, embeds IPv4)
	netip.MustParsePrefix("fc00::/7"),        // Unique-Local (RFC 4193)
	netip.MustParsePrefix("fe80::/10"),       // Link-Local Unicast (RFC 4291)
	netip.MustParsePrefix("fec0::/10"),       // Deprecated Site-Local (RFC 3879)
	netip.MustParsePrefix("ff00::/8"),        // Multicast (RFC 4291)
}

var blockedFetchHosts = map[string]struct{}{
	"localhost":                  {},
	"localhost.localdomain":      {},
	"local":                      {},
	"internal":                   {},
	"metadata":                   {},
	"metadata.google.internal":   {},
	"metadata.goog":              {},
	"metadata.tencentyun.com":    {},
	"instance-data":              {},
	"instance-data.ec2.internal": {},
}

var blockedFetchHostSuffixes = []string{
	".localhost",
	".local",
	".localdomain",
	".internal",
	".home.arpa",
	".metadata.goog",
}

func isNonPublicAddr(addr netip.Addr) bool {
	if !addr.IsValid() || addr.Zone() != "" {
		return true
	}
	addr = addr.Unmap()
	if !addr.IsGlobalUnicast() || addr.IsPrivate() {
		return true
	}
	for _, prefix := range nonPublicIPPrefixes {
		if prefix.Contains(addr) {
			return true
		}
	}
	return false
}

func isPrivateIP(ip net.IP) bool {
	if len(ip) == 0 {
		return true
	}
	addr, ok := netip.AddrFromSlice(ip)
	if !ok {
		return true
	}
	return isNonPublicAddr(addr)
}

func validateFetchHost(rawHost string) (string, error) {
	trimmed := strings.TrimSpace(rawHost)
	if trimmed == "" {
		return "", errors.New("blocked empty host")
	}
	if strings.Contains(trimmed, "%") {
		return "", fmt.Errorf("blocked private/local IP %q", rawHost)
	}
	norm := strings.TrimRight(strings.ToLower(trimmed), ".")
	if norm == "" {
		return "", fmt.Errorf("blocked local host %q", rawHost)
	}
	if _, blocked := blockedFetchHosts[norm]; blocked {
		return "", fmt.Errorf("blocked local/metadata host %q", rawHost)
	}
	for _, suffix := range blockedFetchHostSuffixes {
		if strings.HasSuffix(norm, suffix) {
			return "", fmt.Errorf("blocked local/metadata host %q", rawHost)
		}
	}
	if addr, err := netip.ParseAddr(trimmed); err == nil {
		if isNonPublicAddr(addr) {
			return "", fmt.Errorf("blocked private/local IP %q", rawHost)
		}
		return addr.Unmap().String(), nil
	}
	if norm != trimmed {
		if addr, err := netip.ParseAddr(norm); err == nil {
			if isNonPublicAddr(addr) {
				return "", fmt.Errorf("blocked private/local IP %q", rawHost)
			}
			return addr.Unmap().String(), nil
		}
	}
	return norm, nil
}

func (s *Service) lookupFetchIPAddrs(ctx context.Context, host string) ([]net.IPAddr, error) {
	if s.fetchLookupIPAddr != nil {
		return s.fetchLookupIPAddr(ctx, host)
	}
	return net.DefaultResolver.LookupIPAddr(ctx, host)
}

func (s *Service) dialFetchContext(ctx context.Context, dialer *net.Dialer, network, addr string) (net.Conn, error) {
	if s.fetchDialContext != nil {
		return s.fetchDialContext(ctx, network, addr)
	}
	return dialer.DialContext(ctx, network, addr)
}

func (s *Service) resolvePublicAddrs(ctx context.Context, rawHost string) ([]netip.Addr, error) {
	norm, err := validateFetchHost(rawHost)
	if err != nil {
		return nil, err
	}
	if addr, err := netip.ParseAddr(norm); err == nil {
		if isNonPublicAddr(addr) {
			return nil, fmt.Errorf("blocked private/local IP %q", rawHost)
		}
		return []netip.Addr{addr.Unmap()}, nil
	}
	ips, err := s.lookupFetchIPAddrs(ctx, norm)
	if err != nil {
		return nil, err
	}
	if len(ips) == 0 {
		return nil, fmt.Errorf("could not resolve host %s", norm)
	}
	addrs := make([]netip.Addr, 0, len(ips))
	for _, ipAddr := range ips {
		if ipAddr.Zone != "" {
			return nil, fmt.Errorf("blocked private/local address %s", ipAddr.String())
		}
		addr, ok := netip.AddrFromSlice(ipAddr.IP)
		if !ok || isNonPublicAddr(addr) {
			return nil, fmt.Errorf("blocked private/local address %s", ipAddr.IP.String())
		}
		addrs = append(addrs, addr.Unmap())
	}
	return addrs, nil
}

func (s *Service) newFetchClient() *http.Client {
	dialer := &net.Dialer{Timeout: 10 * time.Second}
	transport := &http.Transport{
		// Explicitly disable HTTP(S)_PROXY / system proxy for web_fetch (ADR 012):
		// routing through a proxy makes DialContext see the proxy address instead of
		// the target host and lets the proxy perform unvalidated DNS/private-network access.
		Proxy: nil,
		DialContext: func(ctx context.Context, network, addr string) (net.Conn, error) {
			if s.allowPrivateFetch {
				return s.dialFetchContext(ctx, dialer, network, addr)
			}
			host, port, err := net.SplitHostPort(addr)
			if err != nil {
				return nil, err
			}
			addrs, err := s.resolvePublicAddrs(ctx, host)
			if err != nil {
				return nil, err
			}
			var lastErr error
			for _, ip := range addrs {
				conn, dialErr := s.dialFetchContext(ctx, dialer, network, net.JoinHostPort(ip.String(), port))
				if dialErr == nil {
					return conn, nil
				}
				lastErr = dialErr
				if ctx.Err() != nil {
					break
				}
			}
			return nil, lastErr
		},
	}
	return &http.Client{
		Timeout:   defaultFetchTimeout,
		Transport: transport,
		CheckRedirect: func(req *http.Request, via []*http.Request) error {
			if len(via) >= 8 {
				return errors.New("too many redirects")
			}
			if req.URL == nil || (req.URL.Scheme != "http" && req.URL.Scheme != "https") {
				scheme := ""
				if req.URL != nil {
					scheme = req.URL.Scheme
				}
				return fmt.Errorf("blocked redirect scheme %q", scheme)
			}
			if req.URL.Host == "" {
				return errors.New("blocked redirect with empty host")
			}
			if !s.allowPrivateFetch {
				if _, err := s.resolvePublicAddrs(req.Context(), req.URL.Hostname()); err != nil {
					return err
				}
			}
			return nil
		},
	}
}

// Fetch downloads a public http(s) URL, converts HTML into readable Markdown with links,
// and supports paginated continuation via offset / max_chars.
func (s *Service) Fetch(ctx context.Context, req FetchRequest) (FetchResponse, error) {
	rawURL := strings.TrimSpace(req.URL)
	if rawURL == "" {
		return FetchResponse{}, errors.New("url is required")
	}
	u, err := url.Parse(rawURL)
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" {
		return FetchResponse{}, fmt.Errorf("invalid http(s) url %q", rawURL)
	}
	if !s.allowPrivateFetch {
		if _, err := validateFetchHost(u.Hostname()); err != nil {
			return FetchResponse{}, err
		}
	}

	maxChars := req.MaxChars
	if maxChars <= 0 {
		maxChars = defaultFetchChars
	}
	if maxChars > maxFetchChars {
		maxChars = maxFetchChars
	}
	offset := req.Offset
	if offset < 0 {
		offset = 0
	}

	fetchCtx, cancel := context.WithTimeout(ctx, defaultFetchTimeout)
	defer cancel()

	httpReq, err := http.NewRequestWithContext(fetchCtx, http.MethodGet, u.String(), nil)
	if err != nil {
		return FetchResponse{}, err
	}
	httpReq.Header.Set("User-Agent", "Mozilla/5.0 (compatible; Clowder-AI/2.0)")
	httpReq.Header.Set("Accept", "text/html,application/xhtml+xml,text/markdown,text/plain;q=0.9,*/*;q=0.5")

	client := s.newFetchClient()
	defer client.CloseIdleConnections()
	resp, err := client.Do(httpReq)
	if err != nil {
		return FetchResponse{}, err
	}
	defer resp.Body.Close()

	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return FetchResponse{}, fmt.Errorf("fetch HTTP %d %s", resp.StatusCode, resp.Status)
	}

	mediaType, _, _ := mime.ParseMediaType(resp.Header.Get("Content-Type"))
	if mediaType == "" {
		mediaType = "text/plain"
	}
	body, err := io.ReadAll(io.LimitReader(resp.Body, maxFetchBodyBytes+utf8.UTFMax-1))
	if err != nil {
		return FetchResponse{}, err
	}
	if err := fetchCtx.Err(); err != nil {
		return FetchResponse{}, err
	}
	if len(body) > maxFetchBodyBytes {
		end := maxFetchBodyBytes
		for i := end - (utf8.UTFMax - 1); i < end; i++ {
			if _, size := utf8.DecodeRune(body[i:]); i+size > end {
				end = i
				break
			}
		}
		body = body[:end]
	}

	var full string
	switch {
	case mediaType == "text/html" || mediaType == "application/xhtml+xml":
		full, err = htmlToMarkdown(fetchCtx, body, resp.Request.URL)
		if err != nil {
			return FetchResponse{}, err
		}
	case strings.HasPrefix(mediaType, "text/") || mediaType == "application/json" || mediaType == "application/xml":
		if !utf8.Valid(body) {
			return FetchResponse{}, errors.New("binary or non-UTF-8 response")
		}
		full = strings.TrimSpace(string(body))
	default:
		return FetchResponse{}, fmt.Errorf("unsupported content-type %q", mediaType)
	}

	runes := []rune(full)
	total := len(runes)
	if offset >= total {
		return FetchResponse{
			URL:         resp.Request.URL.String(),
			ContentType: mediaType,
			Text:        "",
			Offset:      offset,
			TotalChars:  total,
		}, nil
	}
	end := offset + maxChars
	nextOffset := 0
	if end < total {
		nextOffset = end
	} else {
		end = total
	}
	return FetchResponse{
		URL:         resp.Request.URL.String(),
		ContentType: mediaType,
		Text:        string(runes[offset:end]),
		Offset:      offset,
		TotalChars:  total,
		NextOffset:  nextOffset,
	}, nil
}

type ctxReader struct {
	ctx context.Context
	r   io.Reader
}

func (cr *ctxReader) Read(p []byte) (int, error) {
	if err := cr.ctx.Err(); err != nil {
		return 0, err
	}
	return cr.r.Read(p)
}

type htmlMarkdownWalker struct {
	ctx     context.Context
	baseURL *url.URL
	steps   int
	err     error
}

func (w *htmlMarkdownWalker) checkCtx() bool {
	if w.err != nil {
		return false
	}
	if w.steps&0xff == 0 {
		if err := w.ctx.Err(); err != nil {
			w.err = err
			return false
		}
	}
	w.steps++
	return true
}

func htmlToMarkdown(ctx context.Context, raw []byte, baseURL *url.URL) (string, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	if err := ctx.Err(); err != nil {
		return "", err
	}
	doc, err := html.Parse(&ctxReader{ctx: ctx, r: bytes.NewReader(raw)})
	if err != nil {
		if ctxErr := ctx.Err(); ctxErr != nil {
			return "", ctxErr
		}
		return cleanPlain(string(raw)), nil
	}

	w := &htmlMarkdownWalker{
		ctx:     ctx,
		baseURL: baseURL,
	}
	var sb strings.Builder
	if title := w.extractTitle(doc); title != "" {
		sb.WriteString("# ")
		sb.WriteString(title)
		sb.WriteString("\n\n")
	}
	if w.err != nil {
		return "", w.err
	}
	w.walk(&sb, doc, false)
	if w.err != nil {
		return "", w.err
	}
	return collapseMarkdownBlanks(ctx, sb.String())
}

func (w *htmlMarkdownWalker) extractTitle(n *html.Node) string {
	if !w.checkCtx() {
		return ""
	}
	if n.Type == html.ElementNode && n.Data == "title" && n.FirstChild != nil {
		return cleanPlain(n.FirstChild.Data)
	}
	for c := n.FirstChild; c != nil; c = c.NextSibling {
		if t := w.extractTitle(c); t != "" {
			return t
		}
		if w.err != nil {
			return ""
		}
	}
	return ""
}

func (w *htmlMarkdownWalker) walk(sb *strings.Builder, n *html.Node, inPre bool) {
	if !w.checkCtx() {
		return
	}
	switch n.Type {
	case html.TextNode:
		appendMarkdownText(sb, n.Data, inPre)
		return
	case html.ElementNode:
		if w.walkElement(sb, n, inPre) {
			return
		}
	}
	w.walkChildren(sb, n, inPre)
}

func appendMarkdownText(sb *strings.Builder, data string, inPre bool) {
	if inPre {
		sb.WriteString(data)
		return
	}
	txt := strings.Join(strings.Fields(data), " ")
	if txt == "" {
		return
	}
	if sb.Len() > 0 {
		last := sb.String()[sb.Len()-1]
		if last != '\n' && last != ' ' && last != '(' && last != '[' {
			sb.WriteByte(' ')
		}
	}
	sb.WriteString(txt)
}

func (w *htmlMarkdownWalker) walkElement(sb *strings.Builder, n *html.Node, inPre bool) bool {
	tag := strings.ToLower(n.Data)
	switch tag {
	case "script", "style", "noscript", "svg", "iframe", "template", "head":
		return true
	case "h1", "h2", "h3", "h4", "h5", "h6":
		sb.WriteString("\n\n")
		sb.WriteString(strings.Repeat("#", int(tag[1]-'0')))
		sb.WriteByte(' ')
		w.walkChildren(sb, n, false)
		sb.WriteString("\n\n")
		return true
	case "p", "div", "section", "article", "blockquote", "tr":
		sb.WriteString("\n")
		w.walkChildren(sb, n, inPre)
		sb.WriteString("\n")
		return true
	case "br":
		sb.WriteByte('\n')
		return true
	case "li":
		sb.WriteString("\n- ")
		w.walkChildren(sb, n, false)
		return true
	case "pre":
		sb.WriteString("\n```\n")
		w.walkChildren(sb, n, true)
		sb.WriteString("\n```\n")
		return true
	case "code":
		if !inPre {
			sb.WriteByte('`')
		}
		w.walkChildren(sb, n, inPre)
		if !inPre {
			sb.WriteByte('`')
		}
		return true
	case "a":
		w.walkLink(sb, n)
		return true
	default:
		return false
	}
}

func (w *htmlMarkdownWalker) walkChildren(sb *strings.Builder, n *html.Node, inPre bool) {
	for c := n.FirstChild; c != nil; c = c.NextSibling {
		w.walk(sb, c, inPre)
		if w.err != nil {
			return
		}
	}
}

func (w *htmlMarkdownWalker) walkLink(sb *strings.Builder, n *html.Node) {
	href := ""
	for _, a := range n.Attr {
		if a.Key == "href" {
			href = strings.TrimSpace(a.Val)
			break
		}
	}
	if w.baseURL != nil && href != "" && !strings.HasPrefix(href, "#") && !strings.HasPrefix(strings.ToLower(href), "javascript:") {
		if resolved, err := w.baseURL.Parse(href); err == nil {
			href = resolved.String()
		}
	}
	if href == "" {
		w.walkChildren(sb, n, false)
		return
	}
	var linkBuf strings.Builder
	w.walkChildren(&linkBuf, n, false)
	if w.err != nil {
		return
	}
	label := strings.TrimSpace(linkBuf.String())
	if label != "" && label != href {
		if sb.Len() > 0 {
			last := sb.String()[sb.Len()-1]
			if last != '\n' && last != ' ' {
				sb.WriteByte(' ')
			}
		}
		sb.WriteByte('[')
		sb.WriteString(label)
		sb.WriteString("](")
		sb.WriteString(href)
		sb.WriteByte(')')
		return
	}
	raw := linkBuf.String()
	if raw != "" {
		if sb.Len() > 0 && raw[0] != '\n' && raw[0] != ' ' {
			last := sb.String()[sb.Len()-1]
			if last != '\n' && last != ' ' && last != '(' && last != '[' {
				sb.WriteByte(' ')
			}
		}
		sb.WriteString(raw)
	}
}

func collapseMarkdownBlanks(ctx context.Context, s string) (string, error) {
	lines := strings.Split(s, "\n")
	out := make([]string, 0, len(lines))
	blankCount := 0
	for i, line := range lines {
		if i&0xfff == 0 {
			if err := ctx.Err(); err != nil {
				return "", err
			}
		}
		t := strings.TrimRight(line, " \t")
		if t == "" {
			blankCount++
			if blankCount <= 1 {
				out = append(out, "")
			}
			continue
		}
		blankCount = 0
		out = append(out, t)
	}
	return strings.TrimSpace(strings.Join(out, "\n")), nil
}
