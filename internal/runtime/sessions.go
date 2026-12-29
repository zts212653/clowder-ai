package runtime

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	goruntime "runtime"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
)

// SessionScanDirs locates native local CLI session directories.
// Empty fields default to the standard user home locations.
type SessionScanDirs struct {
	ClaudeDir            string
	CodexDir             string
	AntigravityDir       string
	GeminiDir            string
	ExtraClaudeDirs      []string
	ExtraCodexDirs       []string
	ExtraAntigravityDirs []string
	ExtraGeminiDirs      []string
}

// SessionSearchOptions controls native CLI session scanning.
type SessionSearchOptions struct {
	Query             string
	Source            string            // "all" | "claude" | "codex" | "antigravity" | "gemini"
	ProjectPath       string            // optional cwd filter; empty searches all local sessions
	Since             time.Time         // optional lower bound on file modtime / turn timestamp
	Limit             int               // max hits returned (default 20)
	IncludeTools      bool              // include tool call summaries when matching/extracting
	ExcludeSessionIDs map[string]string // cli_session_id -> topic_id to skip duplicates already in Clowder
	Dirs              SessionScanDirs   // optional override for tests
}

// SessionTurn is one normalized user/assistant turn from any supported CLI transcript.
type SessionTurn struct {
	Tools       []SessionTool       `json:"tools,omitempty"`
	Attachments []SessionAttachment `json:"attachments,omitempty"`
	Index       int                 `json:"index"` // 1-based turn index within the session
	Role        string              `json:"role"`  // "user" | "assistant"
	Text        string              `json:"text"`
	Timestamp   time.Time           `json:"timestamp,omitempty"`
}

// SessionAttachment describes a file or image attached to a Clowder turn.
type SessionAttachment struct {
	ID         string `json:"id,omitempty"`
	Name       string `json:"name"`
	MimeType   string `json:"mimeType,omitempty"`
	Size       int64  `json:"size,omitempty"`
	Lines      int    `json:"lines,omitempty"`
	Path       string `json:"path,omitempty"`
	Downloaded bool   `json:"downloaded"`
	GroupID    string `json:"groupId,omitempty"`
	FileID     string `json:"fileId,omitempty"`
}

// SessionTool omits raw arguments and output.
type SessionTool struct {
	Name       string `json:"toolName"`
	Status     string `json:"status"`
	ExitCode   *int   `json:"exitCode,omitempty"`
	DurationMS int64  `json:"durationMs,omitempty"`
	Error      string `json:"error,omitempty"`
}

// SessionHit is a compact search hit returned by native CLI session scanning.
type SessionHit struct {
	Source    string    `json:"source"`
	SessionID string    `json:"sessionId"`
	Ref       string    `json:"ref"` // "<source>:<sessionId>"
	Cwd       string    `json:"cwd,omitempty"`
	TurnIndex int       `json:"turnIndex"`
	Role      string    `json:"role"`
	Snippet   string    `json:"snippet"`
	Timestamp time.Time `json:"timestamp"`
}

// SessionReadResult holds a slice of turns read from one native CLI session.
type SessionReadResult struct {
	Source     string        `json:"source"`
	SessionID  string        `json:"sessionId"`
	Ref        string        `json:"ref"`
	Cwd        string        `json:"cwd,omitempty"`
	TotalTurns int           `json:"totalTurns"`
	FromTurn   int           `json:"fromTurn"`
	ToTurn     int           `json:"toTurn"`
	Turns      []SessionTurn `json:"turns"`
}

// NativeSessionDeltaOptions controls single-pass FIFO scanning of native CLI sessions
// updated strictly after Since.
type NativeSessionDeltaOptions struct {
	Source            string
	Since             time.Time
	Limit             int
	ExcludeSessionIDs map[string]string
	SkipFirstTurn     func(firstTurnText string) bool
	Dirs              SessionScanDirs
}

// NativeSessionDigest is a compact single-pass summary of one native CLI session,
// including the genuine first turn (for self-session filtering) and latest user/assistant turns.
type NativeSessionDigest struct {
	Source            string
	SessionID         string
	Ref               string
	Cwd               string
	TotalTurns        int
	Timestamp         time.Time
	FirstTurnText     string
	RecentUserTexts   []string
	LastAssistantText string
}

type sessionFile struct {
	Source    string
	SessionID string
	Path      string
	ModTime   time.Time
}

type parsedSession struct {
	Source    string
	SessionID string
	Cwd       string
	Turns     []SessionTurn
}

func DefaultSessionScanDirs() SessionScanDirs {
	hostHome := procutil.HostHomeDir()
	claudeBase := ClaudeConfigDir()
	codexBase := CodexHomeDir()
	geminiBase := GeminiConfigDir()

	dirs := SessionScanDirs{
		ClaudeDir:      filepath.Join(claudeBase, "projects"),
		CodexDir:       filepath.Join(codexBase, "sessions"),
		AntigravityDir: filepath.Join(hostHome, ".gemini", "antigravity-cli", "brain"),
		GeminiDir:      filepath.Join(geminiBase, "tmp"),
	}
	if claudeBase == "" {
		dirs.ClaudeDir = ""
	}
	if codexBase == "" {
		dirs.CodexDir = ""
	}
	if hostHome == "" {
		dirs.AntigravityDir = ""
	}
	if geminiBase == "" {
		dirs.GeminiDir = ""
	}

	// Also include sessions stored under Clowder's persistent account-profiles/.
	dataDir := ""
	if p := strings.TrimSpace(os.Getenv("CLOWDER_DATA_PATH")); p != "" {
		dataDir = filepath.Dir(p)
	} else if hostHome != "" {
		dataDir = filepath.Join(hostHome, ".clowder-l")
	}
	if dataDir != "" {
		profilesRoot := filepath.Join(dataDir, "account-profiles")
		appendProfileSubdirs := func(adapter, sub string, dst *[]string) {
			entries, err := os.ReadDir(filepath.Join(profilesRoot, adapter))
			if err != nil {
				return
			}
			for _, ent := range entries {
				if !ent.IsDir() {
					continue
				}
				p := filepath.Join(profilesRoot, adapter, ent.Name(), sub)
				if info, err := os.Stat(p); err == nil && info.IsDir() {
					*dst = append(*dst, p)
				}
			}
		}
		appendProfileSubdirs("claude", "projects", &dirs.ExtraClaudeDirs)
		appendProfileSubdirs("codex", "sessions", &dirs.ExtraCodexDirs)
		appendProfileSubdirs("antigravity", filepath.Join(".gemini", "antigravity-cli", "brain"), &dirs.ExtraAntigravityDirs)
		appendProfileSubdirs("gemini", filepath.Join(".gemini", "tmp"), &dirs.ExtraGeminiDirs)
	}
	return dirs
}

// NormalizeSessionSource maps source aliases ("agy" -> "antigravity") to canonical names.
func NormalizeSessionSource(src string) string {
	s := strings.ToLower(strings.TrimSpace(src))
	switch s {
	case "", "all":
		return "all"
	case "agy", "antigravity":
		return "antigravity"
	case "claude", "codex", "gemini", "clowder":
		return s
	default:
		return s
	}
}

// SearchNativeSessions streams and searches local CLI session files across Claude Code,
// Codex, Antigravity (agy), and Gemini CLI without maintaining a persistent index.
func SearchNativeSessions(ctx context.Context, opts SessionSearchOptions) ([]SessionHit, error) {
	dirs := resolveDirs(opts.Dirs)
	source := NormalizeSessionSource(opts.Source)
	if source == "clowder" {
		return nil, nil
	}
	limit := opts.Limit
	if limit <= 0 {
		limit = 20
	}
	if limit > 100 {
		limit = 100
	}

	files := discoverSessionFiles(dirs, source, opts.Since, opts.ExcludeSessionIDs)
	if len(files) == 0 {
		return nil, nil
	}

	terms := splitTerms(opts.Query)
	lowerTerms := make([][]byte, len(terms))
	for i, t := range terms {
		lowerTerms[i] = []byte(strings.ToLower(t))
	}
	projectFilter := filepath.Clean(strings.TrimSpace(opts.ProjectPath))
	if opts.ProjectPath == "" {
		projectFilter = ""
	}

	workers := goruntime.NumCPU()
	if workers > 8 {
		workers = 8
	}
	if workers < 2 {
		workers = 2
	}

	jobs := make(chan sessionFile)
	var mu sync.Mutex
	var hits []SessionHit

	var wg sync.WaitGroup
	for i := 0; i < workers; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for sf := range jobs {
				if ctx.Err() != nil {
					return
				}
				fileHits := scanSingleSessionFile(sf, terms, lowerTerms, projectFilter, opts.Since, opts.IncludeTools)
				if len(fileHits) == 0 {
					continue
				}
				mu.Lock()
				hits = append(hits, fileHits...)
				mu.Unlock()
			}
		}()
	}

	for _, sf := range files {
		if ctx.Err() != nil {
			break
		}
		jobs <- sf
	}
	close(jobs)
	wg.Wait()

	sort.Slice(hits, func(i, j int) bool {
		if !hits[i].Timestamp.Equal(hits[j].Timestamp) {
			return hits[i].Timestamp.After(hits[j].Timestamp)
		}
		if hits[i].Ref != hits[j].Ref {
			return hits[i].Ref < hits[j].Ref
		}
		return hits[i].TurnIndex > hits[j].TurnIndex
	})

	if len(hits) > limit {
		hits = hits[:limit]
	}
	return hits, nil
}

// ReadNativeSession loads turns [fromTurn..toTurn] (1-based inclusive) for a native CLI session ref.
// If fromTurn <= 0 && toTurn <= 0, returns the last 10 turns (or all turns if <= 10).
func ReadNativeSession(ctx context.Context, source, sessionID string, fromTurn, toTurn int, includeTools bool, dirsOverride SessionScanDirs) (SessionReadResult, error) {
	if err := ctx.Err(); err != nil {
		return SessionReadResult{}, err
	}
	source = NormalizeSessionSource(source)
	sessionID = strings.TrimSpace(sessionID)
	if sessionID == "" {
		return SessionReadResult{}, errors.New("session id is required")
	}

	dirs := resolveDirs(dirsOverride)
	files := discoverSessionFiles(dirs, source, time.Time{}, nil)
	var parsed parsedSession
	found := false
	for i := range files {
		sf := files[i]
		if sf.SessionID == sessionID || (len(sessionID) >= 8 && strings.HasPrefix(sf.SessionID, sessionID)) {
			p, err := parseSessionFile(sf, includeTools)
			if err != nil {
				return SessionReadResult{}, err
			}
			parsed = p
			found = true
			break
		}
	}
	// Fallback for sources (e.g. Gemini CLI) whose internal JSON sessionId differs from filename.
	if !found {
		for i := range files {
			if err := ctx.Err(); err != nil {
				return SessionReadResult{}, err
			}
			p, err := parseSessionFile(files[i], includeTools)
			if err != nil {
				continue
			}
			if p.SessionID == sessionID || (len(sessionID) >= 8 && strings.HasPrefix(p.SessionID, sessionID)) {
				parsed = p
				found = true
				break
			}
		}
	}
	if !found {
		return SessionReadResult{}, fmt.Errorf("session not found: %s:%s", source, sessionID)
	}
	total := len(parsed.Turns)
	if total == 0 {
		return SessionReadResult{
			Source:     parsed.Source,
			SessionID:  parsed.SessionID,
			Ref:        parsed.Source + ":" + parsed.SessionID,
			Cwd:        parsed.Cwd,
			TotalTurns: 0,
			Turns:      []SessionTurn{},
		}, nil
	}

	if fromTurn <= 0 && toTurn <= 0 {
		if total > 10 {
			fromTurn = total - 9
		} else {
			fromTurn = 1
		}
		toTurn = total
	} else {
		if fromTurn <= 0 {
			fromTurn = 1
		}
		if toTurn <= 0 || toTurn > total {
			toTurn = total
		}
		if fromTurn > total {
			fromTurn = total
		}
		if toTurn < fromTurn {
			toTurn = fromTurn
		}
	}

	slice := parsed.Turns[fromTurn-1 : toTurn]
	return SessionReadResult{
		Source:     parsed.Source,
		SessionID:  parsed.SessionID,
		Ref:        parsed.Source + ":" + parsed.SessionID,
		Cwd:        parsed.Cwd,
		TotalTurns: total,
		FromTurn:   fromTurn,
		ToTurn:     toTurn,
		Turns:      slice,
	}, nil
}

// ListNativeSessionsSince performs a single-pass scan of native CLI session files
// updated strictly after opts.Since, returning digests in chronological (oldest-first)
// order so callers can advance watermarks without skipping older unprocessed sessions.
// When more sessions exist beyond opts.Limit, it extends the batch through any ties at
// the cutoff timestamp and reports hasMore=true.
func ListNativeSessionsSince(ctx context.Context, opts NativeSessionDeltaOptions) ([]NativeSessionDigest, bool, error) {
	if err := ctx.Err(); err != nil {
		return nil, false, err
	}
	dirs := resolveDirs(opts.Dirs)
	source := NormalizeSessionSource(opts.Source)
	if source == "clowder" {
		return nil, false, nil
	}
	limit := opts.Limit
	if limit <= 0 {
		limit = 20
	}
	files := discoverSessionFiles(dirs, source, opts.Since, opts.ExcludeSessionIDs)
	if len(files) == 0 {
		return nil, false, nil
	}

	var digests []NativeSessionDigest
	seenRef := map[string]bool{}
	for _, sf := range files {
		if err := ctx.Err(); err != nil {
			return nil, false, err
		}
		parsed, err := parseSessionFile(sf, false)
		if err != nil || len(parsed.Turns) == 0 {
			continue
		}
		if _, excluded := opts.ExcludeSessionIDs[parsed.SessionID]; excluded {
			continue
		}
		if opts.SkipFirstTurn != nil && opts.SkipFirstTurn(parsed.Turns[0].Text) {
			continue
		}
		last := parsed.Turns[len(parsed.Turns)-1]
		ts := turnOrFileTime(last.Timestamp, sf.ModTime)
		if !opts.Since.IsZero() && !ts.After(opts.Since) {
			continue
		}
		ref := parsed.Source + ":" + parsed.SessionID
		if seenRef[ref] {
			continue
		}
		seenRef[ref] = true

		var userTexts []string
		var lastAssistant string
		for i := len(parsed.Turns) - 1; i >= 0; i-- {
			t := parsed.Turns[i]
			txt := strings.TrimSpace(t.Text)
			if txt == "" {
				continue
			}
			switch t.Role {
			case "user":
				if len(userTexts) < 2 {
					userTexts = append(userTexts, txt)
				}
			case "assistant":
				if lastAssistant == "" {
					lastAssistant = txt
				}
			}
			if len(userTexts) >= 2 && lastAssistant != "" {
				break
			}
		}
		for i, j := 0, len(userTexts)-1; i < j; i, j = i+1, j-1 {
			userTexts[i], userTexts[j] = userTexts[j], userTexts[i]
		}
		digests = append(digests, NativeSessionDigest{
			Source:            parsed.Source,
			SessionID:         parsed.SessionID,
			Ref:               ref,
			Cwd:               strings.TrimSpace(parsed.Cwd),
			TotalTurns:        len(parsed.Turns),
			Timestamp:         ts,
			FirstTurnText:     parsed.Turns[0].Text,
			RecentUserTexts:   userTexts,
			LastAssistantText: lastAssistant,
		})
	}

	// Oldest-first FIFO ordering ensures advancing the watermark to the last item in the batch
	// never leaps past older unprocessed sessions.
	sort.Slice(digests, func(i, j int) bool {
		if !digests[i].Timestamp.Equal(digests[j].Timestamp) {
			return digests[i].Timestamp.Before(digests[j].Timestamp)
		}
		return digests[i].Ref < digests[j].Ref
	})

	if len(digests) <= limit {
		return digests, false, nil
	}
	cutoff := digests[limit-1].Timestamp
	end := limit
	for end < len(digests) && digests[end].Timestamp.Equal(cutoff) {
		end++
	}
	return digests[:end], end < len(digests), nil
}

func resolveDirs(override SessionScanDirs) SessionScanDirs {
	if override.ClaudeDir != "" || override.CodexDir != "" || override.AntigravityDir != "" || override.GeminiDir != "" ||
		len(override.ExtraClaudeDirs) > 0 || len(override.ExtraCodexDirs) > 0 || len(override.ExtraAntigravityDirs) > 0 || len(override.ExtraGeminiDirs) > 0 {
		return override
	}
	return DefaultSessionScanDirs()
}
