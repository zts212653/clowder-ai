package memory

import (
	"crypto/sha256"
	"encoding/hex"
	"github.com/meow-club/clowder-ai-air/internal/procutil"
	"regexp"
	"slices"
	"strings"
	"unicode"
)

var (
	secretRe = regexp.MustCompile(`(?i)(-----[\w ]*private key|\b(?:sk|rk|pk|xox[baprs])-[a-z0-9_-]{6,}|\b(?:gh[pousr]_|github_pat_|glpat-|AKIA|ASIA|AIza|npm_|hf_|sk_live_|sk_test_|ya29\.)[a-z0-9_-]{8,}|\beyJ[\w-]+\.[\w-]+\.[\w-]+|[a-z]+://[^ /:@]+:[^ /@]+@|\b(?:bearer|basic)\s+\S+|(?:token|api[-_ ]?key|secret|private[-_ ]?key|access[-_ ]?key|password|passwd|pwd|authorization|cookie|密码|密钥|令牌)["' ]*\s*(?:[:=：]|is\s+|为|是)\s*\S+|(?-i:\b[A-Z][A-Z0-9_]*(?:KEY|TOKEN|SECRET|PASS(?:WORD|WD)?|PWD|AUTH|CREDENTIAL|COOKIE)[A-Z0-9_]*=["']?[^\s]+))`)
	opaqueRe = regexp.MustCompile(`\b[0-9a-zA-Z_+/]{40,}={0,2}`)
	wordRe   = regexp.MustCompile(`(?i)[\p{Han}]+|[a-z0-9]+`)
	punctRe  = regexp.MustCompile(`[^\p{L}\p{N}]`)
)

func safeID(s string) bool { return !secretRe.MatchString(s) && !strings.ContainsRune(s, 0) }
func safe(s string) bool {
	if !safeID(s) {
		return false
	}
	for _, v := range opaqueRe.FindAllString(s, -1) {
		if strings.IndexFunc(v, unicode.IsDigit) >= 0 && strings.IndexFunc(v, unicode.IsUpper) >= 0 && strings.IndexFunc(v, unicode.IsLower) >= 0 {
			return false
		}
	}
	return true
}
func redactText(s string) string { return secretRe.ReplaceAllString(s, "[redacted]") }
func fingerprint(s string) string {
	norm := strings.ToLower(strings.TrimRight(strings.Join(strings.Fields(s), " "), "。.!！?？;；"))
	h := sha256.Sum256([]byte(norm))
	return hex.EncodeToString(h[:])
}
func cleanProject(p string) string {
	return procutil.PathKey(p)
}
func normalizeActor(a Actor) (Actor, error) {
	a.Agent, a.Project = strings.TrimSpace(a.Agent), cleanProject(a.Project)
	if len(a.Agent) > 128 || len(a.Project) > 2048 || !safe(a.Agent) || !safeID(a.Project) || strings.IndexFunc(a.Agent, unicode.IsControl) >= 0 || strings.IndexFunc(a.Project, unicode.IsControl) >= 0 {
		return Actor{}, ErrInvalid
	}
	return a, nil
}
func checkIdentity(a Actor, requested string) error {
	if req := cleanProject(requested); req != "" && req != a.Project {
		return ErrDenied
	}
	return nil
}
func validKind(kind string) bool { return slices.Contains(Kinds, kind) }
func validScope(scope string) bool {
	return scope == ScopeGlobal || scope == ScopeProject || scope == ScopeAgent
}
func missingContextError(a Actor, scope string) error {
	switch scope {
	case ScopeAgent:
		return &ContextError{Message: "agent scope requires agent context (set CLOWDER_AGENT_ID or pass --agent)"}
	case ScopeProject:
		switch a.ProjectIssue {
		case ProjectIssueTopicNotFound:
			return &ContextError{Message: "project scope requires a valid topic bound to a project (topic not found; check CLOWDER_TOPIC_ID or --topic)"}
		case ProjectIssueTopicNoProject:
			return &ContextError{Message: "project scope requires a topic bound to a project (current topic has no bound project)"}
		default:
			return &ContextError{Message: "project scope requires a topic bound to a project (set CLOWDER_TOPIC_ID or pass --topic)"}
		}
	default:
		return ErrDenied
	}
}
func ownerFor(a Actor, scope string) (string, error) {
	switch scope {
	case ScopeGlobal:
		return "", nil
	case ScopeAgent:
		if a.Agent != "" {
			return a.Agent, nil
		}
		return "", missingContextError(a, scope)
	case ScopeProject:
		if a.Project != "" {
			return a.Project, nil
		}
		return "", missingContextError(a, scope)
	}
	return "", ErrDenied
}
func scopeIDs(scope, owner string) (projectID, agentID string) {
	if scope == ScopeProject {
		projectID = owner
	} else if scope == ScopeAgent {
		agentID = owner
	}
	return
}
func viewOf(m Memory) ItemView {
	p, a := scopeIDs(m.Scope, m.Owner)
	return ItemView{ID: m.ID, Scope: m.Scope, Kind: m.Kind, Text: m.Text, ProjectID: p, AgentID: a, UpdatedAt: nowRFC3339(m.Updated)}
}
func tokenize(s string) []string { return wordRe.FindAllString(strings.ToLower(s), -1) }
func tokenKey(s string) string   { return punctRe.ReplaceAllString(strings.ToLower(s), "") }
