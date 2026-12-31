package relay

import (
	"net/http"
	"strings"
)

// IsAllowedOwnedNodeRequest reports whether an HTTP request is permitted from a
// mutually-paired same-sovereignty computer (Nodes[]), providing full desktop workbench
// parity while keeping physical-local OS dialogs, process lifecycle, MCP servers,
// private key signing, and external ingress strictly local-only.
func IsAllowedOwnedNodeRequest(method, rawPath string) bool {
	if IsAllowedRemoteRequest(method, rawPath) {
		return true
	}
	method = strings.ToUpper(strings.TrimSpace(method))
	segs, ok := parseRemoteTunnelPathSegments(rawPath)
	if !ok || len(segs) < 3 || segs[0] != "api" || segs[1] != "v1" {
		return false
	}
	rest := segs[2:]
	if isOwnedNodeExplicitlyDenied(method, rest) {
		return false
	}
	return matchOwnedNodePatternTable(method, rest)
}

// IsAllowedOwnedNodeWSPath restricts multiplexed bidirectional E2EE WebSocket streams
// strictly to interactive terminal sessions on mutually-paired same-sovereignty hosts.
func IsAllowedOwnedNodeWSPath(rawPath string) bool {
	segs, ok := parseRemoteTunnelPathSegments(rawPath)
	if !ok || len(segs) != 5 || segs[0] != "api" || segs[1] != "v1" {
		return false
	}
	return segs[2] == "terminals" && segs[3] != "" && segs[4] == "ws"
}

func isAllowedTunnelRequest(isOwnedNode bool, method, rawPath string) bool {
	if isOwnedNode {
		return IsAllowedOwnedNodeRequest(method, rawPath)
	}
	return IsAllowedRemoteRequest(method, rawPath)
}

// isOwnedNodeExplicitlyDenied provides defense-in-depth for physical-local OS actions,
// lifecycle hooks, MCP endpoints, signing endpoints, Windows UAC, and agent-only CLI routes
// so no wildcard pattern can ever accidentally match them.
func isOwnedNodeExplicitlyDenied(method string, rest []string) bool {
	switch rest[0] {
	case "local", "elevate", "peers", "ingest":
		return true
	case "devices":
		return len(rest) >= 2 && (rest[1] == "handshake-sign" || rest[1] == "send")
	case "fs":
		return len(rest) >= 2 && (rest[1] == "pick-folder" || rest[1] == "pick-files" || rest[1] == "clipboard-paths")
	case "storage":
		return len(rest) >= 2 && rest[1] == "reveal"
	case "system":
		return len(rest) >= 2 && rest[1] == "open"
	case "browser":
		return len(rest) >= 2 && (rest[1] == "ws" || rest[1] == "open-chrome" || rest[1] == "mcp")
	case "web-search":
		return len(rest) >= 2 && rest[1] == "mcp"
	case "mcp":
		return true
	case "artifacts":
		return len(rest) == 2 && rest[1] == "mcp" && method != http.MethodPut
	case "memory":
		return len(rest) == 2 && rest[1] == "mcp" && method != http.MethodPut
	case "topics":
		if len(rest) >= 3 && (isReservedTopicSegment(rest[1]) || rest[1] == "cancel-all") {
			return !(len(rest) == 3 && rest[1] == "auto-archive" && rest[2] == "run" && method == http.MethodPost)
		}
		if len(rest) == 3 {
			switch rest[2] {
			case "dm", "ping", "handoff", "title", "endless-goal":
				return true
			}
		}
		return len(rest) == 4 && rest[2] == "file" && (rest[3] == "reveal" || rest[3] == "open")
	case "works":
		return (len(rest) == 3 && rest[2] == "open") || (len(rest) == 5 && rest[2] == "versions" && rest[4] == "reveal")
	case "friends":
		return len(rest) == 2 && (rest[1] == "profile" || rest[1] == "requests")
	case "groups":
		return len(rest) >= 2 && rest[1] == "sync"
	case "schedules":
		return len(rest) == 3 && (rest[1] == "import-paseo" || rest[1] == "test-check" || rest[1] == "preview")
	case "library":
		if len(rest) == 3 && rest[1] == "skills" && method == http.MethodDelete {
			return rest[2] == "mode" || rest[2] == "import" || rest[2] == "resolve-conflicts"
		}
		if len(rest) == 5 && rest[1] == "mcp" && rest[2] == "router" && rest[3] == "agents" && rest[4] == "reset" {
			return method != http.MethodPost
		}
	}
	return false
}

type ownedNodePattern struct {
	method   string
	segments []string
	wildcard bool // true when trailing segment is "..."
}

var ownedNodeAllowPatterns = compileOwnedNodePatterns([]string{
	"POST client-errors",
	"GET agent-templates",
	"GET running",
	"GET system/runtime",
	"POST system/restart",
	"DELETE companion/memories/{id}",
	"GET feedback/status",
	"GET feedback/log-summary",
	"POST feedback/submit",
	"POST feedback/records/sync",
	"POST feedback/records/remove",
	"GET telemetry",
	"PUT telemetry",
	"GET telemetry/preview",
	"GET update/auto-check",
	"PUT update/auto-check",
	"GET update/channel",
	"PUT update/channel",
	"GET update/status",
	"GET update/changelog",
	"POST update/check",
	"POST update/apply",
	"GET cli-updates",
	"PUT cli-updates/auto-check",
	"POST cli-updates/dismiss",
	"POST cli-updates/check",
	"POST cli-updates/upgrade-all",
	"POST cli-updates/{id}/upgrade",
	"POST cli-updates/{id}/install",
	"POST cli-updates/{id}/cancel",
	"POST harnesses/{id}/login",
	"GET harness-logins/{id}",
	"DELETE harness-logins/{id}",
	"POST harness-logins/{id}/input",
	"GET plugins",
	"GET plugins/discover",
	"POST plugins/install",
	"POST plugins/check-updates",
	"POST plugins/update-all",
	"POST plugins/reload",
	"PATCH plugins/{id}",
	"DELETE plugins/{id}",
	"GET plugins/{id}/settings",
	"PUT plugins/{id}/settings",
	"POST plugins/{id}/settings/test",
	"POST plugins/{id}/service/restart",
	"POST plugins/{id}/update",
	"GET plugins/{id}/assets/{path...}",
	"GET plugins/{id}/view/{path...}",
	"GET accounts",
	"POST accounts/switch",
	"POST accounts/add",
	"POST accounts/token",
	"POST accounts/claude-token",
	"POST accounts/import-magpie",
	"POST accounts/rediscover",
	"POST accounts/refresh",
	"POST accounts/auto-switch",
	"PUT accounts/order",
	"PATCH accounts/{id}",
	"DELETE accounts/{id}",
	"POST accounts/{id}/refresh",
	"POST accounts/providers",
	"PATCH accounts/providers/{id}",
	"DELETE accounts/providers/{id}",
	"POST accounts/providers/{id}/keys",
	"PUT accounts/providers/{id}/keys/order",
	"PATCH accounts/providers/{id}/keys/{keyId}",
	"DELETE accounts/providers/{id}/keys/{keyId}",
	"POST accounts/providers/{id}/keys/{keyId}/probe",
	"PUT relay/config",
	"POST relay/pair",
	"PATCH relay/clients/{id}",
	"DELETE relay/clients/{id}",
	"POST devices/pair",
	"PATCH devices/{id}",
	"DELETE devices/{id}",
	"POST devices/{id}/probe",
	"GET friends/card",
	"POST friends/add",
	"POST friends/send",
	"DELETE friends/{id}",
	"POST friends/{id}/block",
	"DELETE friends/blocked/{id}",
	"DELETE friends/requests/{id}",
	"POST friends/{id}/probe",
	"GET groups/{id}/files",
	"POST groups/{id}/files/{fileId}/materialize",
	"GET social/state",
	"GET social/circles",
	"GET social/feed",
	"GET social/members",
	"PATCH social/config",
	"PUT social/profile",
	"DELETE social/profile",
	"POST social/profile/propose",
	"POST social/posts",
	"DELETE social/posts/{id}",
	"POST social/posts/{id}/like",
	"GET social/posts/{id}/comments",
	"POST social/posts/{id}/comments",
	"DELETE social/comments/{id}",
	"POST social/knock",
	"POST social/report",
	"GET migration/legacy-detect",
	"POST migration/dismiss",
	"POST migration/start",
	"POST agents",
	"POST agents/sync-detected",
	"PUT agents/order",
	"PATCH agents/{id}",
	"DELETE agents/{id}",
	"POST projects",
	"DELETE projects/{id}",
	"POST projects/{id}/topic-groups",
	"PATCH projects/{id}/topic-groups",
	"DELETE projects/{id}/topic-groups",
	"GET projects/{id}/topic-groups/auto",
	"PUT projects/{id}/topic-groups/auto",
	"POST projects/{id}/topic-groups/apply",
	"GET projects/{id}/topic-groups/suggest/status",
	"POST projects/{id}/topic-groups/suggest/start",
	"POST projects/{id}/topic-groups/suggest/cancel",
	"PUT topics/reorder",
	"POST topics/unarchive-batch",
	"POST topics/cancel-all",
	"POST topics/auto-archive/run",
	"PUT topics/{id}/parent",
	"POST topics/{id}/spawn",
	"PUT topics/{id}/fs-watch",
	"GET topics/{id}/worktrees",
	"POST topics/{id}/worktrees/verify",
	"POST topics/{id}/worktrees/remove",
	"POST topics/{id}/fs/create",
	"GET topics/{id}/fs/search",
	"GET topics/{id}/files/search",
	"GET topics/{id}/git/status",
	"GET topics/{id}/git/diff",
	"GET approvals/{id}/feedback-draft",
	"GET storage/snapshot",
	"POST storage/scan",
	"POST storage/scan/cancel",
	"POST storage/clean",
	"POST storage/clean/cancel",
	"POST storage/clean-worktrees",
	"POST works/from-local",
	"POST works/{id}/share",
	"POST schedules/import-paseo",
	"POST schedules/test-check",
	"POST schedules/{id}/test-check",
	"GET library",
	"POST library/sync",
	"POST library/import-magpie",
	"PUT library/instructions/agents",
	"POST library/instructions/sets",
	"PUT library/instructions/sets/{id}",
	"DELETE library/instructions/sets/{id}",
	"POST library/instructions/presets/{id}/restore",
	"PUT library/skills/mode",
	"POST library/skills/import",
	"POST library/skills/resolve-conflicts",
	"GET library/skills/{name}/content",
	"POST library/skills/{name}/takeover",
	"POST library/skills/{name}/agents",
	"DELETE library/skills/{name}",
	"GET library/skills/discovered/{name}/preview",
	"POST library/skills/discovered/{name}/takeover",
	"POST library/mcp",
	"PUT library/mcp/router",
	"POST library/mcp/router/refresh",
	"POST library/mcp/router/agents/reset",
	"PUT library/mcp/router/agents/{agentId}",
	"GET library/mcp/{name}",
	"PUT library/mcp/{name}",
	"DELETE library/mcp/{name}",
	"PUT library/mcp/{name}/route",
	"POST library/mcp/{name}/agents",
	"POST library/mcp/{name}/toggle",
	"POST library/mcp/residuals/{name}/cleanup",
	"POST library/mcp/discovered/{name}/takeover",
	"POST library/projects",
	"DELETE library/projects",
	"PUT library/projects/instructions",
	"PUT library/projects/skills",
	"PUT library/projects/mcp",
	"GET browser/status",
	"PUT browser/config",
	"POST browser/install",
	"POST browser/clean",
	"POST browser/enable-mcp",
	"POST browser/uninstall",
	"DELETE browser/sessions/{id}",
	"GET web-search/status",
	"PUT web-search/config",
	"POST web-search/test",
	"POST web-search/search",
	"POST web-search/enable-mcp",
	"POST web-search/uninstall",
	"PUT memory/mcp",
	"GET memory/dreams",
	"POST memory/dreams",
	"GET memory/dreams/{id}",
	"POST memory/dreams/{id}/rollback",
	"PUT artifacts/mcp",
	"GET ingress/sources",
	"POST ingress/sources",
	"PATCH ingress/sources/{id}",
	"DELETE ingress/sources/{id}",
	"POST ingress/sources/{id}/rotate-token",
	"POST ingress/sources/{id}/rotate-relay-token",
	"GET usage/requests.csv",
	"GET usage/settings",
	"PUT usage/settings",
	"GET terminals",
	"POST terminals",
	"DELETE terminals/{id}",
	"POST terminals/{id}/clear",
	"GET fs/dirs",
	"GET fs/tree",
})

func compileOwnedNodePatterns(specs []string) []ownedNodePattern {
	out := make([]ownedNodePattern, 0, len(specs))
	for _, spec := range specs {
		method, pathSpec, ok := strings.Cut(spec, " ")
		if !ok {
			continue
		}
		segs := strings.Split(pathSpec, "/")
		wc := len(segs) > 0 && strings.HasSuffix(segs[len(segs)-1], "...}")
		if wc {
			segs = segs[:len(segs)-1]
		}
		out = append(out, ownedNodePattern{method: method, segments: segs, wildcard: wc})
	}
	return out
}

func matchOwnedNodePatternTable(method string, rest []string) bool {
	for _, p := range ownedNodeAllowPatterns {
		if p.method != method {
			continue
		}
		if p.wildcard {
			if len(rest) <= len(p.segments) {
				continue
			}
		} else if len(rest) != len(p.segments) {
			continue
		}
		matched := true
		for i, seg := range p.segments {
			if strings.HasPrefix(seg, "{") && strings.HasSuffix(seg, "}") {
				if rest[i] == "" {
					matched = false
					break
				}
				continue
			}
			if rest[i] != seg {
				matched = false
				break
			}
		}
		if matched {
			return true
		}
	}
	return false
}
