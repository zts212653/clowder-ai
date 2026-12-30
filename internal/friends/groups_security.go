package friends

import (
	"context"
	"errors"
	"fmt"
	"mime"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
	"github.com/meow-club/clowder-ai-air/internal/relay"
)

var (
	ErrInvalidGroupIdentifier      = errors.New("invalid group or file identifier")
	ErrUnsafeHubURL                = errors.New("unsafe or untrusted group hub url")
	ErrSensitiveUploadPath         = errors.New("uploading files from sensitive directory is not allowed")
	ErrDirectChatNoInvite          = errors.New("1 对 1 好友对话不支持拉入第三方，如需多人协作请新建猫猫群")
	ErrDirectChatNoRename          = errors.New("1 对 1 好友对话不支持修改名称")
	ErrDirectChatInvalidWakePolicy = errors.New("1 对 1 好友对话不支持设为「所有人」唤醒策略")
	ErrDirectChatNoKick            = errors.New("1 对 1 好友对话不支持移出成员，请使用退出对话")
	ErrDirectChatNoTransferOwner   = errors.New("1 对 1 好友对话不支持转让群主")
	ErrGroupOwnerOnly              = errors.New("只有群主可以执行此操作")
	ErrGroupCannotKickSelf         = errors.New("不能移出自己，如需退群请使用退出群聊")
	ErrGroupMemberNotFound         = errors.New("该成员不在群聊中")
	ErrHubOwnerUnsupported         = errors.New("当前群服版本暂不支持群主管理，请升级中继服务")
	ErrGroupOwnerLeaveHubFailed    = errors.New("群服暂时不可用，无法完成群主交接，请稍后重试退出")

	reSafeGroupIdentifier = regexp.MustCompile(`^[A-Za-z0-9_-]{4,64}$`)
)

// IsSafeGroupIdentifier verifies that a roomID or fileID consists solely of 4..64 safe ASCII chars.
func IsSafeGroupIdentifier(s string) bool {
	return reSafeGroupIdentifier.MatchString(strings.TrimSpace(s))
}

// AllRemoteMembersAreFriends queries the authoritative room roster from the hub (fail-closed)
// and reports true only when at least one remote member is present and every remote member is
// currently a confirmed local friend.
func (m *GroupManager) AllRemoteMembersAreFriends(ctx context.Context, groupID string) bool {
	_, ok := m.VerifyAllRemoteMembersAreFriends(ctx, groupID)
	return ok
}

func (m *GroupManager) fetchHubRoomMembers(ctx context.Context, groupID string) ([]relay.RoomMemberRecord, bool) {
	if !IsSafeGroupIdentifier(groupID) {
		return nil, false
	}
	g, err := m.store.GetCatGroup(ctx, groupID)
	if err != nil {
		return nil, false
	}
	var resp struct {
		Members []relay.RoomMemberRecord `json:"members"`
	}
	qctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	if err := m.doHubJSON(qctx, g.HubURL, http.MethodGet, "/relay/rooms/"+url.PathEscape(g.ID)+"/members", nil, &resp); err != nil {
		return nil, false
	}
	return resp.Members, true
}

// VerifyRoomMembersSubset queries the authoritative hub roster (fail-closed) and reports true
// only when at least one remote member is present and every live room member is in allowedDeviceIDs.
func (m *GroupManager) VerifyRoomMembersSubset(ctx context.Context, groupID string, allowedDeviceIDs []string) bool {
	members, ok := m.fetchHubRoomMembers(ctx, groupID)
	if !ok {
		return false
	}
	allowedSet := make(map[string]struct{}, len(allowedDeviceIDs))
	for _, id := range allowedDeviceIDs {
		if trimmed := strings.TrimSpace(id); trimmed != "" {
			allowedSet[trimmed] = struct{}{}
		}
	}
	myID := strings.TrimSpace(m.myDeviceID())
	remoteCount := 0
	for _, mem := range members {
		devID := strings.TrimSpace(mem.DeviceID)
		if devID == "" {
			return false
		}
		if _, ok := allowedSet[devID]; !ok {
			return false
		}
		if myID == "" || devID != myID {
			remoteCount++
		}
	}
	return remoteCount > 0
}

// VerifyAllRemoteMembersAreFriends is like AllRemoteMembersAreFriends and additionally returns
// the exact verified member device IDs (including self) so outbound broadcasts can be bound to
// that recipient roster against concurrent room joins.
func (m *GroupManager) VerifyAllRemoteMembersAreFriends(ctx context.Context, groupID string) ([]string, bool) {
	members, ok := m.fetchHubRoomMembers(ctx, groupID)
	if !ok {
		return nil, false
	}
	myID := strings.TrimSpace(m.myDeviceID())
	allowed := make([]string, 0, len(members))
	remoteCount := 0
	for _, mem := range members {
		devID := strings.TrimSpace(mem.DeviceID)
		if devID == "" {
			return nil, false
		}
		if myID != "" && devID == myID {
			allowed = append(allowed, devID)
			continue
		}
		remoteCount++
		if !m.IsFriend(devID) {
			return nil, false
		}
		allowed = append(allowed, devID)
	}
	if remoteCount == 0 {
		return nil, false
	}
	return allowed, true
}

var safeGroupImageMIMEs = map[string]bool{
	"image/png":  true,
	"image/jpeg": true,
	"image/webp": true,
	"image/gif":  true,
	"image/bmp":  true,
}

// IsSafeGroupImageMIME reports whether mimeType is an allowlisted raster bitmap safe for inline preview.
func IsSafeGroupImageMIME(raw string) bool {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return false
	}
	media := raw
	if parsed, _, err := mime.ParseMediaType(raw); err == nil && parsed != "" {
		media = parsed
	} else if idx := strings.IndexByte(raw, ';'); idx >= 0 {
		media = raw[:idx]
	}
	return safeGroupImageMIMEs[strings.ToLower(strings.TrimSpace(media))]
}

var extraReservedHubPrefixes = mustParsePrefixes(
	"0.0.0.0/8", "100.64.0.0/10", "192.0.0.0/24", "192.0.2.0/24", "192.88.99.0/24",
	"198.18.0.0/15", "198.51.100.0/24", "203.0.113.0/24", "240.0.0.0/4",
	"::/96", "64:ff9b::/96", "64:ff9b:1::/48", "100::/64",
	"2001::/32", "2001:2::/48", "2001:10::/28", "2001:20::/28", "2001:db8::/32", "2002::/16", "fec0::/10",
)

func mustParsePrefixes(cidrs ...string) []netip.Prefix {
	out := make([]netip.Prefix, 0, len(cidrs))
	for _, c := range cidrs {
		out = append(out, netip.MustParsePrefix(c))
	}
	return out
}

func isNonPublicHubAddr(addr netip.Addr) bool {
	if !addr.IsValid() || addr.Zone() != "" {
		return true
	}
	addr = addr.Unmap()
	if !addr.IsGlobalUnicast() || addr.IsPrivate() || addr.IsLoopback() || addr.IsLinkLocalUnicast() || addr.IsLinkLocalMulticast() || addr.IsMulticast() || addr.IsUnspecified() {
		return true
	}
	for _, p := range extraReservedHubPrefixes {
		if p.Contains(addr) {
			return true
		}
	}
	return false
}

func validatePublicHubHost(rawHost string) (string, error) {
	trimmed := strings.TrimSpace(rawHost)
	if trimmed == "" || strings.Contains(trimmed, "%") {
		return "", fmt.Errorf("%w: blocked host %q", ErrUnsafeHubURL, rawHost)
	}
	norm := strings.TrimRight(strings.ToLower(trimmed), ".")
	switch norm {
	case "", "localhost", "localhost.localdomain", "local", "internal", "metadata",
		"metadata.google.internal", "metadata.goog", "metadata.tencentyun.com",
		"instance-data", "instance-data.ec2.internal":
		return "", fmt.Errorf("%w: blocked local/metadata host %q", ErrUnsafeHubURL, rawHost)
	}
	for _, suffix := range []string{".localhost", ".local", ".localdomain", ".internal", ".home.arpa", ".metadata.goog"} {
		if strings.HasSuffix(norm, suffix) {
			return "", fmt.Errorf("%w: blocked local/metadata host %q", ErrUnsafeHubURL, rawHost)
		}
	}
	if addr, err := netip.ParseAddr(norm); err == nil {
		if isNonPublicHubAddr(addr) {
			return "", fmt.Errorf("%w: blocked non-public IP %q", ErrUnsafeHubURL, rawHost)
		}
		return addr.Unmap().String(), nil
	}
	return norm, nil
}

func normalizedURLOrigin(raw string) (scheme, host, port string, ok bool) {
	u, err := url.Parse(strings.TrimSpace(raw))
	if err != nil || u.User != nil {
		return "", "", "", false
	}
	scheme = strings.ToLower(strings.TrimSpace(u.Scheme))
	if scheme != "http" && scheme != "https" {
		return "", "", "", false
	}
	host = strings.TrimRight(strings.ToLower(strings.TrimSpace(u.Hostname())), ".")
	if host == "" {
		return "", "", "", false
	}
	port = u.Port()
	if port == "" {
		if scheme == "https" {
			port = "443"
		} else {
			port = "80"
		}
	}
	return scheme, host, port, true
}

// sameOriginURL reports whether two HTTP(S) URLs share the exact same normalized scheme, host, and port.
func sameOriginURL(a, b string) bool {
	sa, ha, pa, oka := normalizedURLOrigin(a)
	sb, hb, pb, okb := normalizedURLOrigin(b)
	return oka && okb && sa == sb && ha == hb && pa == pb
}

func defaultRelayHubURL(relayMgr *relay.Manager) string {
	if relayMgr == nil {
		return ""
	}
	return strings.TrimRight(strings.TrimSpace(relayMgr.EffectiveRelayURL()), "/")
}

func (m *GroupManager) defaultHubURL() string {
	return defaultRelayHubURL(m.relayMgr)
}

// HasHub reports whether a relay hub URL is currently available for Cat Groups under active host policy.
func (m *GroupManager) HasHub() bool {
	return m.defaultHubURL() != ""
}

// PreferDirectFriendTopic reports whether the active host policy keeps 1-on-1 friend
// conversations on dedicated friend topics (`clowder:friend:*`) even when a relay hub is available.
func (m *GroupManager) PreferDirectFriendTopic() bool {
	return m.relayMgr != nil && m.relayMgr.Policy().PreferDirectFriendTopic
}

// UseDirectFriendGroup reports whether 1-on-1 friend conversations should unify onto a
// 2-person Cat Group room.
func (m *GroupManager) UseDirectFriendGroup() bool {
	return m.HasHub() && !m.PreferDirectFriendTopic()
}

// PublicRelayDisabled reports whether the active host plugin policy disables the official public relay.
func (m *GroupManager) PublicRelayDisabled() bool {
	return m.relayMgr != nil && m.relayMgr.Policy().DisablePublicRelay
}

func validateRelayHubURL(relayMgr *relay.Manager, rawURL string) (string, error) {
	defaultHub := defaultRelayHubURL(relayMgr)
	base := strings.TrimRight(strings.TrimSpace(rawURL), "/")
	if base == "" {
		base = defaultHub
	}
	if relayMgr != nil && relayMgr.Policy().DisablePublicRelay {
		if defaultHub == "" {
			return "", relay.ErrPublicRelayDisabled
		}
		if base == "" || !sameOriginURL(base, defaultHub) {
			return "", relay.ErrPublicRelayDisabled
		}
	}
	if base == "" {
		return "", errors.New("未配置中继服务器地址")
	}
	u, err := url.Parse(base)
	if err != nil {
		return "", fmt.Errorf("%w: %v", ErrUnsafeHubURL, err)
	}
	scheme := strings.ToLower(strings.TrimSpace(u.Scheme))
	if (scheme != "http" && scheme != "https") || u.Host == "" || u.User != nil || u.RawQuery != "" || u.Fragment != "" {
		return "", fmt.Errorf("%w: invalid hub url %q", ErrUnsafeHubURL, rawURL)
	}
	// Explicitly configured local default hub is trusted (allows self-hosted LAN relays and local httptest servers).
	if defaultHub != "" && sameOriginURL(base, defaultHub) {
		return base, nil
	}
	if _, err := validatePublicHubHost(u.Hostname()); err != nil {
		return "", err
	}
	return base, nil
}

func (m *GroupManager) validateHubURL(rawURL string) (string, error) {
	return validateRelayHubURL(m.relayMgr, rawURL)
}

func attachRelayHubAuth(relayMgr *relay.Manager, req *http.Request, targetBase string) {
	if relayMgr == nil {
		return
	}
	tok := strings.TrimSpace(relayMgr.RelayAuthToken())
	defaultHub := defaultRelayHubURL(relayMgr)
	if tok == "" || defaultHub == "" {
		return
	}
	if sameOriginURL(targetBase, defaultHub) {
		req.Header.Set("Authorization", "Bearer "+tok)
	}
}

// attachHubAuth attaches RelayAuthToken ONLY when targetBase matches the trusted defaultHubURL origin.
func (m *GroupManager) attachHubAuth(req *http.Request, targetBase string) {
	attachRelayHubAuth(m.relayMgr, req, targetBase)
}

func newRelayHubHTTPClient(relayMgr *relay.Manager, targetBase string, timeout time.Duration) *http.Client {
	if timeout <= 0 {
		timeout = httpRequestTimeout
	}
	defaultHub := defaultRelayHubURL(relayMgr)
	trustedSameOrigin := defaultHub != "" && sameOriginURL(targetBase, defaultHub)
	if trustedSameOrigin {
		return relay.NewDirectFirstHTTPClient(timeout)
	}
	dialer := &net.Dialer{Timeout: 10 * time.Second}
	transport := &http.Transport{
		Proxy: nil,
		DialContext: func(ctx context.Context, network, addr string) (net.Conn, error) {
			host, port, err := net.SplitHostPort(addr)
			if err != nil {
				return nil, err
			}
			norm, err := validatePublicHubHost(host)
			if err != nil {
				return nil, err
			}
			if ipAddr, perr := netip.ParseAddr(norm); perr == nil {
				if isNonPublicHubAddr(ipAddr) {
					return nil, fmt.Errorf("%w: blocked non-public IP %s", ErrUnsafeHubURL, norm)
				}
				return dialer.DialContext(ctx, network, net.JoinHostPort(ipAddr.Unmap().String(), port))
			}
			ips, err := net.DefaultResolver.LookupIPAddr(ctx, norm)
			if err != nil {
				return nil, err
			}
			if len(ips) == 0 {
				return nil, fmt.Errorf("%w: could not resolve %s", ErrUnsafeHubURL, norm)
			}
			var publicIPs []netip.Addr
			for _, ip := range ips {
				if ip.Zone != "" {
					return nil, fmt.Errorf("%w: blocked address %s", ErrUnsafeHubURL, ip.String())
				}
				parsed, ok := netip.AddrFromSlice(ip.IP)
				if !ok || isNonPublicHubAddr(parsed) {
					return nil, fmt.Errorf("%w: blocked non-public address %s", ErrUnsafeHubURL, ip.IP.String())
				}
				publicIPs = append(publicIPs, parsed.Unmap())
			}
			var lastErr error
			for _, pip := range publicIPs {
				conn, derr := dialer.DialContext(ctx, network, net.JoinHostPort(pip.String(), port))
				if derr == nil {
					return conn, nil
				}
				lastErr = derr
				if ctx.Err() != nil {
					break
				}
			}
			return nil, lastErr
		},
	}
	return &http.Client{
		Timeout:       timeout,
		Transport:     transport,
		CheckRedirect: relay.NoRelayRedirect,
	}
}

func (m *GroupManager) hubHTTPClient(targetBase string, timeout time.Duration) *http.Client {
	return newRelayHubHTTPClient(m.relayMgr, targetBase, timeout)
}

func evalPathOrCleanAbs(p string) string {
	p = strings.TrimSpace(p)
	if p == "" {
		return ""
	}
	abs, err := filepath.Abs(p)
	if err != nil {
		abs = filepath.Clean(p)
	}
	if real, err := procutil.EvalPath(abs); err == nil && strings.TrimSpace(real) != "" {
		return real
	}
	return filepath.Clean(abs)
}

func isFilesystemRoot(p string) bool {
	c := filepath.Clean(p)
	return c == "" || filepath.Dir(c) == c
}

// ValidateUploadPath resolves localPath (following symlinks/junctions) and blocks sensitive
// credential/config directories (~/.clowder-l, current data directory, ~/.ssh, ~/.aws,
// ~/.gnupg, ~/.kube, etc.) while allowing normal files in the instance's attachments/visuals directories.
func (m *GroupManager) ValidateUploadPath(localPath string) (string, error) {
	return ValidateUploadPathWithDirs(localPath, m.DataDir(), m.attachmentsDir, m.VisualsDir())
}

// ValidateUploadPathWithDirs is the shared upload path security check used by both Cat Groups
// and 1v1 Cat Friends file transfers.
func ValidateUploadPathWithDirs(localPath, dataDir, attachmentsDir, visualsDir string) (string, error) {
	raw := strings.TrimSpace(localPath)
	if raw == "" {
		return "", errors.New("文件路径不能为空")
	}
	absPath, err := filepath.Abs(raw)
	if err != nil {
		return "", err
	}
	realPath, err := procutil.EvalPath(absPath)
	if err != nil {
		return "", err
	}
	info, err := os.Stat(realPath)
	if err != nil {
		return "", err
	}
	if !info.Mode().IsRegular() {
		return "", errors.New("仅允许上传常规文件")
	}
	// Never allow uploading internal group key index files.
	if strings.EqualFold(filepath.Base(realPath), ".group_files.json") {
		return "", fmt.Errorf("%w: blocked internal metadata file", ErrSensitiveUploadPath)
	}

	homeCandidates := make([]string, 0, 2)
	if h, herr := os.UserHomeDir(); herr == nil && strings.TrimSpace(h) != "" {
		homeCandidates = append(homeCandidates, h)
	}
	if hh := strings.TrimSpace(procutil.HostHomeDir()); hh != "" {
		dup := false
		for _, prev := range homeCandidates {
			if procutil.SamePath(prev, hh) {
				dup = true
				break
			}
		}
		if !dup {
			homeCandidates = append(homeCandidates, hh)
		}
	}

	alwaysBlockedRel := []string{
		".ssh",
		".aws",
		".gnupg",
		".kube",
		filepath.Join(".config", "gcloud"),
		".azure",
		".docker",
		".netrc",
		".npmrc",
		".pypirc",
		".git-credentials",
	}
	for _, home := range homeCandidates {
		for _, rel := range alwaysBlockedRel {
			target := evalPathOrCleanAbs(filepath.Join(home, rel))
			if target != "" && !isFilesystemRoot(target) && procutil.HasPathPrefix(realPath, target) {
				return "", fmt.Errorf("%w: %s", ErrSensitiveUploadPath, rel)
			}
		}
	}

	// Exempt files inside the instance's own attachment/visual directories (excluding .group_files.json already blocked above).
	exemptDirs := make([]string, 0, 2)
	if att := strings.TrimSpace(attachmentsDir); att != "" {
		if resolved := evalPathOrCleanAbs(att); resolved != "" && !isFilesystemRoot(resolved) {
			exemptDirs = append(exemptDirs, resolved)
		}
	}
	if vis := strings.TrimSpace(visualsDir); vis != "" {
		if resolved := evalPathOrCleanAbs(vis); resolved != "" && !isFilesystemRoot(resolved) {
			exemptDirs = append(exemptDirs, resolved)
		}
	}
	inExempt := false
	for _, ex := range exemptDirs {
		if procutil.HasPathPrefix(realPath, ex) {
			inExempt = true
			break
		}
	}
	if !inExempt {
		for _, home := range homeCandidates {
			clowderDir := evalPathOrCleanAbs(filepath.Join(home, ".clowder-l"))
			if clowderDir != "" && !isFilesystemRoot(clowderDir) && procutil.HasPathPrefix(realPath, clowderDir) {
				return "", fmt.Errorf("%w: ~/.clowder-l", ErrSensitiveUploadPath)
			}
		}
		if resolvedData := evalPathOrCleanAbs(dataDir); resolvedData != "" && !isFilesystemRoot(resolvedData) {
			if procutil.HasPathPrefix(realPath, resolvedData) {
				return "", fmt.Errorf("%w: current clowder data directory", ErrSensitiveUploadPath)
			}
		}
	}

	return realPath, nil
}

func (m *GroupManager) fileIndexPath(topicID string) (string, error) {
	base := strings.TrimSpace(m.attachmentsDir)
	topicID = strings.TrimSpace(topicID)
	if base == "" || !IsSafeIdentifier(topicID) {
		return "", ErrInvalidGroupIdentifier
	}
	baseAbs, err := filepath.Abs(base)
	if err != nil {
		return "", err
	}
	baseClean := filepath.Clean(baseAbs)
	topicDir := filepath.Clean(filepath.Join(baseClean, topicID))
	if !procutil.HasPathPrefix(topicDir, baseClean) || procutil.SamePath(topicDir, baseClean) {
		return "", ErrInvalidGroupIdentifier
	}
	return filepath.Join(topicDir, ".group_files.json"), nil
}

func (m *GroupManager) rejectSealedInviteOnHub(ctx context.Context, hubURL, roomID string, fallbackAck func()) {
	if IsSafeGroupIdentifier(roomID) {
		if err := m.doHubJSON(ctx, hubURL, http.MethodDelete, "/relay/rooms/"+url.PathEscape(roomID)+"/members/me", nil, nil); err == nil {
			return
		}
	}
	if fallbackAck != nil {
		fallbackAck()
	}
}

func (m *GroupManager) leaveBlockedRoomInviteIfUntracked(ctx context.Context, hubURL, roomID, sealedInvite string) {
	if !IsSafeGroupIdentifier(roomID) || hubURL == "" {
		return
	}
	if _, err := m.store.GetCatGroup(ctx, roomID); err == nil {
		return
	}
	fromID, err := PeekInviteSender(sealedInvite)
	if err != nil {
		return
	}
	m.mu.RLock()
	lanMgr := m.lanMgr
	m.mu.RUnlock()
	if lanMgr != nil && lanMgr.IsBlocked(fromID) {
		m.rejectSealedInviteOnHub(ctx, hubURL, roomID, nil)
	}
}
