package migration

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"sort"
	"strings"

	"github.com/meow-club/clowder-ai-air/internal/store"
)

// transcripts.go imports v1 session transcripts into the v2 store.
//
// v1 layout (measured 2026-12-24, see the go-v2 migration evaluation doc 8.6):
//
//	threads/<threadId>/<adapter>/sessions/<uuid>/invocations.v1.sqlite
//
// Each session database is self-contained: its canonical table carries the
// ordered event stream with full event JSON in the projection column. The
// event vocabulary is closed (text / done / session_init /
// request_generation_assembled, observed, terminal / error); only text and
// error carry payloads. ETL rules (8.6.1 / 8.6.2):
//
//   - one v1 session (sessionId) becomes one v2 topic
//   - one invocation becomes one turn: text.content is the user prompt and
//     the text.assistantOutputFragment values of the invocation fold in
//     order into the assistant reply
//   - error events land in the assistant message error_text with status=error
//   - lifecycle-only events (done, session_init, request_generation_*) mark
//     boundaries and produce no messages
//
// Import is idempotent per session: a session whose topic already exists is
// skipped, so re-running against an already-imported tree is a no-op.

// v1InvocationDBName is the fixed file name of a v1 session database.
const v1InvocationDBName = "invocations.v1.sqlite"

// maxImportTitleRunes bounds topic titles derived from v1 thread ids.
const maxImportTitleRunes = 80

// TranscriptsImportResult reports what one ImportTranscripts run did.
type TranscriptsImportResult struct {
	Sessions         int      `json:"sessions"` // v1 session databases discovered
	TopicsImported   int      `json:"topicsImported"`
	TopicsSkipped    int      `json:"topicsSkipped"` // topic already present or session empty
	MessagesImported int      `json:"messagesImported"`
	SessionErrors    []string `json:"sessionErrors,omitempty"`
}

// v1Projection mirrors the self-contained event envelope stored in the v1
// canonical projection column.
type v1Projection struct {
	V            int    `json:"v"`
	T            int64  `json:"t"`
	ThreadID     string `json:"threadId"`
	CatID        string `json:"catId"`
	SessionID    string `json:"sessionId"`
	CLISessionID string `json:"cliSessionId"`
	InvocationID string `json:"invocationId"`
	EventNo      int64  `json:"eventNo"`
	Event        struct {
		Type                    string          `json:"type"`
		Content                 string          `json:"content"`
		AssistantOutputFragment string          `json:"assistantOutputFragment"`
		Error                   json.RawMessage `json:"error"`
	} `json:"event"`
}

// v1Invocation accumulates one v1 invocation (one agent turn).
type v1Invocation struct {
	user      string
	hasUser   bool
	assistant strings.Builder
	errText   string
	hasError  bool
}

// ImportTranscripts walks the v1 transcripts tree at root and imports every
// session database into st. Per-session failures are recorded in the result
// and do not abort the walk.
func ImportTranscripts(ctx context.Context, st *store.Store, root string) (TranscriptsImportResult, error) {
	res := TranscriptsImportResult{}
	dbs, err := findV1InvocationDBs(root)
	if err != nil {
		return res, err
	}
	for _, path := range dbs {
		res.Sessions++
		if err := importV1SessionDB(ctx, st, path, &res); err != nil {
			res.SessionErrors = append(res.SessionErrors, fmt.Sprintf("%s: %v", path, err))
		}
	}
	return res, nil
}

func findV1InvocationDBs(root string) ([]string, error) {
	if strings.TrimSpace(root) == "" {
		return nil, errors.New("missing source directory")
	}
	info, err := os.Stat(root)
	if err != nil {
		return nil, err
	}
	if !info.IsDir() {
		return nil, fmt.Errorf("not a directory: %s", root)
	}
	var out []string
	walkErr := filepath.WalkDir(root, func(p string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if d.Type().IsRegular() && d.Name() == v1InvocationDBName {
			out = append(out, p)
		}
		return nil
	})
	if walkErr != nil {
		return nil, walkErr
	}
	sort.Strings(out)
	return out, nil
}

func importV1SessionDB(ctx context.Context, st *store.Store, path string, res *TranscriptsImportResult) error {
	events, unreadable, err := readV1CanonicalEvents(ctx, path)
	if err != nil {
		return err
	}
	if unreadable > 0 {
		res.SessionErrors = append(res.SessionErrors, fmt.Sprintf("%s: skipped %d unreadable projection row(s)", path, unreadable))
	}
	if len(events) == 0 {
		res.TopicsSkipped++
		return nil
	}

	sessionID, threadID := v1SessionIdentity(events, filepath.Base(filepath.Dir(path)))
	topicID := sessionID
	if topicID == "" {
		topicID = threadID
	}
	if _, err := st.GetTopic(ctx, topicID); err == nil {
		res.TopicsSkipped++
		return nil
	} else if !errors.Is(err, store.ErrNotFound) {
		return err
	}

	title := threadID
	if title == "" {
		title = topicID
	}
	topic := store.Topic{
		ID:          topicID,
		Title:       truncateRunes(title, maxImportTitleRunes),
		TitleSource: store.TitleSourceAuto,
	}
	if _, err := st.CreateTopic(ctx, topic, nil); err != nil {
		return err
	}

	messages := 0
	for _, inv := range planV1Invocations(events) {
		if err := inv.emit(ctx, st, topicID, &messages); err != nil {
			return err
		}
	}
	res.TopicsImported++
	res.MessagesImported += messages
	return nil
}

// readV1CanonicalEvents reads the canonical event stream in logical order.
// Individual rows whose projection fails to parse are skipped and counted in
// the returned unreadable tally; only a broken database aborts the import.
func readV1CanonicalEvents(ctx context.Context, path string) (events []v1Projection, unreadable int, err error) {
	dsn := fmt.Sprintf("file:%s?mode=ro&_pragma=busy_timeout(1000)&_pragma=query_only(ON)", path)
	db, err := sql.Open("sqlite", dsn)
	if err != nil {
		return nil, 0, fmt.Errorf("open v1 session db: %w", err)
	}
	defer db.Close()
	rows, err := db.QueryContext(ctx, `SELECT projection FROM canonical ORDER BY logical_no ASC`)
	if err != nil {
		return nil, 0, fmt.Errorf("query canonical: %w", err)
	}
	defer rows.Close()
	for rows.Next() {
		var raw string
		if scanErr := rows.Scan(&raw); scanErr != nil {
			return nil, unreadable, scanErr
		}
		var p v1Projection
		if jsonErr := json.Unmarshal([]byte(raw), &p); jsonErr != nil {
			unreadable++
			continue
		}
		events = append(events, p)
	}
	return events, unreadable, rows.Err()
}

// v1SessionIdentity extracts the session and thread identity from the event
// stream, falling back to the session directory name for the session id when
// the stream never carried one.
func v1SessionIdentity(events []v1Projection, fallbackSession string) (sessionID, threadID string) {
	for _, p := range events {
		if sessionID == "" && p.SessionID != "" {
			sessionID = p.SessionID
		}
		if threadID == "" && p.ThreadID != "" {
			threadID = p.ThreadID
		}
		if sessionID != "" && threadID != "" {
			break
		}
	}
	if sessionID == "" {
		sessionID = fallbackSession
	}
	return sessionID, threadID
}

// planV1Invocations folds the ordered event stream into per-invocation turn
// builders, preserving first-appearance order.
func planV1Invocations(events []v1Projection) []*v1Invocation {
	byKey := map[string]*v1Invocation{}
	order := []string{}
	for _, p := range events {
		key := p.InvocationID
		inv, ok := byKey[key]
		if !ok {
			inv = &v1Invocation{}
			byKey[key] = inv
			order = append(order, key)
		}
		switch p.Event.Type {
		case "text":
			if !inv.hasUser && p.Event.Content != "" {
				inv.user = p.Event.Content
				inv.hasUser = true
			}
			if p.Event.AssistantOutputFragment != "" {
				inv.assistant.WriteString(p.Event.AssistantOutputFragment)
			}
		case "error":
			if !inv.hasError {
				if txt, ok := v1ErrorText(p.Event.Error); ok {
					inv.errText = txt
					inv.hasError = true
				}
			}
		}
		// Lifecycle-only events (session_init, done, request_generation_*)
		// and unknown types produce no messages.
	}
	out := make([]*v1Invocation, 0, len(order))
	for _, key := range order {
		out = append(out, byKey[key])
	}
	return out
}

// v1ErrorText normalizes the v1 error payload, which was observed both as a
// plain string and as a structured value.
func v1ErrorText(raw json.RawMessage) (string, bool) {
	if len(raw) == 0 || string(raw) == "null" {
		return "", false
	}
	var s string
	if err := json.Unmarshal(raw, &s); err == nil {
		return s, s != ""
	}
	return string(raw), true
}

// emit writes the invocation user prompt and folded assistant reply as v2
// messages.
func (inv *v1Invocation) emit(ctx context.Context, st *store.Store, topicID string, count *int) error {
	if inv.hasUser {
		if _, err := st.CreateMessage(ctx, store.Message{
			TopicID:    topicID,
			SenderType: store.SenderUser,
			Content:    inv.user,
		}); err != nil {
			return err
		}
		*count++
	}
	if inv.assistant.Len() > 0 || inv.hasError {
		m := store.Message{
			TopicID:    topicID,
			SenderType: store.SenderAgent,
			Content:    inv.assistant.String(),
			ErrorText:  inv.errText,
		}
		if inv.hasError {
			m.Status = store.StatusError
		}
		if _, err := st.CreateMessage(ctx, m); err != nil {
			return err
		}
		*count++
	}
	return nil
}

func truncateRunes(s string, max int) string {
	if max <= 0 {
		return s
	}
	r := []rune(s)
	if len(r) <= max {
		return s
	}
	return string(r[:max])
}
