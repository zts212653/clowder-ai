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
	relayPolicyAllowed
	relayPolicyAllowedSSE
)

func (p relayRoutePolicy) String() string {
	switch p {
	case relayPolicyLocalOnly:
		return "localOnly"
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
// here AND matched against relay.IsAllowedRemoteRequest / IsAllowedRemoteSSEPath
// so local-only routes cannot accidentally leak over the remote relay tunnel.
var relayRoutePolicyTable = map[string]relayRoutePolicy{
	// --- System & Platform ---
	"GET /api/v1/health":                           relayPolicyAllowed,
	"GET /api/v1/system/runtime":                   relayPolicyLocalOnly,
	"POST /api/v1/system/restart":                  relayPolicyLocalOnly,
	"POST /api/v1/system/open":                     relayPolicyLocalOnly,
	"POST /api/v1/local/shutdown":                  relayPolicyLocalOnly,
	"POST /api/v1/local/factory-reset/begin":       relayPolicyLocalOnly,
	"POST /api/v1/local/factory-reset/resume":      relayPolicyLocalOnly,
	"GET /api/v1/companion":                        relayPolicyAllowed,
	"PATCH /api/v1/companion/config":               relayPolicyAllowed,
	"POST /api/v1/companion/organize":              relayPolicyAllowed,
	"POST /api/v1/companion/memories":              relayPolicyAllowed,
	"PATCH /api/v1/companion/memories/{id}":        relayPolicyAllowed,
	"GET /api/v1/companion/memories/{id}/history":  relayPolicyAllowed,
	"POST /api/v1/companion/memories/{id}/restore": relayPolicyAllowed,
	"DELETE /api/v1/companion/memories/{id}":       relayPolicyLocalOnly,
	"POST /api/v1/companion/loops":                 relayPolicyAllowed,
	"PATCH /api/v1/companion/loops/{id}":           relayPolicyAllowed,
	"DELETE /api/v1/companion/loops/{id}":          relayPolicyAllowed,
	"GET /api/v1/companion/captures":               relayPolicyLocalOnly,
	"POST /api/v1/companion/captures":              relayPolicyLocalOnly,
	"DELETE /api/v1/companion/captures/{id}":       relayPolicyLocalOnly,
	"POST /api/v1/companion/say":                   relayPolicyLocalOnly,
	"PUT /api/v1/companion/greeting":               relayPolicyLocalOnly,
	"DELETE /api/v1/companion/greeting":            relayPolicyAllowed,
	"POST /api/v1/client-errors":                   relayPolicyLocalOnly,
	"GET /api/v1/feedback/status":                  relayPolicyLocalOnly,
	"GET /api/v1/feedback/log-summary":             relayPolicyLocalOnly,
	"POST /api/v1/feedback/submit":                 relayPolicyLocalOnly,
	"GET /api/v1/telemetry":                        relayPolicyLocalOnly,
	"GET /api/v1/telemetry/preview":                relayPolicyLocalOnly,
	"PUT /api/v1/telemetry":                        relayPolicyLocalOnly,
	"GET /api/v1/update/auto-check":                relayPolicyLocalOnly,
	"PUT /api/v1/update/auto-check":                relayPolicyLocalOnly,
	"GET /api/v1/update/channel":                   relayPolicyLocalOnly,
	"PUT /api/v1/update/channel":                   relayPolicyLocalOnly,
	"GET /api/v1/update/status":                    relayPolicyLocalOnly,
	"GET /api/v1/update/changelog":                 relayPolicyLocalOnly,
	"POST /api/v1/update/check":                    relayPolicyLocalOnly,
	"POST /api/v1/update/apply":                    relayPolicyLocalOnly,
	"GET /api/v1/cli-updates":                      relayPolicyLocalOnly,
	"PUT /api/v1/cli-updates/auto-check":           relayPolicyLocalOnly,
	"POST /api/v1/cli-updates/dismiss":             relayPolicyLocalOnly,
	"POST /api/v1/cli-updates/check":               relayPolicyLocalOnly,
	"POST /api/v1/cli-updates/upgrade-all":         relayPolicyLocalOnly,
	"POST /api/v1/cli-updates/{id}/upgrade":        relayPolicyLocalOnly,
	"POST /api/v1/cli-updates/{id}/install":        relayPolicyLocalOnly,
	"POST /api/v1/cli-updates/{id}/cancel":         relayPolicyLocalOnly,
	"GET /api/v1/harnesses":                        relayPolicyAllowed,
	"POST /api/v1/harnesses/{id}/login":            relayPolicyLocalOnly,
	"GET /api/v1/harness-logins/{flowId}":          relayPolicyLocalOnly,
	"POST /api/v1/harness-logins/{flowId}/input":   relayPolicyLocalOnly,
	"DELETE /api/v1/harness-logins/{flowId}":       relayPolicyLocalOnly,
	"GET /api/v1/plugins":                          relayPolicyLocalOnly,
	"GET /api/v1/plugins/discover":                 relayPolicyLocalOnly,
	"POST /api/v1/plugins/install":                 relayPolicyLocalOnly,
	"POST /api/v1/plugins/check-updates":           relayPolicyLocalOnly,
	"POST /api/v1/plugins/update-all":              relayPolicyLocalOnly,
	"POST /api/v1/plugins/reload":                  relayPolicyLocalOnly,
	"PATCH /api/v1/plugins/{id}":                   relayPolicyLocalOnly,
	"GET /api/v1/plugins/{id}/settings":            relayPolicyLocalOnly,
	"PUT /api/v1/plugins/{id}/settings":            relayPolicyLocalOnly,
	"POST /api/v1/plugins/{id}/settings/test":      relayPolicyLocalOnly,
	"POST /api/v1/plugins/{id}/update":             relayPolicyLocalOnly,
	"DELETE /api/v1/plugins/{id}":                  relayPolicyLocalOnly,
	"GET /api/v1/plugins/{id}/assets/{path...}":    relayPolicyLocalOnly,
	"GET /api/v1/plugins/{id}/view/{path...}":      relayPolicyLocalOnly,

	// --- Accounts, UI Style, Relay Config & Cat Friends ---
	"GET /api/v1/accounts":                                    relayPolicyLocalOnly,
	"POST /api/v1/accounts/switch":                            relayPolicyLocalOnly,
	"POST /api/v1/accounts/add":                               relayPolicyLocalOnly,
	"POST /api/v1/accounts/token":                             relayPolicyLocalOnly,
	"POST /api/v1/accounts/claude-token":                      relayPolicyLocalOnly,
	"POST /api/v1/accounts/import-magpie":                     relayPolicyLocalOnly,
	"POST /api/v1/accounts/rediscover":                        relayPolicyLocalOnly,
	"POST /api/v1/accounts/refresh":                           relayPolicyLocalOnly,
	"POST /api/v1/accounts/auto-switch":                       relayPolicyLocalOnly,
	"PUT /api/v1/accounts/order":                              relayPolicyLocalOnly,
	"PATCH /api/v1/accounts/{id}":                             relayPolicyLocalOnly,
	"DELETE /api/v1/accounts/{id}":                            relayPolicyLocalOnly,
	"POST /api/v1/accounts/{id}/refresh":                      relayPolicyLocalOnly,
	"POST /api/v1/accounts/providers":                         relayPolicyLocalOnly,
	"PATCH /api/v1/accounts/providers/{id}":                   relayPolicyLocalOnly,
	"DELETE /api/v1/accounts/providers/{id}":                  relayPolicyLocalOnly,
	"POST /api/v1/accounts/providers/{id}/keys":               relayPolicyLocalOnly,
	"PUT /api/v1/accounts/providers/{id}/keys/order":          relayPolicyLocalOnly,
	"PATCH /api/v1/accounts/providers/{id}/keys/{keyId}":      relayPolicyLocalOnly,
	"DELETE /api/v1/accounts/providers/{id}/keys/{keyId}":     relayPolicyLocalOnly,
	"POST /api/v1/accounts/providers/{id}/keys/{keyId}/probe": relayPolicyLocalOnly,
	"GET /api/v1/ui-style":                                    relayPolicyAllowed,
	"PUT /api/v1/ui-style":                                    relayPolicyAllowed,
	"GET /api/v1/user-profile":                                relayPolicyAllowed,
	"PUT /api/v1/user-profile":                                relayPolicyAllowed,
	"GET /api/v1/relay/status":                                relayPolicyAllowed,
	"PUT /api/v1/relay/config":                                relayPolicyLocalOnly,
	"POST /api/v1/relay/pair":                                 relayPolicyLocalOnly,
	"PATCH /api/v1/relay/clients/{id}":                        relayPolicyLocalOnly,
	"DELETE /api/v1/relay/clients/{id}":                       relayPolicyLocalOnly,
	"GET /api/v1/devices":                                     relayPolicyAllowed,
	"POST /api/v1/devices/pair":                               relayPolicyLocalOnly,
	"POST /api/v1/devices/handshake-sign":                     relayPolicyLocalOnly,
	"POST /api/v1/devices/send":                               relayPolicyLocalOnly,
	"POST /api/v1/devices/{id}/probe":                         relayPolicyLocalOnly,
	"POST /api/v1/devices/{id}/voucher":                       relayPolicyAllowed,
	"PATCH /api/v1/devices/{id}":                              relayPolicyLocalOnly,
	"DELETE /api/v1/devices/{id}":                             relayPolicyLocalOnly,
	"GET /api/v1/friends":                                     relayPolicyAllowed,
	"GET /api/v1/friends/card":                                relayPolicyLocalOnly,
	"PATCH /api/v1/friends/profile":                           relayPolicyAllowed,
	"POST /api/v1/friends/add":                                relayPolicyLocalOnly,
	"POST /api/v1/friends/requests/{id}/accept":               relayPolicyAllowed,
	"POST /api/v1/friends/requests/{id}/reject":               relayPolicyAllowed,
	"DELETE /api/v1/friends/requests/{id}":                    relayPolicyLocalOnly,
	"POST /api/v1/friends/send":                               relayPolicyLocalOnly,
	"PATCH /api/v1/friends/{id}":                              relayPolicyAllowed,
	"DELETE /api/v1/friends/{id}":                             relayPolicyLocalOnly,
	"POST /api/v1/friends/{id}/probe":                         relayPolicyLocalOnly,
	"POST /api/v1/friends/{id}/topic":                         relayPolicyAllowed,
	"GET /api/v1/groups":                                      relayPolicyAllowed,
	"POST /api/v1/groups":                                     relayPolicyAllowed,
	"PATCH /api/v1/groups/{id}":                               relayPolicyAllowed,
	"POST /api/v1/groups/{id}/invite":                         relayPolicyAllowed,
	"POST /api/v1/groups/{id}/leave":                          relayPolicyAllowed,
	"POST /api/v1/groups/sync":                                relayPolicyAllowed,
	"POST /api/v1/groups/{id}/messages":                       relayPolicyAllowed,
	"GET /api/v1/groups/{id}/files/{fileId}":                  relayPolicyAllowed,
	"POST /api/v1/groups/{id}/files/{fileId}/materialize":     relayPolicyLocalOnly,
	"GET /api/v1/social/state":                                relayPolicyLocalOnly,
	"PATCH /api/v1/social/config":                             relayPolicyLocalOnly,
	"PUT /api/v1/social/profile":                              relayPolicyLocalOnly,
	"DELETE /api/v1/social/profile":                           relayPolicyLocalOnly,
	"POST /api/v1/social/profile/propose":                     relayPolicyLocalOnly,
	"GET /api/v1/social/circles":                              relayPolicyLocalOnly,
	"GET /api/v1/social/feed":                                 relayPolicyLocalOnly,
	"GET /api/v1/social/members":                              relayPolicyLocalOnly,
	"POST /api/v1/social/posts":                               relayPolicyLocalOnly,
	"DELETE /api/v1/social/posts/{id}":                        relayPolicyLocalOnly,
	"POST /api/v1/social/posts/{id}/like":                     relayPolicyLocalOnly,
	"GET /api/v1/social/posts/{id}/comments":                  relayPolicyLocalOnly,
	"POST /api/v1/social/posts/{id}/comments":                 relayPolicyLocalOnly,
	"DELETE /api/v1/social/comments/{id}":                     relayPolicyLocalOnly,
	"POST /api/v1/social/knock":                               relayPolicyLocalOnly,
	"POST /api/v1/social/report":                              relayPolicyLocalOnly,

	// --- Workbench Entities (Migration, Agents, Projects, Topics, Search) ---
	"GET /api/v1/migration/legacy-detect":                    relayPolicyLocalOnly,
	"POST /api/v1/migration/dismiss":                         relayPolicyLocalOnly,
	"POST /api/v1/migration/start":                           relayPolicyLocalOnly,
	"GET /api/v1/agents":                                     relayPolicyAllowed,
	"GET /api/v1/agent-templates":                            relayPolicyLocalOnly,
	"POST /api/v1/agents":                                    relayPolicyLocalOnly,
	"POST /api/v1/agents/sync-detected":                      relayPolicyLocalOnly,
	"PUT /api/v1/agents/order":                               relayPolicyLocalOnly,
	"PATCH /api/v1/agents/{id}":                              relayPolicyLocalOnly,
	"PATCH /api/v1/agents/{id}/profile":                      relayPolicyAllowed,
	"GET /api/v1/agents/{id}/profile/history":                relayPolicyAllowed,
	"POST /api/v1/agents/{id}/profile/restore":               relayPolicyAllowed,
	"DELETE /api/v1/agents/{id}":                             relayPolicyLocalOnly,
	"GET /api/v1/projects":                                   relayPolicyAllowed,
	"POST /api/v1/projects":                                  relayPolicyLocalOnly,
	"POST /api/v1/projects/{id}/topic-groups":                relayPolicyLocalOnly,
	"PATCH /api/v1/projects/{id}/topic-groups":               relayPolicyLocalOnly,
	"DELETE /api/v1/projects/{id}/topic-groups":              relayPolicyLocalOnly,
	"POST /api/v1/projects/{id}/topic-groups/suggest/start":  relayPolicyLocalOnly,
	"GET /api/v1/projects/{id}/topic-groups/suggest/status":  relayPolicyLocalOnly,
	"POST /api/v1/projects/{id}/topic-groups/suggest/cancel": relayPolicyLocalOnly,
	"GET /api/v1/projects/{id}/topic-groups/auto":            relayPolicyLocalOnly,
	"PUT /api/v1/projects/{id}/topic-groups/auto":            relayPolicyLocalOnly,
	"POST /api/v1/projects/{id}/topic-groups/apply":          relayPolicyLocalOnly,
	"DELETE /api/v1/projects/{id}":                           relayPolicyLocalOnly,
	"GET /api/v1/topics":                                     relayPolicyAllowed,
	"POST /api/v1/topics":                                    relayPolicyAllowed,
	"GET /api/v1/topics/auto-pin":                            relayPolicyAllowed,
	"PUT /api/v1/topics/auto-pin":                            relayPolicyAllowed,
	"GET /api/v1/topics/auto-archive":                        relayPolicyAllowed,
	"PUT /api/v1/topics/auto-archive":                        relayPolicyAllowed,
	"POST /api/v1/topics/auto-archive/run":                   relayPolicyLocalOnly,
	"PUT /api/v1/topics/reorder":                             relayPolicyLocalOnly,
	"POST /api/v1/topics/unarchive-batch":                    relayPolicyLocalOnly,
	"POST /api/v1/topics/read-batch":                         relayPolicyAllowed,
	"GET /api/v1/topics/{id}":                                relayPolicyAllowed,
	"PATCH /api/v1/topics/{id}":                              relayPolicyAllowed,
	"PUT /api/v1/topics/{id}/projects":                       relayPolicyAllowed,
	"PUT /api/v1/topics/{id}/parent":                         relayPolicyLocalOnly,
	"PUT /api/v1/topics/{id}/title":                          relayPolicyLocalOnly,
	"PUT /api/v1/topics/{id}/endless-goal":                   relayPolicyLocalOnly,
	"GET /api/v1/topics/{id}/relations":                      relayPolicyAllowed,
	"POST /api/v1/topics/{id}/spawn":                         relayPolicyLocalOnly,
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
	"GET /api/v1/approvals/{id}/feedback-draft":         relayPolicyLocalOnly,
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
	"GET /api/v1/running":                               relayPolicyLocalOnly,
	"POST /api/v1/topics/cancel-all":                    relayPolicyLocalOnly,
	"POST /api/v1/topics/{id}/cancel":                   relayPolicyAllowed,
	"POST /api/v1/topics/{id}/retry":                    relayPolicyAllowed,
	"GET /api/v1/topics/{id}/events":                    relayPolicyAllowedSSE,
	"PUT /api/v1/topics/{id}/fs-watch":                  relayPolicyLocalOnly,
	"POST /api/v1/topics/{id}/fs/create":                relayPolicyLocalOnly,
	"GET /api/v1/topics/{id}/fs/search":                 relayPolicyLocalOnly,
	"GET /api/v1/topics/{id}/git/status":                relayPolicyLocalOnly,
	"GET /api/v1/topics/{id}/git/diff":                  relayPolicyLocalOnly,
	"GET /api/v1/storage/snapshot":                      relayPolicyLocalOnly,
	"POST /api/v1/storage/scan":                         relayPolicyLocalOnly,
	"POST /api/v1/storage/scan/cancel":                  relayPolicyLocalOnly,
	"POST /api/v1/storage/clean/cancel":                 relayPolicyLocalOnly,
	"POST /api/v1/storage/reveal":                       relayPolicyLocalOnly,
	"POST /api/v1/storage/clean-worktrees":              relayPolicyLocalOnly,
	"POST /api/v1/storage/clean":                        relayPolicyLocalOnly,
	"GET /api/v1/topics/{id}/worktrees":                 relayPolicyLocalOnly,
	"POST /api/v1/topics/{id}/worktrees/verify":         relayPolicyLocalOnly,
	"POST /api/v1/topics/{id}/worktrees/remove":         relayPolicyLocalOnly,
	"GET /api/v1/topics/{id}/visuals/{name}":            relayPolicyAllowed,
	"GET /api/v1/topics/{id}/file":                      relayPolicyAllowed,
	"POST /api/v1/topics/{id}/file/reveal":              relayPolicyLocalOnly,
	"POST /api/v1/topics/{id}/file/open":                relayPolicyLocalOnly,
	"GET /api/v1/topics/{id}/files/search":              relayPolicyLocalOnly,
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
	"POST /api/v1/works/from-local":                          relayPolicyLocalOnly,
	"GET /api/v1/works/{id}":                                 relayPolicyAllowed,
	"POST /api/v1/works/{id}/open":                           relayPolicyLocalOnly,
	"POST /api/v1/works/{id}/share":                          relayPolicyLocalOnly,
	"PATCH /api/v1/works/{id}":                               relayPolicyAllowed,
	"DELETE /api/v1/works/{id}":                              relayPolicyAllowed,
	"GET /api/v1/works/{id}/versions/{ver}/raw":              relayPolicyAllowed,
	"GET /api/v1/works/{id}/versions/{ver}/cover":            relayPolicyAllowed,
	"GET /api/v1/commons/overview":                           relayPolicyAllowed,
	"GET /api/v1/commons/tables/{name}/rows":                 relayPolicyAllowed,
	"GET /api/v1/commons/tables/{name}/row":                  relayPolicyAllowed,
	"GET /api/v1/schedules":                                  relayPolicyAllowed,
	"POST /api/v1/schedules":                                 relayPolicyAllowed,
	"POST /api/v1/schedules/import-paseo":                    relayPolicyLocalOnly,
	"POST /api/v1/schedules/preview":                         relayPolicyAllowed,
	"POST /api/v1/schedules/test-check":                      relayPolicyLocalOnly,
	"PATCH /api/v1/schedules/{id}":                           relayPolicyAllowed,
	"DELETE /api/v1/schedules/{id}":                          relayPolicyAllowed,
	"POST /api/v1/schedules/{id}/run":                        relayPolicyAllowed,
	"POST /api/v1/schedules/{id}/test-check":                 relayPolicyLocalOnly,
	"GET /api/v1/schedules/{id}/runs":                        relayPolicyAllowed,
	"GET /api/v1/library":                                    relayPolicyLocalOnly,
	"POST /api/v1/library/sync":                              relayPolicyLocalOnly,
	"POST /api/v1/library/import-magpie":                     relayPolicyLocalOnly,
	"PUT /api/v1/library/instructions/agents":                relayPolicyLocalOnly,
	"POST /api/v1/library/instructions/sets":                 relayPolicyLocalOnly,
	"PUT /api/v1/library/instructions/sets/{id}":             relayPolicyLocalOnly,
	"DELETE /api/v1/library/instructions/sets/{id}":          relayPolicyLocalOnly,
	"POST /api/v1/library/instructions/presets/{id}/restore": relayPolicyLocalOnly,
	"POST /api/v1/library/mcp":                               relayPolicyLocalOnly,
	"PUT /api/v1/library/mcp/router":                         relayPolicyLocalOnly,
	"PUT /api/v1/library/mcp/router/agents/{agent}":          relayPolicyLocalOnly,
	"POST /api/v1/library/mcp/router/agents/reset":           relayPolicyLocalOnly,
	"POST /api/v1/library/mcp/router/refresh":                relayPolicyLocalOnly,
	"GET /api/v1/library/mcp/{name}":                         relayPolicyLocalOnly,
	"PUT /api/v1/library/mcp/{name}":                         relayPolicyLocalOnly,
	"PUT /api/v1/library/mcp/{name}/route":                   relayPolicyLocalOnly,
	"POST /api/v1/library/mcp/{name}/agents":                 relayPolicyLocalOnly,
	"POST /api/v1/library/mcp/{name}/toggle":                 relayPolicyLocalOnly,
	"DELETE /api/v1/library/mcp/{name}":                      relayPolicyLocalOnly,
	"POST /api/v1/library/mcp/discovered/{name}/takeover":    relayPolicyLocalOnly,
	"POST /api/v1/library/mcp/residuals/{name}/cleanup":      relayPolicyLocalOnly,
	"POST /api/v1/mcp/router":                                relayPolicyLocalOnly,
	"POST /api/v1/mcp/router/{agent}":                        relayPolicyLocalOnly,
	"POST /api/v1/library/skills/import":                     relayPolicyLocalOnly,
	"POST /api/v1/library/skills/resolve-conflicts":          relayPolicyLocalOnly,
	"GET /api/v1/library/skills/discovered/{name}/preview":   relayPolicyLocalOnly,
	"POST /api/v1/library/skills/discovered/{name}/takeover": relayPolicyLocalOnly,
	"POST /api/v1/library/skills/{name}/takeover":            relayPolicyLocalOnly,
	"POST /api/v1/library/skills/{name}/agents":              relayPolicyLocalOnly,
	"PUT /api/v1/library/skills/mode":                        relayPolicyLocalOnly,
	"DELETE /api/v1/library/skills/{name}":                   relayPolicyLocalOnly,
	"GET /api/v1/library/skills/{name}/content":              relayPolicyLocalOnly,
	"POST /api/v1/library/projects":                          relayPolicyLocalOnly,
	"DELETE /api/v1/library/projects":                        relayPolicyLocalOnly,
	"PUT /api/v1/library/projects/instructions":              relayPolicyLocalOnly,
	"PUT /api/v1/library/projects/skills":                    relayPolicyLocalOnly,
	"PUT /api/v1/library/projects/mcp":                       relayPolicyLocalOnly,

	// --- Built-in MCP, Memory, Artifacts, Ingress, Local, Usage, Terminals & Local FS ---
	"GET /api/v1/browser/ws":                         relayPolicyLocalOnly,
	"POST /api/v1/browser/mcp":                       relayPolicyLocalOnly,
	"DELETE /api/v1/browser/sessions/{id}":           relayPolicyLocalOnly,
	"GET /api/v1/browser/status":                     relayPolicyLocalOnly,
	"POST /api/v1/browser/install":                   relayPolicyLocalOnly,
	"POST /api/v1/browser/clean":                     relayPolicyLocalOnly,
	"PUT /api/v1/browser/config":                     relayPolicyLocalOnly,
	"POST /api/v1/browser/enable-mcp":                relayPolicyLocalOnly,
	"POST /api/v1/browser/uninstall":                 relayPolicyLocalOnly,
	"POST /api/v1/browser/open-chrome":               relayPolicyLocalOnly,
	"POST /api/v1/web-search/mcp":                    relayPolicyLocalOnly,
	"GET /api/v1/web-search/status":                  relayPolicyLocalOnly,
	"PUT /api/v1/web-search/config":                  relayPolicyLocalOnly,
	"POST /api/v1/web-search/test":                   relayPolicyLocalOnly,
	"POST /api/v1/web-search/search":                 relayPolicyLocalOnly,
	"POST /api/v1/web-search/enable-mcp":             relayPolicyLocalOnly,
	"POST /api/v1/web-search/uninstall":              relayPolicyLocalOnly,
	"GET /api/v1/memory/status":                      relayPolicyAllowed,
	"PUT /api/v1/memory/config":                      relayPolicyAllowed,
	"GET /api/v1/memory/items":                       relayPolicyAllowed,
	"POST /api/v1/memory/items":                      relayPolicyAllowed,
	"PUT /api/v1/memory/items/{id}":                  relayPolicyAllowed,
	"DELETE /api/v1/memory/items/{id}":               relayPolicyAllowed,
	"POST /api/v1/memory/items/{id}/archive":         relayPolicyAllowed,
	"POST /api/v1/memory/items/{id}/restore":         relayPolicyAllowed,
	"GET /api/v1/memory/dreams":                      relayPolicyLocalOnly,
	"GET /api/v1/memory/dreams/{id}":                 relayPolicyLocalOnly,
	"POST /api/v1/memory/dreams":                     relayPolicyLocalOnly,
	"POST /api/v1/memory/dreams/{id}/rollback":       relayPolicyLocalOnly,
	"PUT /api/v1/memory/mcp":                         relayPolicyLocalOnly,
	"POST /api/v1/memory/mcp":                        relayPolicyLocalOnly,
	"POST /api/v1/artifacts/mcp":                     relayPolicyLocalOnly,
	"PUT /api/v1/artifacts/mcp":                      relayPolicyLocalOnly,
	"POST /api/v1/ingest/{sourceId}":                 relayPolicyLocalOnly,
	"POST /api/v1/local/events":                      relayPolicyLocalOnly,
	"POST /api/v1/local/handover":                    relayPolicyLocalOnly,
	"POST /api/v1/local/planned-restart":             relayPolicyLocalOnly,
	"DELETE /api/v1/local/planned-restart":           relayPolicyLocalOnly,
	"POST /api/v1/local/defer-restart":               relayPolicyLocalOnly,
	"POST /api/v1/local/open-url":                    relayPolicyLocalOnly,
	"GET /api/v1/ingress/sources":                    relayPolicyLocalOnly,
	"POST /api/v1/ingress/sources":                   relayPolicyLocalOnly,
	"PATCH /api/v1/ingress/sources/{id}":             relayPolicyLocalOnly,
	"POST /api/v1/ingress/sources/{id}/rotate-token": relayPolicyLocalOnly,
	"DELETE /api/v1/ingress/sources/{id}":            relayPolicyLocalOnly,
	"GET /api/v1/usage/summary":                      relayPolicyAllowed,
	"GET /api/v1/usage/requests":                     relayPolicyAllowed,
	"GET /api/v1/usage/requests.csv":                 relayPolicyLocalOnly,
	"GET /api/v1/usage/heatmap":                      relayPolicyAllowed,
	"GET /api/v1/usage/quotas":                       relayPolicyAllowed,
	"POST /api/v1/usage/quotas/refresh":              relayPolicyAllowed,
	"GET /api/v1/usage/settings":                     relayPolicyLocalOnly,
	"PUT /api/v1/usage/settings":                     relayPolicyLocalOnly,
	"GET /api/v1/terminals":                          relayPolicyLocalOnly,
	"POST /api/v1/terminals":                         relayPolicyLocalOnly,
	"DELETE /api/v1/terminals/{id}":                  relayPolicyLocalOnly,
	"POST /api/v1/terminals/{id}/clear":              relayPolicyLocalOnly,
	"GET /api/v1/terminals/{id}/ws":                  relayPolicyLocalOnly,
	"GET /api/v1/fs/dirs":                            relayPolicyLocalOnly,
	"GET /api/v1/fs/tree":                            relayPolicyLocalOnly,
	"POST /api/v1/fs/pick":                           relayPolicyLocalOnly,
	"POST /api/v1/fs/pick-files":                     relayPolicyLocalOnly,
	"GET /api/v1/fs/clipboard-paths":                 relayPolicyLocalOnly,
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
		gotSSE := relay.IsAllowedRemoteSSEPath(samplePath)
		wantSSE := policy == relayPolicyAllowedSSE
		if gotSSE != wantSSE {
			t.Errorf("%s: route %q (sample %s) policy=%s but relay.IsAllowedRemoteSSEPath=%v (want %v)",
				loc, pat, samplePath, policy, gotSSE, wantSSE)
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
