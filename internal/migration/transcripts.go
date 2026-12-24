package migration

import (
	"bufio"
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"

	"github.com/meow-club/clowder-ai-air/internal/store"
)

// transcripts.go imports v1 session transcripts into the v2 store.
//
// v1 layout (census 2026-12-24, see the go-v2 migration evaluation doc 8.6 /
// 9.4 / 9.5): threads/<threadId>/<adapter>/sessions/<uuid>/ contains an
// invocations.v1.sqlite plus an append-only JSONL sidecar (events.live.jsonl
// and/or events.jsonl). Each JSONL line is one self-contained event envelope:
//
//	{"v":1,"t":<ms>,"threadId","catId","sessionId","invocationId","eventNo","event":{...}}
//
// JSONL is the primary source: only there do request_generation_assembled
// envelopes carry the user prompt (the message-channel body tail holds the
// conversation-history block whose lines look like
// [<msgId>] [<time> <speaker>] <text>, anchored by channel sourceRefs). The
// canonical table is the fallback for sessions without JSONL events: its
// projections carry assistant text but never the user prompt. Storage
// generations handled:
//
//   - self-contained canonical projections (assistant side)
//   - evidence-format canonical rows (projection empty; events read from the
//     JSONL sidecar, so the JSONL path covers them)
//   - live-only sessions (canonical empty, events.live.jsonl has the events)
//
// ETL rules:
//   - one v1 thread becomes one v2 topic (sessions ordered by first event t)
//   - one invocation becomes one turn: the assembled envelope yields the user
//     message; text events fold into one assistant reply. textMode append
//     concatenates, replace starts a new segment; segments join with newline
//   - error events land in the assistant message error_text with status=error
//   - tool_use / tool_result / system_info / done / session_init /
//     request_generation_observed|terminal events produce no messages
//
// Import is idempotent per thread: a topic whose message count already
// matches the plan is skipped; on mismatch the topic is rebuilt, so an
// interrupted import heals on the next run. Directories named
// storage-trash are skipped.

const (
	v1InvocationDBName  = "invocations.v1.sqlite"
	v1LiveFile          = "events.live.jsonl"
	v1EvidenceFile      = "events.jsonl"
	v1TrashDirName      = "storage-trash"
	maxImportTitleRunes = 80
)

// v1MsgLineRe matches one conversation-history line carrying a user message:
// [<msgId>] [<time> <speaker>] <text>.
var v1MsgLineRe = regexp.MustCompile(`^\[[0-9]+-[0-9]+-[0-9a-f]+\] \[[^\]]*\] `)

// v1QuotePrefixRe matches the cross-post quote preview some user messages
// start with; it is a truncation artifact, not spoken content.
var v1QuotePrefixRe = regexp.MustCompile(`^\[↩ [^\]]*\] `)

// v1SessionFileMarkers are the files whose presence marks a session
// directory: the invocation database (persistent installs) or a JSONL sidecar
// alone (in-memory installs).
var v1SessionFileMarkers = map[string]bool{
	v1InvocationDBName: true,
	v1LiveFile:         true,
	v1EvidenceFile:     true,
}

// TranscriptsImportResult reports what one ImportTranscripts run did.
type TranscriptsImportResult struct {
	Sessions              int      `json:"sessions"`
	TopicsImported        int      `json:"topicsImported"`
	TopicsSkipped         int      `json:"topicsSkipped"`
	MessagesImported      int      `json:"messagesImported"`
	AssistantOnlySessions int      `json:"assistantOnlySessions,omitempty"`
	EmptySessions         int      `json:"emptySessions,omitempty"`
	SessionErrors         []string `json:"sessionErrors,omitempty"`
}

// v1Envelope mirrors one event envelope. Payload fields stay raw so an
// unexpected shape in one field can never invalidate the whole row.
type v1Envelope struct {
	V            int         `json:"v"`
	T            int64       `json:"t"`
	ThreadID     string      `json:"threadId"`
	CatID        string      `json:"catId"`
	SessionID    string      `json:"sessionId"`
	CLISessionID string      `json:"cliSessionId"`
	InvocationID string      `json:"invocationId"`
	EventNo      int64       `json:"eventNo"`
	Event        v1EventBody `json:"event"`
}

type v1EventBody struct {
	Type                    string          `json:"type"`
	Content                 json.RawMessage `json:"content"`
	AssistantOutputFragment json.RawMessage `json:"assistantOutputFragment"`
	OutputMessage           json.RawMessage `json:"outputMessage"`
	Error                   json.RawMessage `json:"error"`
	Envelope                json.RawMessage `json:"envelope"`
}

type v1AssembledEnvelope struct {
	Channels []struct {
		Channel    string `json:"channel"`
		Accuracy   string `json:"accuracy"`
		SourceRefs []struct {
			Owner string `json:"owner"`
			Ref   string `json:"ref"`
		} `json:"sourceRefs"`
		Body string `json:"body"`
	} `json:"channels"`
}

// v1Session is one session directory reduced to ordered turns.
type v1Session struct {
	sessionID string
	threadID  string
	firstT    int64
	hasUser   bool
	turns     []*v1Turn
}

// v1Turn accumulates one v1 invocation (one agent turn).
type v1Turn struct {
	user     string
	speaker  string
	hasUser  bool
	fold     foldState
	hasFold  bool
	errText  string
	hasError bool
}

// foldState folds text events honoring textMode: append concatenates onto
// the current segment, replace starts a new segment. Segments join with
// newline.
type foldState struct {
	seg      strings.Builder
	segments []string
}

func (f *foldState) add(text, mode string) {
	if mode == "replace" && f.seg.Len() > 0 {
		f.segments = append(f.segments, f.seg.String())
		f.seg.Reset()
	}
	f.seg.WriteString(text)
}

func (f *foldState) String() string {
	all := f.segments
	if f.seg.Len() > 0 {
		all = append(append([]string{}, f.segments...), f.seg.String())
	}
	return strings.Join(all, "\n")
}

// ImportTranscripts walks the v1 transcripts tree at root and imports every
// session directory into st, grouped into one topic per thread. Per-session
// failures are recorded in the result and do not abort the walk.
func ImportTranscripts(ctx context.Context, st *store.Store, root string) (TranscriptsImportResult, error) {
	res := TranscriptsImportResult{}
	dirs, err := findV1SessionDirs(root)
	if err != nil {
		return res, err
	}
	threads := map[string][]v1Session{}
	order := []string{}
	for _, dir := range dirs {
		res.Sessions++
		events, unreadable, readErr := readV1SessionEvents(ctx, dir)
		if readErr != nil {
			res.SessionErrors = append(res.SessionErrors, fmt.Sprintf("%s: %v", dir, readErr))
			continue
		}
		if unreadable > 0 {
			res.SessionErrors = append(res.SessionErrors, fmt.Sprintf("%s: skipped %d unreadable row(s)", dir, unreadable))
		}
		if len(events) == 0 {
			res.EmptySessions++
			continue
		}
		session := buildV1Session(events, dir)
		if !session.hasUser {
			res.AssistantOnlySessions++
		}
		if _, ok := threads[session.threadID]; !ok {
			order = append(order, session.threadID)
		}
		threads[session.threadID] = append(threads[session.threadID], session)
	}
	sort.Strings(order)
	for _, threadID := range order {
		sessions := threads[threadID]
		turns := planThread(sessions)
		planned := 0
		for _, t := range turns {
			planned += t.plannedMessages()
		}
		if planned == 0 {
			res.EmptySessions += len(sessions)
			continue
		}
		existing, listErr := st.ListMessages(ctx, threadID, 0)
		if listErr != nil {
			res.SessionErrors = append(res.SessionErrors, fmt.Sprintf("topic %s: %v", threadID, listErr))
			continue
		}
		_, getErr := st.GetTopic(ctx, threadID)
		switch {
		case getErr == nil:
			if len(existing) == planned {
				res.TopicsSkipped++
				continue
			}
			// Partial import from an interrupted run: rebuild deterministically.
			if err := st.DeleteTopic(ctx, threadID); err != nil {
				res.SessionErrors = append(res.SessionErrors, fmt.Sprintf("topic %s: rebuild: %v", threadID, err))
				continue
			}
		case errors.Is(getErr, store.ErrNotFound):
			// fresh import
		default:
			res.SessionErrors = append(res.SessionErrors, fmt.Sprintf("topic %s: %v", threadID, getErr))
			continue
		}
		topic := store.Topic{
			ID:          threadID,
			Title:       truncateRunes(v1ThreadTitle(threadID, turns), maxImportTitleRunes),
			TitleSource: store.TitleSourceAuto,
		}
		if _, err := st.CreateTopic(ctx, topic, nil); err != nil {
			res.SessionErrors = append(res.SessionErrors, fmt.Sprintf("topic %s: %v", threadID, err))
			continue
		}
		messages := 0
		failed := false
		for _, t := range turns {
			if err := t.emit(ctx, st, threadID, &messages); err != nil {
				res.SessionErrors = append(res.SessionErrors, fmt.Sprintf("topic %s: %v", threadID, err))
				failed = true
				break
			}
		}
		if failed {
			continue
		}
		res.TopicsImported++
		res.MessagesImported += messages
	}
	return res, nil
}

func findV1SessionDirs(root string) ([]string, error) {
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
	found := map[string]bool{}
	walkErr := filepath.WalkDir(root, func(p string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if d.IsDir() {
			if d.Name() == v1TrashDirName {
				return fs.SkipDir
			}
			return nil
		}
		if d.Type().IsRegular() && v1SessionFileMarkers[d.Name()] {
			found[filepath.Dir(p)] = true
		}
		return nil
	})
	if walkErr != nil {
		return nil, walkErr
	}
	out := make([]string, 0, len(found))
	for dir := range found {
		out = append(out, dir)
	}
	sort.Strings(out)
	return out, nil
}

// readV1SessionEvents reads one session directory. JSONL sidecars are the
// primary source; the canonical table is the fallback. Rows are ordered by
// envelope time and deduplicated by (invocationId, eventNo, type).
func readV1SessionEvents(ctx context.Context, dir string) (events []v1Envelope, unreadable int, err error) {
	for _, name := range []string{v1LiveFile, v1EvidenceFile} {
		path := filepath.Join(dir, name)
		f, openErr := os.Open(path)
		if errors.Is(openErr, fs.ErrNotExist) {
			continue
		}
		if openErr != nil {
			return nil, unreadable, openErr
		}
		reader := bufio.NewReaderSize(f, 1<<20)
		for {
			line, readErr := reader.ReadString('\n')
			if trimmed := strings.TrimSpace(line); trimmed != "" {
				var env v1Envelope
				if jsonErr := json.Unmarshal([]byte(trimmed), &env); jsonErr != nil {
					unreadable++
				} else {
					events = append(events, env)
				}
			}
			if readErr != nil {
				if !errors.Is(readErr, io.EOF) {
					_ = f.Close()
					return nil, unreadable, readErr
				}
				break
			}
		}
		_ = f.Close()
	}
	// Merge canonical projections when the database exists (assistant-side
	// fallback and duplicate coverage for self-contained installs). JSONL
	// entries are appended first so deduplication prefers them: only JSONL
	// assembled envelopes carry the user prompt.
	dbPath := filepath.Join(dir, v1InvocationDBName)
	if _, statErr := os.Stat(dbPath); statErr == nil {
		cEvents, cUnreadable, cErr := readV1CanonicalEnvelopes(ctx, dbPath)
		if cErr != nil {
			return nil, unreadable, cErr
		}
		unreadable += cUnreadable
		events = append(events, cEvents...)
	}
	if len(events) == 0 {
		return nil, unreadable, nil
	}
	seen := map[string]bool{}
	deduped := make([]v1Envelope, 0, len(events))
	for _, env := range events {
		key := fmt.Sprintf("%s|%d|%s", env.InvocationID, env.EventNo, env.Event.Type)
		if seen[key] {
			continue
		}
		seen[key] = true
		deduped = append(deduped, env)
	}
	sort.SliceStable(deduped, func(i, j int) bool { return deduped[i].T < deduped[j].T })
	return deduped, unreadable, nil
}

// readV1CanonicalEnvelopes parses the canonical projection column in logical
// order. Individual rows that fail to parse are skipped and counted; only a
// broken database aborts.
func readV1CanonicalEnvelopes(ctx context.Context, path string) (events []v1Envelope, unreadable int, err error) {
	dsn := v1SQLiteFileURI(path) + "?mode=ro&_pragma=busy_timeout(1000)&_pragma=query_only(ON)"
	db, err := sql.Open("sqlite", dsn)
	if err != nil {
		return nil, 0, fmt.Errorf("open v1 session db: %w", err)
	}
	defer db.Close()
	rows, err := db.QueryContext(ctx, `SELECT projection FROM canonical ORDER BY logical_no ASC`)
	if err != nil {
		if strings.Contains(strings.ToLower(err.Error()), "no such table") {
			// Databases written by in-memory installs have no canonical table.
			return nil, 0, nil
		}
		return nil, 0, fmt.Errorf("query canonical: %w", err)
	}
	defer rows.Close()
	for rows.Next() {
		var raw string
		if scanErr := rows.Scan(&raw); scanErr != nil {
			return nil, unreadable, scanErr
		}
		if raw == "" {
			// Evidence-format row: the event bytes live in the JSONL sidecar.
			continue
		}
		var env v1Envelope
		if jsonErr := json.Unmarshal([]byte(raw), &env); jsonErr != nil {
			unreadable++
			continue
		}
		events = append(events, env)
	}
	return events, unreadable, rows.Err()
}

func buildV1Session(events []v1Envelope, dir string) v1Session {
	s := v1Session{firstT: events[0].T}
	byKey := map[string]*v1Turn{}
	var order []string
	for _, env := range events {
		if s.sessionID == "" && env.SessionID != "" {
			s.sessionID = env.SessionID
		}
		if s.threadID == "" && env.ThreadID != "" {
			s.threadID = env.ThreadID
		}
		key := env.InvocationID
		turn, ok := byKey[key]
		if !ok {
			turn = &v1Turn{}
			byKey[key] = turn
			order = append(order, key)
		}
		turn.apply(env)
	}
	for _, key := range order {
		s.turns = append(s.turns, byKey[key])
	}
	for _, t := range s.turns {
		if t.hasUser {
			s.hasUser = true
			break
		}
	}
	if s.threadID == "" {
		s.threadID = filepath.Base(filepath.Dir(filepath.Dir(filepath.Dir(dir))))
	}
	if s.sessionID == "" {
		s.sessionID = filepath.Base(dir)
	}
	return s
}

// planThread orders the sessions of one thread by first event time and
// returns their turns in chronological order.
func planThread(sessions []v1Session) []*v1Turn {
	sorted := append([]v1Session{}, sessions...)
	sort.SliceStable(sorted, func(i, j int) bool { return sorted[i].firstT < sorted[j].firstT })
	var turns []*v1Turn
	for _, s := range sorted {
		turns = append(turns, s.turns...)
	}
	return turns
}

func (t *v1Turn) apply(env v1Envelope) {
	ev := env.Event
	switch ev.Type {
	case "text":
		content := rawString(ev.Content)
		if content == "" {
			return
		}
		t.markFold()
		t.fold.add(content, v1TextMode(ev))
	case "request_generation_assembled":
		if !t.hasUser {
			if txt, sp, ok := v1UserText(ev.Envelope); ok && txt != "" {
				t.user = txt
				t.speaker = sp
				t.markUser()
			}
		}
	case "error":
		if !t.hasError {
			if txt, ok := v1ErrorText(ev.Error); ok {
				t.errText = txt
				t.markError()
			}
		}
	}
}

func (t *v1Turn) markFold() { t.hasFold = true }

func (t *v1Turn) markUser() { t.hasUser = true }

func (t *v1Turn) markError() { t.hasError = true }

func (t *v1Turn) plannedMessages() int {
	n := 0
	if t.hasUser {
		n++
	}
	if t.hasFold || t.hasError {
		n++
	}
	return n
}

func (t *v1Turn) emit(ctx context.Context, st *store.Store, topicID string, count *int) error {
	if t.hasUser {
		if _, err := st.CreateMessage(ctx, store.Message{
			TopicID:    topicID,
			SenderType: store.SenderUser,
			SenderName: t.speaker,
			Content:    t.user,
		}); err != nil {
			return err
		}
		*count++
	}
	if t.hasFold || t.hasError {
		m := store.Message{
			TopicID:    topicID,
			SenderType: store.SenderAgent,
			Content:    t.fold.String(),
			ErrorText:  t.errText,
		}
		if t.hasError {
			m.Status = store.StatusError
		}
		if _, err := st.CreateMessage(ctx, m); err != nil {
			return err
		}
		*count++
	}
	return nil
}

// v1TextMode extracts the text folding mode of a text event: outputMessage
// textMode on JSONL rows, assistantOutputFragment mode on canonical rows,
// defaulting to append.
func v1TextMode(ev v1EventBody) string {
	if len(ev.OutputMessage) > 0 {
		var om struct {
			TextMode string `json:"textMode"`
		}
		if json.Unmarshal(ev.OutputMessage, &om) == nil && om.TextMode != "" {
			return om.TextMode
		}
	}
	if len(ev.AssistantOutputFragment) > 0 {
		var fr struct {
			Mode string `json:"mode"`
		}
		if json.Unmarshal(ev.AssistantOutputFragment, &fr) == nil && fr.Mode != "" {
			return fr.Mode
		}
	}
	return "append"
}

// v1UserText extracts the user prompt from an assembled envelope: the
// message-channel body tail carries the conversation-history block, anchored
// by the channel sourceRefs message id when present.
func v1UserText(raw json.RawMessage) (string, string, bool) {
	if len(raw) == 0 {
		return "", "", false
	}
	var ae v1AssembledEnvelope
	if err := json.Unmarshal(raw, &ae); err != nil {
		return "", "", false
	}
	for _, ch := range ae.Channels {
		if ch.Channel != "message" {
			continue
		}
		msgID := ""
		for _, sr := range ch.SourceRefs {
			if sr.Owner == "message" && sr.Ref != "" {
				if i := strings.LastIndex(sr.Ref, ":"); i >= 0 {
					msgID = sr.Ref[i+1:]
				}
				break
			}
		}
		if txt, sp, ok := v1UserTextFromBody(ch.Body, msgID); ok {
			return txt, sp, true
		}
	}
	return "", "", false
}

func v1UserTextFromBody(body, msgID string) (string, string, bool) {
	start := strings.LastIndex(body, "[对话历史增量")
	if start < 0 {
		return "", "", false
	}
	seg := body[start:]
	if end := strings.Index(seg, "[/对话历史]"); end >= 0 {
		seg = seg[:end]
	}
	lines := strings.Split(seg, "\n")
	idx := -1
	if msgID != "" {
		for i, ln := range lines {
			if strings.HasPrefix(ln, "["+msgID+"] ") {
				idx = i
				break
			}
		}
	}
	if idx < 0 {
		for i := len(lines) - 1; i >= 0; i-- {
			if v1MsgLineRe.MatchString(lines[i]) {
				idx = i
				break
			}
		}
	}
	if idx < 0 {
		return "", "", false
	}
	first := lines[idx]
	textPart := ""
	speaker := ""
	if msgID != "" {
		prefix := "[" + msgID + "] "
		if strings.HasPrefix(first, prefix) {
			textPart = first[len(prefix):]
		}
	}
	if textPart == "" {
		if loc := v1MsgLineRe.FindStringIndex(first); loc != nil {
			textPart = first[loc[1]:]
		} else {
			return "", "", false
		}
	}
	if strings.HasPrefix(textPart, "[") {
		if end := strings.Index(textPart, "] "); end >= 0 {
			content := strings.TrimSuffix(strings.TrimPrefix(textPart[:end+1], "["), "]")
			speaker = v1SpeakerFromBracketContent(content)
			textPart = textPart[end+2:]
		}
	}
	var b strings.Builder
	b.WriteString(textPart)
	for _, ln := range lines[idx+1:] {
		if v1MsgLineRe.MatchString(ln) {
			break
		}
		b.WriteString("\n")
		b.WriteString(ln)
	}
	out := strings.TrimSpace(b.String())
	if m := v1QuotePrefixRe.FindStringIndex(out); m != nil {
		out = strings.TrimSpace(out[m[1]:])
	}
	return out, speaker, out != ""
}

// v1ErrorText normalizes the v1 error payload, seen both as a plain string
// and as a structured value.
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

func rawString(raw json.RawMessage) string {
	if len(raw) == 0 {
		return ""
	}
	var s string
	if json.Unmarshal(raw, &s) == nil {
		return s
	}
	return ""
}

// v1SpeakerFromBracketContent extracts the speaker from the content of the
// speaker bracket [<date> <time> <zone> <speaker>]. Speaker names may contain
// spaces, so the first three tokens are treated as the timestamp.
func v1SpeakerFromBracketContent(content string) string {
	fields := strings.Fields(content)
	if len(fields) >= 4 {
		return strings.Join(fields[3:], " ")
	}
	return ""
}

// v1ThreadTitle prefers the first line of the thread's first user message so
// imported topics are distinguishable in the UI, falling back to the thread id.
func v1ThreadTitle(threadID string, turns []*v1Turn) string {
	for _, t := range turns {
		if !t.hasUser {
			continue
		}
		line := t.user
		if i := strings.IndexByte(line, '\n'); i >= 0 {
			line = line[:i]
		}
		if trimmed := strings.TrimSpace(line); trimmed != "" {
			return trimmed
		}
	}
	return threadID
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

// v1SQLiteFileURI mirrors store sqliteFileURI so read-only DSNs escape paths
// (spaces, unicode, windows separators) the same way.
func v1SQLiteFileURI(p string) string {
	slashed := filepath.ToSlash(p)
	if strings.HasPrefix(slashed, "//") {
		rest := strings.TrimPrefix(slashed, "//")
		host, restPath, _ := strings.Cut(rest, "/")
		u := url.URL{Scheme: "file", Host: host, Path: "/" + restPath}
		return u.String()
	}
	if !strings.HasPrefix(slashed, "/") {
		slashed = "/" + slashed
	}
	u := url.URL{Scheme: "file", Path: slashed}
	return u.String()
}
