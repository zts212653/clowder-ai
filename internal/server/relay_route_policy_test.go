package server

import (
	"go/ast"
	"go/parser"
	"go/token"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"testing"

	"github.com/meow-club/clowder-ai-air/internal/relay"
)

type relayRoutePolicy int

const (
	relayPolicyLocalOnly relayRoutePolicy = iota
	relayPolicyOwnedNodeOnly
	relayPolicyOwnedNodeWS
	relayPolicyAllowed
	relayPolicyAllowedSSE
)

func (p relayRoutePolicy) String() string {
	switch p {
	case relayPolicyLocalOnly:
		return "localOnly"
	case relayPolicyOwnedNodeOnly:
		return "ownedNodeOnly"
	case relayPolicyOwnedNodeWS:
		return "ownedNodeWS"
	case relayPolicyAllowed:
		return "relayAllowed"
	case relayPolicyAllowedSSE:
		return "relayAllowedSSE"
	default:
		return "unknown"
	}
}

// relayRoutePolicyTable explicitly classifies every HTTP API route registered
// in internal/server. Any newly added route must be intentionally classified
// here AND matched against relay.IsAllowedRemoteRequest, relay.IsAllowedOwnedNodeRequest,
// relay.IsAllowedRemoteSSEPath, and relay.IsAllowedOwnedNodeWSPath so local-only routes
// cannot accidentally leak over any remote tunnel.
var relayRoutePolicyTable = map[string]relayRoutePolicy{
	// --- System & Platform ---
	"GET /api/v1/health":                           relayPolicyAllowed,
	"GET /api/v1/system/runtime":                   relayPolicyOwnedNodeOnly,
	"POST /api/v1/system/restart":                  relayPolicyOwnedNodeOnly,
	"POST /api/v1/system/open":                     relayPolicyLocalOnly,
	"POST /api/v1/local/shutdown":                  relayPolicyLocalOnly,
	"POST /api/v1/local/factory-reset/begin":       relayPolicyLocalOnly,
	"POST /api/v1/local/factory-reset/resume":      relayPolicyLocalOnly,
	"GET /api/v1/companion":                        relayPolicyAllowed,
	"PATCH /api/v1/companion/config":               relayPolicyAllowed,
	"POST /api/v1/companion/organize":              relayPolicyAllowed,
	"GET /api/v1/companion/organize-runs":          relayPolicyAllowed,
	"POST /api/v1/companion/memories":              relayPolicyAllowed,
	"PATCH /api/v1/companion/memories/{id}":        relayPolicyAllowed,
	"GET /api/v1/companion/memories/{id}/history":  relayPolicyAllowed,
	"POST /api/v1/companion/memories/{id}/restore": relayPolicyAllowed,
	"DELETE /api/v1/companion/memories/{id}":       relayPolicyOwnedNodeOnly,
	"POST /api/v1/companion/loops":                 relayPolicyAllowed,
	"PATCH /api/v1/companion/loops/{id}":           relayPolicyAllowed,
	"DELETE /api/v1/companion/loops/{id}":          relayPolicyAllowed,
	"GET /api/v1/companion/captures":               relayPolicyLocalOnly,
	"POST /api/v1/companion/captures":              relayPolicyLocalOnly,
	"DELETE /api/v1/companion/captures/{id}":       relayPolicyLocalOnly,
	"POST /api/v1/companion/say":                   relayPolicyLocalOnly,
	"PUT /api/v1/companion/greeting":               relayPolicyLocalOnly,
	"DELETE /api/v1/companion/greeting":            relayPolicyAllowed,
	"POST /api/v1/client-errors":                   relayPolicyOwnedNodeOnly,
	"GET /api/v1/feedback/status":                  relayPolicyOwnedNodeOnly,
	"GET /api/v1/feedback/log-summary":             relayPolicyOwnedNodeOnly,
	"POST /api/v1/feedback/submit":                 relayPolicyOwnedNodeOnly,
	"POST /api/v1/feedback/records/sync":           relayPolicyOwnedNodeOnly,
	"POST /api/v1/feedback/records/remove":         relayPolicyOwnedNodeOnly,
	"GET /api/v1/telemetry":                        relayPolicyOwnedNodeOnly,
	"GET /api/v1/telemetry/preview":                relayPolicyOwnedNodeOnly,
	"PUT /api/v1/telemetry":                        relayPolicyOwnedNodeOnly,
	"GET /api/v1/update/auto-check":                relayPolicyOwnedNodeOnly,
	"PUT /api/v1/update/auto-check":                relayPolicyOwnedNodeOnly,
	"GET /api/v1/update/channel":                   relayPolicyOwnedNodeOnly,
	"PUT /api/v1/update/channel":                   relayPolicyOwnedNodeOnly,
	"GET /api/v1/update/status":                    relayPolicyOwnedNodeOnly,
	"GET /api/v1/update/changelog":                 relayPolicyOwnedNodeOnly,
	"POST /api/v1/update/check":                    relayPolicyOwnedNodeOnly,
	"POST /api/v1/update/apply":                    relayPolicyOwnedNodeOnly,
	"GET /api/v1/cli-updates":                      relayPolicyOwnedNodeOnly,
	"PUT /api/v1/cli-updates/auto-check":           relayPolicyOwnedNodeOnly,
	"POST /api/v1/cli-updates/dismiss":             relayPolicyOwnedNodeOnly,
	"POST /api/v1/cli-updates/check":               relayPolicyOwnedNodeOnly,
	"POST /api/v1/cli-updates/upgrade-all":         relayPolicyOwnedNodeOnly,
	"POST /api/v1/cli-updates/{id}/upgrade":        relayPolicyOwnedNodeOnly,
	"POST /api/v1/cli-updates/{id}/install":        relayPolicyOwnedNodeOnly,
	"POST /api/v1/cli-updates/{id}/cancel":         relayPolicyOwnedNodeOnly,
	"GET /api/v1/harnesses":                        relayPolicyAllowed,
	"POST /api/v1/harnesses/{id}/login":            relayPolicyOwnedNodeOnly,
	"GET /api/v1/harness-logins/{flowId}":          relayPolicyOwnedNodeOnly,
	"POST /api/v1/harness-logins/{flowId}/input":   relayPolicyOwnedNodeOnly,
	"DELETE /api/v1/harness-logins/{flowId}":       relayPolicyOwnedNodeOnly,
	"GET /api/v1/themes/capabilities":              relayPolicyLocalOnly,
	"POST /api/v1/themes/inspect":                  relayPolicyLocalOnly,
	"POST /api/v1/themes/import":                   relayPolicyLocalOnly,
	"POST /api/v1/themes/inspect-source":           relayPolicyAllowed,
	"POST /api/v1/themes/import-source":            relayPolicyLocalOnly,
	"POST /api/v1/themes":                          relayPolicyLocalOnly,
	"PUT /api/v1/themes/{id}":                      relayPolicyLocalOnly,
	"GET /api/v1/themes/{id}/editor":               relayPolicyLocalOnly,
	"GET /api/v1/themes/{id}/export":               relayPolicyLocalOnly,
	"GET /api/v1/plugins":                          relayPolicyOwnedNodeOnly,
	"GET /api/v1/plugins/discover":                 relayPolicyOwnedNodeOnly,
	"POST /api/v1/plugins/install":                 relayPolicyOwnedNodeOnly,
	"POST /api/v1/plugins/check-updates":           relayPolicyOwnedNodeOnly,
	"POST /api/v1/plugins/update-all":              relayPolicyOwnedNodeOnly,
	"POST /api/v1/plugins/reload":                  relayPolicyOwnedNodeOnly,
	"PATCH /api/v1/plugins/{id}":                   relayPolicyOwnedNodeOnly,
	"GET /api/v1/plugins/{id}/settings":            relayPolicyOwnedNodeOnly,
	"PUT /api/v1/plugins/{id}/settings":            relayPolicyOwnedNodeOnly,
	"POST /api/v1/plugins/{id}/settings/test":      relayPolicyOwnedNodeOnly,
	"POST /api/v1/plugins/{id}/service/restart":    relayPolicyOwnedNodeOnly,
	"POST /api/v1/plugins/{id}/update":             relayPolicyOwnedNodeOnly,
	"DELETE /api/v1/plugins/{id}":                  relayPolicyOwnedNodeOnly,
	"GET /api/v1/plugins/{id}/assets/{path...}":    relayPolicyAllowed,
	"GET /api/v1/plugins/{id}/view/{path...}":      relayPolicyOwnedNodeOnly,
	"GET /api/v1/speech/status":                    relayPolicyLocalOnly,
	"POST /api/v1/speech/prepare":                  relayPolicyLocalOnly,
	"DELETE /api/v1/speech/prepare":                relayPolicyLocalOnly,
	"POST /api/v1/speech/transcribe":               relayPolicyLocalOnly,

	// --- Accounts, UI Style, Relay Config & Cat Friends ---
	"GET /api/v1/accounts":                                    relayPolicyOwnedNodeOnly,
	"POST /api/v1/accounts/switch":                            relayPolicyOwnedNodeOnly,
	"POST /api/v1/accounts/add":                               relayPolicyOwnedNodeOnly,
	"POST /api/v1/accounts/token":                             relayPolicyOwnedNodeOnly,
	"POST /api/v1/accounts/claude-token":                      relayPolicyOwnedNodeOnly,
	"POST /api/v1/accounts/import-magpie":                     relayPolicyOwnedNodeOnly,
	"POST /api/v1/accounts/rediscover":                        relayPolicyOwnedNodeOnly,
	"POST /api/v1/accounts/refresh":                           relayPolicyOwnedNodeOnly,
	"POST /api/v1/accounts/auto-switch":                       relayPolicyOwnedNodeOnly,
	"PUT /api/v1/accounts/order":                              relayPolicyOwnedNodeOnly,
	"PATCH /api/v1/accounts/{id}":                             relayPolicyOwnedNodeOnly,
	"DELETE /api/v1/accounts/{id}":                            relayPolicyOwnedNodeOnly,
	"POST /api/v1/accounts/{id}/refresh":                      relayPolicyOwnedNodeOnly,
	"POST /api/v1/accounts/providers":                         relayPolicyOwnedNodeOnly,
	"PATCH /api/v1/accounts/providers/{id}":                   relayPolicyOwnedNodeOnly,
	"DELETE /api/v1/accounts/providers/{id}":                  relayPolicyOwnedNodeOnly,
	"POST /api/v1/accounts/providers/{id}/keys":               relayPolicyOwnedNodeOnly,
	"PUT /api/v1/accounts/providers/{id}/keys/order":          relayPolicyOwnedNodeOnly,
	"PATCH /api/v1/accounts/providers/{id}/keys/{keyId}":      relayPolicyOwnedNodeOnly,
	"DELETE /api/v1/accounts/providers/{id}/keys/{keyId}":     relayPolicyOwnedNodeOnly,
	"POST /api/v1/accounts/providers/{id}/keys/{keyId}/probe": relayPolicyOwnedNodeOnly,
	"GET /api/v1/ui-style":                                    relayPolicyAllowed,
	"PUT /api/v1/ui-style":                                    relayPolicyAllowed,
	"GET /api/v1/user-profile":                                relayPolicyAllowed,
	"PUT /api/v1/user-profile":                                relayPolicyAllowed,
	"GET /api/v1/relay/status":                                relayPolicyAllowed,
	"PUT /api/v1/relay/config":                                relayPolicyOwnedNodeOnly,
	"POST /api/v1/relay/pair":                                 relayPolicyOwnedNodeOnly,
	"PATCH /api/v1/relay/clients/{id}":                        relayPolicyOwnedNodeOnly,
	"DELETE /api/v1/relay/clients/{id}":                       relayPolicyOwnedNodeOnly,
	"GET /api/v1/devices":                                     relayPolicyAllowed,
	"POST /api/v1/devices/pair":                               relayPolicyOwnedNodeOnly,
	"POST /api/v1/devices/handshake-sign":                     relayPolicyLocalOnly,
	"POST /api/v1/devices/send":                               relayPolicyLocalOnly,
	"POST /api/v1/devices/{id}/probe":                         relayPolicyOwnedNodeOnly,
	"POST /api/v1/devices/{id}/voucher":                       relayPolicyAllowed,
	"PATCH /api/v1/devices/{id}":                              relayPolicyOwnedNodeOnly,
	"DELETE /api/v1/devices/{id}":                             relayPolicyOwnedNodeOnly,
	"GET /api/v1/friends":                                     relayPolicyAllowed,
	"GET /api/v1/friends/card":                                relayPolicyOwnedNodeOnly,
	"PATCH /api/v1/friends/profile":                           relayPolicyAllowed,
	"POST /api/v1/friends/add":                                relayPolicyOwnedNodeOnly,
	"POST /api/v1/friends/requests/{id}/accept":               relayPolicyAllowed,
	"POST /api/v1/friends/requests/{id}/reject":               relayPolicyAllowed,
	"DELETE /api/v1/friends/requests/{id}":                    relayPolicyOwnedNodeOnly,
	"POST /api/v1/friends/send":                               relayPolicyOwnedNodeOnly,
	"PATCH /api/v1/friends/{id}":                              relayPolicyAllowed,
	"DELETE /api/v1/friends/{id}":                             relayPolicyOwnedNodeOnly,
	"POST /api/v1/friends/{id}/block":                         relayPolicyOwnedNodeOnly,
	"DELETE /api/v1/friends/blocked/{id}":                     relayPolicyOwnedNodeOnly,
	"POST /api/v1/friends/{id}/probe":                         relayPolicyOwnedNodeOnly,
	"POST /api/v1/friends/{id}/topic":                         relayPolicyAllowed,
	"GET /api/v1/groups":                                      relayPolicyAllowed,
	"POST /api/v1/groups":                                     relayPolicyAllowed,
	"PATCH /api/v1/groups/{id}":                               relayPolicyAllowed,
	"POST /api/v1/groups/{id}/invite":                         relayPolicyAllowed,
	"DELETE /api/v1/groups/{id}/members/{deviceId}":           relayPolicyAllowed,
	"POST /api/v1/groups/{id}/owner":                          relayPolicyAllowed,
	"POST /api/v1/groups/{id}/leave":                          relayPolicyAllowed,
	"POST /api/v1/groups/sync":                                relayPolicyAllowed,
	"POST /api/v1/groups/{id}/messages":                       relayPolicyAllowed,
	"GET /api/v1/groups/{id}/files":                           relayPolicyOwnedNodeOnly,
	"GET /api/v1/groups/{id}/files/{fileId}":                  relayPolicyAllowed,
	"POST /api/v1/groups/{id}/files/{fileId}/materialize":     relayPolicyOwnedNodeOnly,
	"GET /api/v1/social/state":                                relayPolicyOwnedNodeOnly,
	"PATCH /api/v1/social/config":                             relayPolicyOwnedNodeOnly,
	"PUT /api/v1/social/profile":                              relayPolicyOwnedNodeOnly,
	"DELETE /api/v1/social/profile":                           relayPolicyOwnedNodeOnly,
	"POST /api/v1/social/profile/propose":                     relayPolicyOwnedNodeOnly,
	"GET /api/v1/social/circles":                              relayPolicyOwnedNodeOnly,
	"GET /api/v1/social/feed":                                 relayPolicyOwnedNodeOnly,
	"GET /api/v1/social/members":                              relayPolicyOwnedNodeOnly,
	"POST /api/v1/social/posts":                               relayPolicyOwnedNodeOnly,
	"DELETE /api/v1/social/posts/{id}":                        relayPolicyOwnedNodeOnly,
	"POST /api/v1/social/posts/{id}/like":                     relayPolicyOwnedNodeOnly,
	"GET /api/v1/social/posts/{id}/comments":                  relayPolicyOwnedNodeOnly,
	"POST /api/v1/social/posts/{id}/comments":                 relayPolicyOwnedNodeOnly,
	"DELETE /api/v1/social/comments/{id}":                     relayPolicyOwnedNodeOnly,
	"POST /api/v1/social/knock":                               relayPolicyOwnedNodeOnly,
	"POST /api/v1/social/report":                              relayPolicyOwnedNodeOnly,

	// --- Workbench Entities (Migration, Agents, Projects, Topics, Search) ---
	"GET /api/v1/migration/legacy-detect":                    relayPolicyOwnedNodeOnly,
	"POST /api/v1/migration/dismiss":                         relayPolicyOwnedNodeOnly,
	"POST /api/v1/migration/start":                           relayPolicyOwnedNodeOnly,
	"GET /api/v1/agents":                                     relayPolicyAllowed,
	"GET /api/v1/agent-templates":                            relayPolicyOwnedNodeOnly,
	"POST /api/v1/agents":                                    relayPolicyOwnedNodeOnly,
	"POST /api/v1/agents/sync-detected":                      relayPolicyOwnedNodeOnly,
	"PUT /api/v1/agents/order":                               relayPolicyOwnedNodeOnly,
	"PATCH /api/v1/agents/{id}":                              relayPolicyOwnedNodeOnly,
	"PATCH /api/v1/agents/{id}/profile":                      relayPolicyAllowed,
	"GET /api/v1/agents/{id}/profile/history":                relayPolicyAllowed,
	"POST /api/v1/agents/{id}/profile/restore":               relayPolicyAllowed,
	"DELETE /api/v1/agents/{id}":                             relayPolicyOwnedNodeOnly,
	"GET /api/v1/projects":                                   relayPolicyAllowed,
	"POST /api/v1/projects":                                  relayPolicyOwnedNodeOnly,
	"POST /api/v1/projects/{id}/topic-groups":                relayPolicyOwnedNodeOnly,
	"PATCH /api/v1/projects/{id}/topic-groups":               relayPolicyOwnedNodeOnly,
	"DELETE /api/v1/projects/{id}/topic-groups":              relayPolicyOwnedNodeOnly,
	"POST /api/v1/projects/{id}/topic-groups/suggest/start":  relayPolicyOwnedNodeOnly,
	"GET /api/v1/projects/{id}/topic-groups/suggest/status":  relayPolicyOwnedNodeOnly,
	"POST /api/v1/projects/{id}/topic-groups/suggest/cancel": relayPolicyOwnedNodeOnly,
	"GET /api/v1/projects/{id}/topic-groups/auto":            relayPolicyOwnedNodeOnly,
	"PUT /api/v1/projects/{id}/topic-groups/auto":            relayPolicyOwnedNodeOnly,
	"POST /api/v1/projects/{id}/topic-groups/apply":          relayPolicyOwnedNodeOnly,
	"DELETE /api/v1/projects/{id}":                           relayPolicyOwnedNodeOnly,
	"GET /api/v1/topics":                                     relayPolicyAllowed,
	"POST /api/v1/topics":                                    relayPolicyAllowed,
	"GET /api/v1/topics/auto-pin":                            relayPolicyAllowed,
	"PUT /api/v1/topics/auto-pin":                            relayPolicyAllowed,
	"GET /api/v1/topics/auto-archive":                        relayPolicyAllowed,
	"PUT /api/v1/topics/auto-archive":                        relayPolicyAllowed,
	"POST /api/v1/topics/auto-archive/run":                   relayPolicyOwnedNodeOnly,
	"PUT /api/v1/topics/reorder":                             relayPolicyOwnedNodeOnly,
	"POST /api/v1/topics/unarchive-batch":                    relayPolicyOwnedNodeOnly,
	"POST /api/v1/topics/read-batch":                         relayPolicyAllowed,
	"GET /api/v1/topics/{id}":                                relayPolicyAllowed,
	"PATCH /api/v1/topics/{id}":                              relayPolicyAllowed,
	"PUT /api/v1/topics/{id}/projects":                       relayPolicyAllowed,
	"PUT /api/v1/topics/{id}/parent":                         relayPolicyOwnedNodeOnly,
	"PUT /api/v1/topics/{id}/title":                          relayPolicyLocalOnly,
	"PUT /api/v1/topics/{id}/endless-goal":                   relayPolicyLocalOnly,
	"PUT /api/v1/topics/{id}/archive":                        relayPolicyLocalOnly,
	"GET /api/v1/topics/{id}/wake":                           relayPolicyLocalOnly,
	"PUT /api/v1/topics/{id}/wake":                           relayPolicyLocalOnly,
	"DELETE /api/v1/topics/{id}/wake":                        relayPolicyLocalOnly,
	"GET /api/v1/topics/{id}/relations":                      relayPolicyAllowed,
	"POST /api/v1/topics/{id}/spawn":                         relayPolicyOwnedNodeOnly,
	"POST /api/v1/topics/{id}/archive-subtree":               relayPolicyAllowed,
	"DELETE /api/v1/topics/{id}":                             relayPolicyAllowed,
	"GET /api/v1/search":                                     relayPolicyAllowed,

	// --- Topic Interactions, Approvals, Queue, SSE, Storage & Attachments ---
	"GET /api/v1/events":                                relayPolicyAllowedSSE,
	"GET /api/v1/topics/{id}/messages":                  relayPolicyAllowed,
	"GET /api/v1/topics/{id}/messages/{msgId}/steps":    relayPolicyAllowed,
	"POST /api/v1/topics/{id}/messages":                 relayPolicyAllowed,
	"POST /api/v1/topics/{id}/dm":                       relayPolicyLocalOnly,
	"GET /api/v1/peers/topics":                          relayPolicyLocalOnly,
	"GET /api/v1/peers/topics/{id}":                     relayPolicyLocalOnly,
	"POST /api/v1/topics/{id}/ping":                     relayPolicyLocalOnly,
	"POST /api/v1/topics/{id}/handoff":                  relayPolicyLocalOnly,
	"POST /api/v1/topics/{id}/read":                     relayPolicyAllowed,
	"POST /api/v1/topics/{id}/unread":                   relayPolicyAllowed,
	"POST /api/v1/topics/{id}/dismiss":                  relayPolicyAllowed,
	"GET /api/v1/inbox":                                 relayPolicyAllowed,
	"GET /api/v1/approvals":                             relayPolicyAllowed,
	"POST /api/v1/approvals":                            relayPolicyLocalOnly,
	"GET /api/v1/approvals/{id}/evolution":              relayPolicyAllowed,
	"GET /api/v1/approvals/{id}/feedback-draft":         relayPolicyOwnedNodeOnly,
	"POST /api/v1/approvals/{id}/resolve":               relayPolicyAllowed,
	"POST /api/v1/approvals/{id}/undo":                  relayPolicyAllowed,
	"POST /api/v1/approvals/{id}/cancel":                relayPolicyAllowed,
	"POST /api/v1/elevate/run":                          relayPolicyLocalOnly,
	"GET /api/v1/elevate/session":                       relayPolicyLocalOnly,
	"DELETE /api/v1/elevate/session":                    relayPolicyLocalOnly,
	"POST /api/v1/topics/{id}/routing/preview":          relayPolicyAllowed,
	"GET /api/v1/topics/{id}/queue":                     relayPolicyAllowed,
	"PATCH /api/v1/topics/{id}/queue/order":             relayPolicyAllowed,
	"PATCH /api/v1/topics/{id}/queue/pause":             relayPolicyAllowed,
	"DELETE /api/v1/topics/{id}/queue":                  relayPolicyAllowed,
	"DELETE /api/v1/topics/{id}/queue/{entryId}":        relayPolicyAllowed,
	"POST /api/v1/topics/{id}/queue/{entryId}/dispatch": relayPolicyAllowed,
	"GET /api/v1/running":                               relayPolicyOwnedNodeOnly,
	"POST /api/v1/topics/cancel-all":                    relayPolicyOwnedNodeOnly,
	"POST /api/v1/topics/{id}/cancel":                   relayPolicyAllowed,
	"POST /api/v1/topics/{id}/retry":                    relayPolicyAllowed,
	"GET /api/v1/topics/{id}/events":                    relayPolicyAllowedSSE,
	"PUT /api/v1/topics/{id}/fs-watch":                  relayPolicyOwnedNodeOnly,
	"POST /api/v1/topics/{id}/fs/create":                relayPolicyOwnedNodeOnly,
	"GET /api/v1/topics/{id}/fs/search":                 relayPolicyOwnedNodeOnly,
	"GET /api/v1/topics/{id}/git/status":                relayPolicyOwnedNodeOnly,
	"GET /api/v1/topics/{id}/git/diff":                  relayPolicyOwnedNodeOnly,
	"GET /api/v1/storage/snapshot":                      relayPolicyOwnedNodeOnly,
	"POST /api/v1/storage/scan":                         relayPolicyOwnedNodeOnly,
	"POST /api/v1/storage/scan/cancel":                  relayPolicyOwnedNodeOnly,
	"POST /api/v1/storage/clean/cancel":                 relayPolicyOwnedNodeOnly,
	"POST /api/v1/storage/reveal":                       relayPolicyLocalOnly,
	"POST /api/v1/storage/clean-worktrees":              relayPolicyOwnedNodeOnly,
	"POST /api/v1/storage/clean":                        relayPolicyOwnedNodeOnly,
	"GET /api/v1/topics/{id}/worktrees":                 relayPolicyOwnedNodeOnly,
	"POST /api/v1/topics/{id}/worktrees/verify":         relayPolicyOwnedNodeOnly,
	"POST /api/v1/topics/{id}/worktrees/remove":         relayPolicyOwnedNodeOnly,
	"GET /api/v1/topics/{id}/visuals/{name}":            relayPolicyAllowed,
	"GET /api/v1/topics/{id}/file":                      relayPolicyAllowed,
	"POST /api/v1/topics/{id}/file/reveal":              relayPolicyLocalOnly,
	"POST /api/v1/topics/{id}/file/open":                relayPolicyLocalOnly,
	"GET /api/v1/topics/{id}/files/search":              relayPolicyOwnedNodeOnly,
	"POST /api/v1/attachments":                          relayPolicyAllowed,
	"GET /api/v1/attachments/{attId}":                   relayPolicyAllowed,
	"DELETE /api/v1/attachments/{attId}":                relayPolicyAllowed,
	"GET /api/v1/stickers":                              relayPolicyAllowed,
	"POST /api/v1/stickers":                             relayPolicyAllowed,
	"POST /api/v1/stickers/from-attachment":             relayPolicyAllowed,
	"GET /api/v1/stickers/{id}/file":                    relayPolicyAllowed,
	"POST /api/v1/stickers/{id}/attach":                 relayPolicyAllowed,
	"POST /api/v1/stickers/{id}/pin":                    relayPolicyAllowed,
	"DELETE /api/v1/stickers/{id}":                      relayPolicyAllowed,
	"GET /api/v1/topics/{id}/attachments/{attId}":       relayPolicyAllowed,

	// --- Deliverables, Commons, Schedules & Library ---
	"GET /api/v1/works":                                      relayPolicyAllowed,
	"POST /api/v1/works":                                     relayPolicyAllowed,
	"POST /api/v1/works/from-local":                          relayPolicyOwnedNodeOnly,
	"GET /api/v1/works/{id}":                                 relayPolicyAllowed,
	"POST /api/v1/works/{id}/open":                           relayPolicyLocalOnly,
	"POST /api/v1/works/{id}/share":                          relayPolicyOwnedNodeOnly,
	"PATCH /api/v1/works/{id}":                               relayPolicyAllowed,
	"DELETE /api/v1/works/{id}":                              relayPolicyAllowed,
	"GET /api/v1/works/{id}/versions/{ver}/raw":              relayPolicyAllowed,
	"GET /api/v1/works/{id}/versions/{ver}/cover":            relayPolicyAllowed,
	"POST /api/v1/works/{id}/versions/{ver}/reveal":          relayPolicyLocalOnly,
	"GET /api/v1/commons/overview":                           relayPolicyAllowed,
	"GET /api/v1/commons/tables/{name}/rows":                 relayPolicyAllowed,
	"GET /api/v1/commons/tables/{name}/row":                  relayPolicyAllowed,
	"GET /api/v1/schedules":                                  relayPolicyAllowed,
	"POST /api/v1/schedules":                                 relayPolicyAllowed,
	"POST /api/v1/schedules/import-paseo":                    relayPolicyOwnedNodeOnly,
	"POST /api/v1/schedules/preview":                         relayPolicyAllowed,
	"POST /api/v1/schedules/test-check":                      relayPolicyOwnedNodeOnly,
	"PATCH /api/v1/schedules/{id}":                           relayPolicyAllowed,
	"DELETE /api/v1/schedules/{id}":                          relayPolicyAllowed,
	"POST /api/v1/schedules/{id}/run":                        relayPolicyAllowed,
	"POST /api/v1/schedules/{id}/test-check":                 relayPolicyOwnedNodeOnly,
	"GET /api/v1/schedules/{id}/runs":                        relayPolicyAllowed,
	"GET /api/v1/library":                                    relayPolicyOwnedNodeOnly,
	"POST /api/v1/library/sync":                              relayPolicyOwnedNodeOnly,
	"POST /api/v1/library/import-magpie":                     relayPolicyOwnedNodeOnly,
	"PUT /api/v1/library/instructions/agents":                relayPolicyOwnedNodeOnly,
	"POST /api/v1/library/instructions/sets":                 relayPolicyOwnedNodeOnly,
	"PUT /api/v1/library/instructions/sets/{id}":             relayPolicyOwnedNodeOnly,
	"DELETE /api/v1/library/instructions/sets/{id}":          relayPolicyOwnedNodeOnly,
	"POST /api/v1/library/instructions/presets/{id}/restore": relayPolicyOwnedNodeOnly,
	"POST /api/v1/library/mcp":                               relayPolicyOwnedNodeOnly,
	"PUT /api/v1/library/mcp/router":                         relayPolicyOwnedNodeOnly,
	"PUT /api/v1/library/mcp/router/agents/{agent}":          relayPolicyOwnedNodeOnly,
	"POST /api/v1/library/mcp/router/agents/reset":           relayPolicyOwnedNodeOnly,
	"POST /api/v1/library/mcp/router/refresh":                relayPolicyOwnedNodeOnly,
	"GET /api/v1/library/mcp/{name}":                         relayPolicyOwnedNodeOnly,
	"PUT /api/v1/library/mcp/{name}":                         relayPolicyOwnedNodeOnly,
	"PUT /api/v1/library/mcp/{name}/route":                   relayPolicyOwnedNodeOnly,
	"POST /api/v1/library/mcp/{name}/agents":                 relayPolicyOwnedNodeOnly,
	"POST /api/v1/library/mcp/{name}/toggle":                 relayPolicyOwnedNodeOnly,
	"DELETE /api/v1/library/mcp/{name}":                      relayPolicyOwnedNodeOnly,
	"POST /api/v1/library/mcp/discovered/{name}/takeover":    relayPolicyOwnedNodeOnly,
	"POST /api/v1/library/mcp/residuals/{name}/cleanup":      relayPolicyOwnedNodeOnly,
	"POST /api/v1/mcp/router":                                relayPolicyLocalOnly,
	"POST /api/v1/mcp/router/{agent}":                        relayPolicyLocalOnly,
	"POST /api/v1/library/skills/import":                     relayPolicyOwnedNodeOnly,
	"POST /api/v1/library/skills/resolve-conflicts":          relayPolicyOwnedNodeOnly,
	"GET /api/v1/library/skills/discovered/{name}/preview":   relayPolicyOwnedNodeOnly,
	"POST /api/v1/library/skills/discovered/{name}/takeover": relayPolicyOwnedNodeOnly,
	"POST /api/v1/library/skills/{name}/takeover":            relayPolicyOwnedNodeOnly,
	"POST /api/v1/library/skills/{name}/agents":              relayPolicyOwnedNodeOnly,
	"PUT /api/v1/library/skills/mode":                        relayPolicyOwnedNodeOnly,
	"DELETE /api/v1/library/skills/{name}":                   relayPolicyOwnedNodeOnly,
	"GET /api/v1/library/skills/{name}/content":              relayPolicyOwnedNodeOnly,
	"POST /api/v1/library/projects":                          relayPolicyOwnedNodeOnly,
	"DELETE /api/v1/library/projects":                        relayPolicyOwnedNodeOnly,
	"PUT /api/v1/library/projects/instructions":              relayPolicyOwnedNodeOnly,
	"PUT /api/v1/library/projects/skills":                    relayPolicyOwnedNodeOnly,
	"PUT /api/v1/library/projects/mcp":                       relayPolicyOwnedNodeOnly,

	// --- Built-in MCP, Memory, Artifacts, Ingress, Local, Usage, Terminals & Local FS ---
	"GET /api/v1/browser/ws":                               relayPolicyLocalOnly,
	"POST /api/v1/browser/mcp":                             relayPolicyLocalOnly,
	"DELETE /api/v1/browser/sessions/{id}":                 relayPolicyOwnedNodeOnly,
	"GET /api/v1/browser/status":                           relayPolicyOwnedNodeOnly,
	"POST /api/v1/browser/install":                         relayPolicyOwnedNodeOnly,
	"POST /api/v1/browser/clean":                           relayPolicyOwnedNodeOnly,
	"PUT /api/v1/browser/config":                           relayPolicyOwnedNodeOnly,
	"POST /api/v1/browser/enable-mcp":                      relayPolicyOwnedNodeOnly,
	"POST /api/v1/browser/uninstall":                       relayPolicyOwnedNodeOnly,
	"POST /api/v1/browser/open-chrome":                     relayPolicyLocalOnly,
	"POST /api/v1/web-search/mcp":                          relayPolicyLocalOnly,
	"GET /api/v1/web-search/status":                        relayPolicyOwnedNodeOnly,
	"PUT /api/v1/web-search/config":                        relayPolicyOwnedNodeOnly,
	"POST /api/v1/web-search/test":                         relayPolicyOwnedNodeOnly,
	"POST /api/v1/web-search/search":                       relayPolicyOwnedNodeOnly,
	"POST /api/v1/web-search/enable-mcp":                   relayPolicyOwnedNodeOnly,
	"POST /api/v1/web-search/uninstall":                    relayPolicyOwnedNodeOnly,
	"GET /api/v1/memory/status":                            relayPolicyAllowed,
	"PUT /api/v1/memory/config":                            relayPolicyAllowed,
	"GET /api/v1/memory/items":                             relayPolicyAllowed,
	"POST /api/v1/memory/items":                            relayPolicyAllowed,
	"PUT /api/v1/memory/items/{id}":                        relayPolicyAllowed,
	"DELETE /api/v1/memory/items/{id}":                     relayPolicyAllowed,
	"POST /api/v1/memory/items/{id}/archive":               relayPolicyAllowed,
	"POST /api/v1/memory/items/{id}/restore":               relayPolicyAllowed,
	"GET /api/v1/memory/dreams":                            relayPolicyOwnedNodeOnly,
	"GET /api/v1/memory/dreams/{id}":                       relayPolicyOwnedNodeOnly,
	"POST /api/v1/memory/dreams":                           relayPolicyOwnedNodeOnly,
	"POST /api/v1/memory/dreams/{id}/rollback":             relayPolicyOwnedNodeOnly,
	"PUT /api/v1/memory/mcp":                               relayPolicyOwnedNodeOnly,
	"POST /api/v1/memory/mcp":                              relayPolicyLocalOnly,
	"POST /api/v1/artifacts/mcp":                           relayPolicyLocalOnly,
	"PUT /api/v1/artifacts/mcp":                            relayPolicyOwnedNodeOnly,
	"POST /api/v1/ingest/{sourceId}":                       relayPolicyLocalOnly,
	"GET /api/v1/ingest/{sourceId}/events":                 relayPolicyLocalOnly,
	"GET /api/v1/local/events/{sourceId}/events":           relayPolicyLocalOnly,
	"POST /api/v1/local/events":                            relayPolicyLocalOnly,
	"POST /api/v1/local/handover":                          relayPolicyLocalOnly,
	"POST /api/v1/local/planned-restart":                   relayPolicyLocalOnly,
	"DELETE /api/v1/local/planned-restart":                 relayPolicyLocalOnly,
	"POST /api/v1/local/defer-restart":                     relayPolicyLocalOnly,
	"POST /api/v1/local/open-url":                          relayPolicyLocalOnly,
	"GET /api/v1/ingress/sources":                          relayPolicyOwnedNodeOnly,
	"POST /api/v1/ingress/sources":                         relayPolicyOwnedNodeOnly,
	"PATCH /api/v1/ingress/sources/{id}":                   relayPolicyOwnedNodeOnly,
	"POST /api/v1/ingress/sources/{id}/rotate-token":       relayPolicyOwnedNodeOnly,
	"POST /api/v1/ingress/sources/{id}/rotate-relay-token": relayPolicyOwnedNodeOnly,
	"DELETE /api/v1/ingress/sources/{id}":                  relayPolicyOwnedNodeOnly,
	"GET /api/v1/usage/summary":                            relayPolicyAllowed,
	"GET /api/v1/usage/requests":                           relayPolicyAllowed,
	"GET /api/v1/usage/requests.csv":                       relayPolicyOwnedNodeOnly,
	"GET /api/v1/usage/heatmap":                            relayPolicyAllowed,
	"GET /api/v1/usage/quotas":                             relayPolicyAllowed,
	"POST /api/v1/usage/quotas/refresh":                    relayPolicyAllowed,
	"GET /api/v1/usage/settings":                           relayPolicyOwnedNodeOnly,
	"PUT /api/v1/usage/settings":                           relayPolicyOwnedNodeOnly,
	"GET /api/v1/terminals":                                relayPolicyOwnedNodeOnly,
	"POST /api/v1/terminals":                               relayPolicyOwnedNodeOnly,
	"DELETE /api/v1/terminals/{id}":                        relayPolicyOwnedNodeOnly,
	"POST /api/v1/terminals/{id}/clear":                    relayPolicyOwnedNodeOnly,
	"GET /api/v1/terminals/{id}/ws":                        relayPolicyOwnedNodeWS,
	"GET /api/v1/fs/dirs":                                  relayPolicyOwnedNodeOnly,
	"GET /api/v1/fs/tree":                                  relayPolicyOwnedNodeOnly,
	"POST /api/v1/fs/pick":                                 relayPolicyLocalOnly,
	"POST /api/v1/fs/pick-files":                           relayPolicyLocalOnly,
	"GET /api/v1/fs/clipboard-paths":                       relayPolicyLocalOnly,
}

var routeParamRegexp = regexp.MustCompile(`\{([^}]+)\}`)

func instantiateRoutePattern(pattern string) (method, samplePath string, ok bool) {
	parts := strings.SplitN(strings.TrimSpace(pattern), " ", 2)
	if len(parts) != 2 || !strings.HasPrefix(parts[1], "/api/v1/") {
		return "", "", false
	}
	method = strings.ToUpper(strings.TrimSpace(parts[0]))
	samplePath = routeParamRegexp.ReplaceAllStringFunc(parts[1], func(tok string) string {
		name := strings.TrimSuffix(strings.TrimPrefix(tok, "{"), "}")
		switch {
		case strings.HasSuffix(name, "..."):
			return "sub/file.txt"
		case name == "ver":
			return "1"
		default:
			return "sample-" + name
		}
	})
	return method, samplePath, true
}

func extractServerAPIRoutes(t *testing.T, dir string) map[string]string {
	t.Helper()
	entries, err := os.ReadDir(dir)
	if err != nil {
		t.Fatalf("read dir %s: %v", dir, err)
	}
	fset := token.NewFileSet()
	found := map[string]string{}
	for _, entry := range entries {
		if entry.IsDir() || !strings.HasSuffix(entry.Name(), ".go") || strings.HasSuffix(entry.Name(), "_test.go") {
			continue
		}
		path := filepath.Join(dir, entry.Name())
		file, err := parser.ParseFile(fset, path, nil, 0)
		if err != nil {
			t.Fatalf("parse %s: %v", path, err)
		}
		routes, parseErrs := extractRoutesFromAST(fset, entry.Name(), file)
		for _, pe := range parseErrs {
			t.Error(pe)
		}
		for _, r := range routes {
			if prev, exists := found[r.pattern]; exists {
				t.Errorf("duplicate route registration %q at %s (already at %s)", r.pattern, r.loc, prev)
			}
			found[r.pattern] = r.loc
		}
	}
	return found
}

type extractedRoute struct {
	pattern string
	loc     string
}

type resolvedStringList struct {
	values     []string
	unresolved bool
}

func extractRoutesFromAST(fset *token.FileSet, fileName string, file *ast.File) ([]extractedRoute, []string) {
	var routes []extractedRoute
	var errs []string

	for _, decl := range file.Decls {
		fn, ok := decl.(*ast.FuncDecl)
		if !ok || fn.Body == nil {
			continue
		}
		mapKeys := map[string]resolvedStringList{}
		muxAliases := map[string]bool{}
		collectFuncRouteBindings(fn.Body.List, mapKeys, muxAliases)
		walkRouteStmtList(fset, fileName, fn.Body.List, mapKeys, muxAliases, nil, &routes, &errs)
	}
	return routes, errs
}

func collectFuncRouteBindings(stmts []ast.Stmt, mapKeys map[string]resolvedStringList, muxAliases map[string]bool) {
	for _, stmt := range stmts {
		switch st := stmt.(type) {
		case *ast.AssignStmt:
			if len(st.Lhs) == len(st.Rhs) {
				for i := range st.Lhs {
					ident, ok := st.Lhs[i].(*ast.Ident)
					if !ok || ident.Name == "_" {
						continue
					}
					if isMuxExpr(st.Rhs[i], muxAliases) {
						muxAliases[ident.Name] = true
						continue
					}
					if list, ok := extractMapLiteralStringKeys(st.Rhs[i]); ok {
						mapKeys[ident.Name] = list
					}
				}
			}
		case *ast.DeclStmt:
			gen, ok := st.Decl.(*ast.GenDecl)
			if !ok {
				continue
			}
			for _, spec := range gen.Specs {
				vs, ok := spec.(*ast.ValueSpec)
				if !ok || len(vs.Names) != len(vs.Values) {
					continue
				}
				for i, ident := range vs.Names {
					if ident.Name == "_" {
						continue
					}
					if isMuxExpr(vs.Values[i], muxAliases) {
						muxAliases[ident.Name] = true
						continue
					}
					if list, ok := extractMapLiteralStringKeys(vs.Values[i]); ok {
						mapKeys[ident.Name] = list
					}
				}
			}
		case *ast.BlockStmt:
			collectFuncRouteBindings(st.List, mapKeys, muxAliases)
		case *ast.IfStmt:
			if st.Body != nil {
				collectFuncRouteBindings(st.Body.List, mapKeys, muxAliases)
			}
			if st.Else != nil {
				collectFuncRouteBindings([]ast.Stmt{st.Else}, mapKeys, muxAliases)
			}
		case *ast.RangeStmt:
			if st.Body != nil {
				collectFuncRouteBindings(st.Body.List, mapKeys, muxAliases)
			}
		}
	}
}

func isMuxExpr(expr ast.Expr, muxAliases map[string]bool) bool {
	if sel, ok := expr.(*ast.SelectorExpr); ok && sel.Sel.Name == "mux" {
		return true
	}
	if id, ok := expr.(*ast.Ident); ok && muxAliases[id.Name] {
		return true
	}
	return false
}

func extractMapLiteralStringKeys(expr ast.Expr) (resolvedStringList, bool) {
	comp, ok := expr.(*ast.CompositeLit)
	if !ok {
		return resolvedStringList{}, false
	}
	if _, isMap := comp.Type.(*ast.MapType); !isMap {
		return resolvedStringList{}, false
	}
	var out resolvedStringList
	for _, elt := range comp.Elts {
		kv, ok := elt.(*ast.KeyValueExpr)
		if !ok {
			out.unresolved = true
			continue
		}
		if s, ok := stringLitValue(kv.Key); ok {
			out.values = append(out.values, s)
		} else {
			out.unresolved = true
		}
	}
	return out, true
}

func walkRouteStmtList(
	fset *token.FileSet,
	fileName string,
	stmts []ast.Stmt,
	mapKeys map[string]resolvedStringList,
	muxAliases map[string]bool,
	loopVars map[string]resolvedStringList,
	routes *[]extractedRoute,
	errs *[]string,
) {
	for _, stmt := range stmts {
		switch st := stmt.(type) {
		case *ast.RangeStmt:
			nextVars := cloneResolvedMap(loopVars)
			if vals, isMapSource, ok := resolveRangeValues(st, mapKeys); ok {
				if isMapSource {
					if keyIdent, ok := st.Key.(*ast.Ident); ok && keyIdent.Name != "_" {
						nextVars[keyIdent.Name] = vals
					}
				} else if valIdent, ok := st.Value.(*ast.Ident); ok && valIdent.Name != "_" {
					nextVars[valIdent.Name] = vals
				}
			}
			if st.Body != nil {
				walkRouteStmtList(fset, fileName, st.Body.List, mapKeys, muxAliases, nextVars, routes, errs)
			}
		case *ast.BlockStmt:
			walkRouteStmtList(fset, fileName, st.List, mapKeys, muxAliases, loopVars, routes, errs)
		case *ast.IfStmt:
			if st.Body != nil {
				walkRouteStmtList(fset, fileName, st.Body.List, mapKeys, muxAliases, loopVars, routes, errs)
			}
			if st.Else != nil {
				walkRouteStmtList(fset, fileName, []ast.Stmt{st.Else}, mapKeys, muxAliases, loopVars, routes, errs)
			}
		default:
			ast.Inspect(stmt, func(n ast.Node) bool {
				call, ok := n.(*ast.CallExpr)
				if !ok {
					return true
				}
				directMux, aliasedOrOther := classifyMuxHandleCall(call, muxAliases)
				if !directMux && !aliasedOrOther {
					return true
				}
				loc := fset.Position(call.Pos()).String()
				if fileName != "" {
					pos := fset.Position(call.Pos())
					loc = fileName + ":" + strconv.Itoa(pos.Line)
				}
				if aliasedOrOther {
					*errs = append(*errs, loc+": register routes directly via s.mux.HandleFunc/Handle instead of an aliased or alternate mux")
					return false
				}
				if len(call.Args) == 0 {
					*errs = append(*errs, loc+": mux.Handle call missing pattern argument")
					return false
				}
				patterns, ok := evalPatternExpr(call.Args[0], loopVars)
				if !ok || len(patterns) == 0 {
					*errs = append(*errs, loc+": unable to statically resolve mux route pattern; keep route registrations statically inspectable")
					return false
				}
				for _, pat := range patterns {
					if pat == "/" {
						continue
					}
					*routes = append(*routes, extractedRoute{pattern: pat, loc: loc})
				}
				return false
			})
		}
	}
}

func classifyMuxHandleCall(call *ast.CallExpr, muxAliases map[string]bool) (directMux, aliasedOrOther bool) {
	sel, ok := call.Fun.(*ast.SelectorExpr)
	if !ok || (sel.Sel.Name != "HandleFunc" && sel.Sel.Name != "Handle") {
		return false, false
	}
	if muxSel, ok := sel.X.(*ast.SelectorExpr); ok && muxSel.Sel.Name == "mux" {
		return true, false
	}
	if id, ok := sel.X.(*ast.Ident); ok && muxAliases[id.Name] {
		return false, true
	}
	// Reject any other HandleFunc/Handle on an HTTP mux inside internal/server
	// production code so routes cannot bypass s.mux auditing.
	return false, true
}

func resolveRangeValues(st *ast.RangeStmt, mapKeys map[string]resolvedStringList) (vals resolvedStringList, isMapSource bool, ok bool) {
	if id, isIdent := st.X.(*ast.Ident); isIdent {
		if keys, exists := mapKeys[id.Name]; exists {
			return keys, true, true
		}
		return resolvedStringList{}, false, false
	}
	if comp, isComp := st.X.(*ast.CompositeLit); isComp {
		var out resolvedStringList
		for _, elt := range comp.Elts {
			if s, isLit := stringLitValue(elt); isLit {
				out.values = append(out.values, s)
			} else {
				out.unresolved = true
			}
		}
		return out, false, true
	}
	return resolvedStringList{}, false, false
}

func evalPatternExpr(expr ast.Expr, loopVars map[string]resolvedStringList) ([]string, bool) {
	if s, ok := stringLitValue(expr); ok {
		return []string{s}, true
	}
	if id, ok := expr.(*ast.Ident); ok {
		if list, exists := loopVars[id.Name]; exists {
			if list.unresolved || len(list.values) == 0 {
				return nil, false
			}
			return list.values, true
		}
		return nil, false
	}
	if bin, ok := expr.(*ast.BinaryExpr); ok && bin.Op == token.ADD {
		left, lok := evalPatternExpr(bin.X, loopVars)
		right, rok := evalPatternExpr(bin.Y, loopVars)
		if !lok || !rok {
			return nil, false
		}
		out := make([]string, 0, len(left)*len(right))
		for _, l := range left {
			for _, r := range right {
				out = append(out, l+r)
			}
		}
		return out, true
	}
	return nil, false
}

func stringLitValue(expr ast.Expr) (string, bool) {
	lit, ok := expr.(*ast.BasicLit)
	if !ok || lit.Kind != token.STRING {
		return "", false
	}
	s, err := strconv.Unquote(lit.Value)
	if err != nil {
		return "", false
	}
	return s, true
}

func cloneResolvedMap(in map[string]resolvedStringList) map[string]resolvedStringList {
	out := make(map[string]resolvedStringList, len(in))
	for k, v := range in {
		out[k] = v
	}
	return out
}

func TestRelayRoutePolicyCompletenessAndParity(t *testing.T) {
	t.Parallel()

	registered := extractServerAPIRoutes(t, ".")
	if len(registered) == 0 {
		t.Fatal("AST extractor found zero registered /api/v1/ routes")
	}

	// 1. Every registered route must appear in relayRoutePolicyTable and match
	//    relay.IsAllowedRemoteRequest & relay.IsAllowedRemoteSSEPath.
	regKeys := make([]string, 0, len(registered))
	for pat := range registered {
		regKeys = append(regKeys, pat)
	}
	sort.Strings(regKeys)

	for _, pat := range regKeys {
		loc := registered[pat]
		method, samplePath, ok := instantiateRoutePattern(pat)
		if !ok {
			t.Errorf("%s: unexpected non-/api/v1/ mux pattern %q", loc, pat)
			continue
		}
		policy, declared := relayRoutePolicyTable[pat]
		if !declared {
			t.Errorf("%s: unregistered route %q missing from relayRoutePolicyTable — classify it explicitly as relayPolicyLocalOnly, relayPolicyAllowed, or relayPolicyAllowedSSE", loc, pat)
			continue
		}
		gotHTTP := relay.IsAllowedRemoteRequest(method, samplePath)
		wantHTTP := policy == relayPolicyAllowed || policy == relayPolicyAllowedSSE
		if gotHTTP != wantHTTP {
			t.Errorf("%s: route %q (sample %s %s) policy=%s but relay.IsAllowedRemoteRequest=%v (want %v)",
				loc, pat, method, samplePath, policy, gotHTTP, wantHTTP)
		}
		gotOwnedHTTP := relay.IsAllowedOwnedNodeRequest(method, samplePath)
		wantOwnedHTTP := wantHTTP || policy == relayPolicyOwnedNodeOnly
		if gotOwnedHTTP != wantOwnedHTTP {
			t.Errorf("%s: route %q (sample %s %s) policy=%s but relay.IsAllowedOwnedNodeRequest=%v (want %v)",
				loc, pat, method, samplePath, policy, gotOwnedHTTP, wantOwnedHTTP)
		}
		gotSSE := relay.IsAllowedRemoteSSEPath(samplePath)
		wantSSE := policy == relayPolicyAllowedSSE
		if gotSSE != wantSSE {
			t.Errorf("%s: route %q (sample %s) policy=%s but relay.IsAllowedRemoteSSEPath=%v (want %v)",
				loc, pat, samplePath, policy, gotSSE, wantSSE)
		}
		gotWS := relay.IsAllowedOwnedNodeWSPath(samplePath)
		wantWS := policy == relayPolicyOwnedNodeWS
		if gotWS != wantWS {
			t.Errorf("%s: route %q (sample %s) policy=%s but relay.IsAllowedOwnedNodeWSPath=%v (want %v)",
				loc, pat, samplePath, policy, gotWS, wantWS)
		}
	}

	// 2. Every entry in relayRoutePolicyTable must still exist in registered routes.
	policyKeys := make([]string, 0, len(relayRoutePolicyTable))
	for pat := range relayRoutePolicyTable {
		policyKeys = append(policyKeys, pat)
	}
	sort.Strings(policyKeys)

	for _, pat := range policyKeys {
		if _, exists := registered[pat]; !exists {
			t.Errorf("stale entry %q in relayRoutePolicyTable no longer exists in internal/server route registrations", pat)
		}
	}
}

func TestRelayRoutePolicyASTExtractor(t *testing.T) {
	t.Parallel()
	src := `package server
func (s *Server) registerDemo(prefix string) {
	// Unrelated map with dynamic keys must not produce false positives.
	unrelated := map[string]int{
		"a": 1,
		prefix + "b": 2,
	}
	_ = unrelated
	s.mux.HandleFunc("GET /api/v1/demo", nil)
	routes := map[string]int{
		"GET /api/v1/mem/a": 1,
		"POST /api/v1/mem/b": 2,
	}
	for p := range routes {
		s.mux.HandleFunc(p, nil)
	}
	for _, m := range []string{"POST", "PUT"} {
		s.mux.HandleFunc(m+" /api/v1/art", nil)
	}
	s.mux.Handle("/", nil)
}
`
	fset := token.NewFileSet()
	file, err := parser.ParseFile(fset, "demo.go", src, 0)
	if err != nil {
		t.Fatalf("parse demo: %v", err)
	}
	got, errs := extractRoutesFromAST(fset, "demo.go", file)
	if len(errs) != 0 {
		t.Fatalf("unexpected parse errors: %v", errs)
	}
	want := []string{
		"GET /api/v1/demo",
		"GET /api/v1/mem/a",
		"POST /api/v1/art",
		"POST /api/v1/mem/b",
		"PUT /api/v1/art",
	}
	var patterns []string
	for _, r := range got {
		patterns = append(patterns, r.pattern)
	}
	sort.Strings(patterns)
	if strings.Join(patterns, ",") != strings.Join(want, ",") {
		t.Fatalf("extracted = %v, want %v", patterns, want)
	}

	negativeCases := []struct {
		name string
		src  string
	}{
		{
			name: "dynamic_pattern",
			src: `package server
func (s *Server) registerDynamic(p string) {
	s.mux.HandleFunc(p, nil)
}`,
		},
		{
			name: "mixed_map_keys",
			src: `package server
func (s *Server) registerMixedMap(prefix string) {
	routes := map[string]int{"GET /api/v1/known": 1, prefix + "extra": 2}
	for p := range routes {
		s.mux.HandleFunc(p, nil)
	}
}`,
		},
		{
			name: "mixed_slice_elements",
			src: `package server
import "net/http"
func (s *Server) registerMixedSlice() {
	for _, m := range []string{"POST", http.MethodPut} {
		s.mux.HandleFunc(m+" /api/v1/demo", nil)
	}
}`,
		},
		{
			name: "aliased_mux",
			src: `package server
func (s *Server) registerAliased() {
	mux := s.mux
	mux.HandleFunc("GET /api/v1/extra", nil)
}`,
		},
	}
	for _, tc := range negativeCases {
		t.Run(tc.name, func(t *testing.T) {
			f, err := parser.ParseFile(fset, tc.name+".go", tc.src, 0)
			if err != nil {
				t.Fatalf("parse %s: %v", tc.name, err)
			}
			routes, badErrs := extractRoutesFromAST(fset, tc.name+".go", f)
			if len(badErrs) == 0 {
				t.Fatalf("%s: expected AST extractor error, got routes=%v errs=%v", tc.name, routes, badErrs)
			}
		})
	}
}
