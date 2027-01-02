package relay

import (
	"net/http"
	"net/url"
	"strings"
)

// IsAllowedRemoteRequest restricts tunneled requests strictly to the allowlisted
// Clowder mobile/remote UI API endpoints and HTTP methods.
// Both the relay tunnel daemon and the HTTP server middleware enforce this single source of truth.
func IsAllowedRemoteRequest(method, rawPath string) bool {
	method = strings.ToUpper(strings.TrimSpace(method))
	segs, ok := parseRemoteTunnelPathSegments(rawPath)
	if !ok || len(segs) == 0 {
		return false
	}

	// Member avatar & built-in emote assets (read-only).
	if segs[0] == "avatars" || segs[0] == "emotes" {
		return method == http.MethodGet && len(segs) >= 2
	}

	if len(segs) < 3 || segs[0] != "api" || segs[1] != "v1" {
		return false
	}
	return matchRemoteAPIV1Route(method, segs[2:])
}

// isAllowedRemotePath is the package-internal alias used by tunnel dispatchers and tests.
func isAllowedRemotePath(method, rawPath string) bool {
	return IsAllowedRemoteRequest(method, rawPath)
}

// IsAllowedRemoteSSEPath restricts tunneled SSE subscriptions strictly to the
// global and per-topic event streams.
func IsAllowedRemoteSSEPath(rawPath string) bool {
	segs, ok := parseRemoteTunnelPathSegments(rawPath)
	if !ok || len(segs) < 3 || segs[0] != "api" || segs[1] != "v1" {
		return false
	}
	rest := segs[2:]
	if len(rest) == 1 && rest[0] == "events" {
		return true
	}
	return len(rest) == 3 && rest[0] == "topics" && !isReservedTopicSegment(rest[1]) && rest[2] == "events"
}

func isAllowedRemoteSSEPath(rawPath string) bool {
	return IsAllowedRemoteSSEPath(rawPath)
}

func parseRemoteTunnelPathSegments(rawPath string) ([]string, bool) {
	if rawPath == "" || rawPath[0] != '/' || strings.ContainsAny(rawPath, "\\\x00\r\n") {
		return nil, false
	}
	p := rawPath
	if idx := strings.IndexAny(p, "?#"); idx >= 0 {
		p = p[:idx]
	}
	if p == "" || p[0] != '/' || strings.HasPrefix(p, "//") || strings.Contains(p, "//") {
		return nil, false
	}
	if len(p) > 1 && strings.HasSuffix(p, "/") {
		return nil, false
	}
	rawSegs := strings.Split(p[1:], "/")
	segs := make([]string, 0, len(rawSegs))
	for _, rawSeg := range rawSegs {
		if rawSeg == "" || rawSeg == "." || rawSeg == ".." {
			return nil, false
		}
		decoded, err := url.PathUnescape(rawSeg)
		if err != nil || decoded == "" || decoded == "." || decoded == ".." {
			return nil, false
		}
		if strings.ContainsAny(decoded, "/\\\x00\r\n") {
			return nil, false
		}
		segs = append(segs, decoded)
	}
	return segs, true
}

func matchRemoteAPIV1Route(method string, rest []string) bool {
	switch rest[0] {
	case "health", "events", "harnesses", "projects", "inbox", "search":
		return method == http.MethodGet && len(rest) == 1
	case "ui-style", "user-profile":
		return (method == http.MethodGet || method == http.MethodPut) && len(rest) == 1
	case "relay":
		return method == http.MethodGet && len(rest) == 2 && rest[1] == "status"
	case "devices":
		return matchRemoteDeviceRoute(method, rest)
	case "agents":
		return matchRemoteAgentRoute(method, rest)
	case "companion":
		return matchRemoteCompanionRoute(method, rest)
	case "schedules":
		return matchRemoteScheduleRoute(method, rest)
	case "memory":
		return matchRemoteMemoryRoute(method, rest)
	case "usage":
		return matchRemoteUsageRoute(method, rest)
	case "commons":
		return matchRemoteCommonsRoute(method, rest)
	case "approvals":
		return matchRemoteApprovalRoute(method, rest)
	case "friends":
		return matchRemoteFriendRoute(method, rest)
	case "groups":
		return matchRemoteGroupRoute(method, rest)
	case "attachments":
		return matchRemoteAttachmentRoute(method, rest)
	case "stickers":
		return matchRemoteStickerRoute(method, rest)
	case "works":
		return matchRemoteWorkRoute(method, rest)
	case "plugins":
		return method == http.MethodGet && len(rest) >= 4 && rest[2] == "assets"
	case "themes":
		return method == http.MethodPost && len(rest) == 2 && rest[1] == "inspect-source"
	case "topics":
		return matchRemoteTopicRoute(method, rest)
	default:
		return false
	}
}

func matchRemoteDeviceRoute(method string, rest []string) bool {
	if len(rest) == 1 {
		return method == http.MethodGet
	}
	return len(rest) == 3 && method == http.MethodPost && rest[2] == "voucher"
}

func matchRemoteAgentRoute(method string, rest []string) bool {
	switch len(rest) {
	case 1:
		return method == http.MethodGet
	case 3:
		return rest[2] == "profile" && method == http.MethodPatch
	case 4:
		if rest[2] != "profile" {
			return false
		}
		return (rest[3] == "history" && method == http.MethodGet) ||
			(rest[3] == "restore" && method == http.MethodPost)
	default:
		return false
	}
}

func matchRemoteCompanionRoute(method string, rest []string) bool {
	switch len(rest) {
	case 1:
		return method == http.MethodGet
	case 2:
		switch rest[1] {
		case "config":
			return method == http.MethodPatch
		case "organize", "memories", "loops":
			return method == http.MethodPost
		case "organize-runs":
			return method == http.MethodGet
		case "greeting":
			return method == http.MethodDelete
		default:
			return false
		}
	case 3:
		switch rest[1] {
		case "memories":
			// Permanent memory deletion remains local-only.
			return method == http.MethodPatch
		case "loops":
			return method == http.MethodPatch || method == http.MethodDelete
		default:
			return false
		}
	case 4:
		if rest[1] != "memories" {
			return false
		}
		return (rest[3] == "history" && method == http.MethodGet) ||
			(rest[3] == "restore" && method == http.MethodPost)
	default:
		return false
	}
}

func matchRemoteScheduleRoute(method string, rest []string) bool {
	switch len(rest) {
	case 1:
		return method == http.MethodGet || method == http.MethodPost
	case 2:
		if rest[1] == "preview" {
			return method == http.MethodPost
		}
		if rest[1] == "import-paseo" || rest[1] == "test-check" {
			return false
		}
		return method == http.MethodPatch || method == http.MethodDelete
	case 3:
		if rest[1] == "import-paseo" || rest[1] == "test-check" || rest[1] == "preview" {
			return false
		}
		return (rest[2] == "run" && method == http.MethodPost) ||
			(rest[2] == "runs" && method == http.MethodGet)
	default:
		return false
	}
}

func matchRemoteMemoryRoute(method string, rest []string) bool {
	switch len(rest) {
	case 2:
		switch rest[1] {
		case "status":
			return method == http.MethodGet
		case "config":
			return method == http.MethodPut
		case "items":
			return method == http.MethodGet || method == http.MethodPost
		default:
			return false
		}
	case 3:
		return rest[1] == "items" && (method == http.MethodPut || method == http.MethodDelete)
	case 4:
		return rest[1] == "items" && method == http.MethodPost && (rest[3] == "archive" || rest[3] == "restore")
	default:
		return false
	}
}

func matchRemoteUsageRoute(method string, rest []string) bool {
	switch len(rest) {
	case 2:
		switch rest[1] {
		case "summary", "requests", "heatmap", "quotas":
			return method == http.MethodGet
		default:
			return false
		}
	case 3:
		return rest[1] == "quotas" && rest[2] == "refresh" && method == http.MethodPost
	default:
		return false
	}
}

func matchRemoteCommonsRoute(method string, rest []string) bool {
	if method != http.MethodGet {
		return false
	}
	if len(rest) == 2 && rest[1] == "overview" {
		return true
	}
	return len(rest) == 4 && rest[1] == "tables" && (rest[3] == "rows" || rest[3] == "row")
}

func matchRemoteGroupRoute(method string, rest []string) bool {
	switch len(rest) {
	case 1:
		return method == http.MethodGet || method == http.MethodPost
	case 2:
		if rest[1] == "sync" {
			return method == http.MethodPost
		}
		return method == http.MethodPatch
	case 3:
		if rest[1] == "sync" {
			return false
		}
		return method == http.MethodPost && (rest[2] == "invite" || rest[2] == "leave" || rest[2] == "messages" || rest[2] == "owner")
	case 4:
		if rest[1] == "sync" {
			return false
		}
		if rest[2] == "files" {
			return method == http.MethodGet
		}
		if rest[2] == "members" {
			return method == http.MethodDelete
		}
		return false
	default:
		return false
	}
}

func matchRemoteApprovalRoute(method string, rest []string) bool {
	switch len(rest) {
	case 1:
		return method == http.MethodGet
	case 3:
		switch rest[2] {
		case "evolution":
			return method == http.MethodGet
		case "resolve", "cancel", "undo":
			return method == http.MethodPost
		default:
			return false
		}
	default:
		return false
	}
}

func matchRemoteFriendRoute(method string, rest []string) bool {
	switch len(rest) {
	case 1:
		return method == http.MethodGet
	case 2:
		switch rest[1] {
		case "profile":
			return method == http.MethodPatch
		case "add", "send", "probe", "card", "requests":
			return false
		}
		return method == http.MethodPatch
	case 3:
		switch rest[1] {
		case "profile", "add", "send", "probe", "card", "requests":
			return false
		}
		return rest[2] == "topic" && method == http.MethodPost
	case 4:
		return rest[1] == "requests" && method == http.MethodPost && (rest[3] == "accept" || rest[3] == "reject")
	default:
		return false
	}
}

func matchRemoteAttachmentRoute(method string, rest []string) bool {
	switch len(rest) {
	case 1:
		return method == http.MethodPost
	case 2:
		return method == http.MethodGet || method == http.MethodDelete
	default:
		return false
	}
}

func matchRemoteStickerRoute(method string, rest []string) bool {
	switch len(rest) {
	case 1:
		return method == http.MethodGet || method == http.MethodPost
	case 2:
		if rest[1] == "from-attachment" {
			return method == http.MethodPost
		}
		return method == http.MethodDelete
	case 3:
		if rest[1] == "from-attachment" {
			return false
		}
		switch rest[2] {
		case "file":
			return method == http.MethodGet
		case "attach", "pin":
			return method == http.MethodPost
		default:
			return false
		}
	default:
		return false
	}
}

func matchRemoteWorkRoute(method string, rest []string) bool {
	switch len(rest) {
	case 1:
		return method == http.MethodGet || method == http.MethodPost
	case 2:
		return method == http.MethodGet || method == http.MethodPatch || method == http.MethodDelete
	case 5:
		// Only raw preview and cover metadata are allowed remotely.
		return method == http.MethodGet && rest[2] == "versions" && (rest[4] == "raw" || rest[4] == "cover")
	default:
		return false
	}
}

func isReservedTopicSegment(seg string) bool {
	switch seg {
	case "auto-pin", "auto-archive", "reorder", "unarchive-batch", "read-batch":
		return true
	default:
		return false
	}
}

func matchRemoteTopicRoute(method string, rest []string) bool {
	if len(rest) == 1 {
		return method == http.MethodGet || method == http.MethodPost
	}
	if len(rest) == 2 {
		switch rest[1] {
		case "read-batch":
			return method == http.MethodPost
		case "auto-pin", "auto-archive":
			return method == http.MethodGet || method == http.MethodPut
		}
	}
	if isReservedTopicSegment(rest[1]) {
		return false
	}
	sub := rest[2:]
	switch len(sub) {
	case 0:
		return method == http.MethodGet || method == http.MethodPatch || method == http.MethodDelete
	case 1:
		switch sub[0] {
		case "events", "relations", "file":
			return method == http.MethodGet
		case "messages":
			return method == http.MethodGet || method == http.MethodPost
		case "projects":
			return method == http.MethodPut
		case "read", "unread", "dismiss", "cancel", "retry", "archive-subtree":
			return method == http.MethodPost
		case "queue":
			return method == http.MethodGet || method == http.MethodDelete
		default:
			return false
		}
	case 2:
		switch sub[0] {
		case "visuals", "attachments":
			return method == http.MethodGet
		case "routing":
			return method == http.MethodPost && sub[1] == "preview"
		case "queue":
			if sub[1] == "order" || sub[1] == "pause" {
				return method == http.MethodPatch
			}
			return method == http.MethodDelete
		default:
			return false
		}
	case 3:
		if sub[0] == "messages" && sub[2] == "steps" {
			return method == http.MethodGet
		}
		if sub[0] == "queue" && sub[2] == "dispatch" {
			return method == http.MethodPost
		}
		return false
	default:
		return false
	}
}
