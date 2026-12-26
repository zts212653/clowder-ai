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
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

// transcripts.go imports v1 session transcripts into the v2 store.
//
// A v1 session directory holds an invocations.v1.sqlite and/or append-only
// JSONL sidecars (events.live.jsonl / events.jsonl) whose lines are
// self-contained event envelopes
// ({"v":1,"t":...,"threadId","sessionId","invocationId","eventNo","event":{...}}).
// JSONL is the primary source: only assembled envelopes there carry the user
// prompt (message-channel body tail, anchored by channel sourceRefs);
// canonical projections are an assistant-only fallback. One v1 thread becomes
// one v2 topic with a store-generated ID; the v1 identity lives in the topic
// external_key (clowder:v1thread:<threadId>) so re-runs find their topic and
// never touch v2-side content — an existing topic is skipped, never rebuilt
// or deleted. One invocation becomes one turn: the user message plus text
// events folded into a single assistant reply (textMode append concatenates,
// replace starts a new segment, segments join with newline); error events
// set error_text with status=error after secret redaction; tool and
// lifecycle events produce no messages. Topic and messages are created in a
// single transaction and last_read_seq is pinned to the final seq so
// imported history does not flood the inbox as unread. Sessions are merged
// per thread in true chronological order; the same v1 message quoted by two
// sessions is imported once. Source sidecars must be plain regular files
// inside the import root — symlinks escaping the root are ignored — and
// storage-trash directories are skipped.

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
	Warnings              []string `json:"warnings,omitempty"`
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
	TextMode                string          `json:"textMode"`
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
	firstT         int64
	msgID          string
	user           string
	speaker        string
	hasUser        bool
	userDuplicated bool
	fold           foldState
	hasFold        bool
	errText        string
	hasError       bool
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
	if len(dirs) == 0 {
		// A wrong source directory must not pass as a silent clean import.
		res.Warnings = append(res.Warnings, fmt.Sprintf("%s 下没有找到任何 v1 会话目录（应存在 threads/<id>/<adapter>/sessions/<sid>/ 结构）；请确认 --from 指向的数据目录", root))
	}
	threads := map[string][]v1Session{}
	order := []string{}
	for _, dir := range dirs {
		res.Sessions++
		events, unreadable, readErr := readV1SessionEvents(ctx, root, dir)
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
		externalKey := v1ThreadExternalKey(threadID)
		_, getErr := st.GetTopicByExternalKey(ctx, externalKey)
		switch {
		case getErr == nil:
			// Already imported. v2-side content — including replies added after
			// the import — is never touched: the old delete-and-rebuild path
			// destroyed continued conversations and was rejected in review.
			res.TopicsSkipped++
			continue
		case errors.Is(getErr, store.ErrNotFound):
			// fresh import
		default:
			res.SessionErrors = append(res.SessionErrors, fmt.Sprintf("topic %s: %v", threadID, getErr))
			continue
		}
		topic := store.Topic{
			Title:       store.TruncateRunes(v1ThreadTitle(threadID, turns), maxImportTitleRunes),
			TitleSource: store.TitleSourceAuto,
			Status:      store.TopicIdle,
			ExternalKey: externalKey,
		}
		if _, imported, err := st.CreateImportedTopic(ctx, topic, buildImportedMessages(turns)); err != nil {
			// One transaction: a failed import leaves no half-built topic behind.
			res.SessionErrors = append(res.SessionErrors, fmt.Sprintf("topic %s: %v", threadID, err))
			continue
		} else {
			res.TopicsImported++
			res.MessagesImported += imported
		}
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
		if d.Type().IsRegular() && v1SessionFileMarkers[d.Name()] && regularFileWithin(root, p) {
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
func readV1SessionEvents(ctx context.Context, root, dir string) (events []v1Envelope, unreadable int, err error) {
	for _, name := range []string{v1LiveFile, v1EvidenceFile} {
		path := filepath.Join(dir, name)
		if !regularFileWithin(root, path) {
			continue
		}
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
	if regularFileWithin(root, dbPath) {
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
	dsn := store.SQLiteFileURI(path) + "?mode=ro&_pragma=busy_timeout(1000)&_pragma=query_only(ON)"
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
			turn = &v1Turn{firstT: env.T}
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

// planThread merges the turns of every session in one thread and orders them
// by their first event time, so interleaved sessions (A, B, A, B) stay in
// true chronological order instead of being concatenated per session. The
// same v1 message quoted by two sessions (rebuild/replay sidecars) is kept
// once — the earliest occurrence wins.
func planThread(sessions []v1Session) []*v1Turn {
	var turns []*v1Turn
	for _, s := range sessions {
		turns = append(turns, s.turns...)
	}
	sort.SliceStable(turns, func(i, j int) bool { return turns[i].firstT < turns[j].firstT })
	seen := map[string]bool{}
	for _, t := range turns {
		if t.msgID == "" {
			continue
		}
		if seen[t.msgID] {
			// The same v1 message replayed by a later session: drop only the
			// repeated user message; the turn's own reply is distinct and stays.
			t.userDuplicated = true
			continue
		}
		seen[t.msgID] = true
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
			if txt, sp, msgID, ok := v1UserText(ev.Envelope); ok && txt != "" {
				t.user = txt
				t.speaker = sp
				t.msgID = msgID
				t.markUser()
			}
		}
	case "error":
		if !t.hasError {
			if txt, ok := v1ErrorText(ev.Error); ok {
				t.errText = sanitizeV1ErrorText(txt)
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
	if t.hasUser && !t.userDuplicated {
		n++
	}
	if t.hasFold || t.hasError {
		n++
	}
	return n
}

// buildImportedMessages renders planned turns into message rows; the topic
// ID is assigned by the store inside the import transaction.
func buildImportedMessages(turns []*v1Turn) []store.Message {
	out := make([]store.Message, 0, len(turns)*2)
	for _, t := range turns {
		if t.hasUser && !t.userDuplicated {
			out = append(out, store.Message{
				SenderType: store.SenderUser,
				SenderName: t.speaker,
				Content:    t.user,
			})
		}
		if t.hasFold || t.hasError {
			m := store.Message{
				SenderType: store.SenderAgent,
				Content:    t.fold.String(),
				ErrorText:  t.errText,
			}
			if t.hasError {
				m.Status = store.StatusError
			}
			out = append(out, m)
		}
	}
	return out
}

// v1TextMode extracts the text folding mode of a text event: top-level
// textMode first, then outputMessage textMode on JSONL rows,
// assistantOutputFragment mode on canonical rows, defaulting to append.
func v1TextMode(ev v1EventBody) string {
	if ev.TextMode != "" {
		// Ignoring the top-level field used to import replace segments as
		// append+append (AAB).
		return ev.TextMode
	}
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
// message-channel body tail carries the conversation-history block. A
// channel may carry several message sourceRefs (the prompt quotes another
// message): the anchor that actually matches a history line in the body
// wins, so speaker and identity are never taken from a quoted-but-absent
// reference. Returns the text, the speaker and the matched v1 message id.
func v1UserText(raw json.RawMessage) (string, string, string, bool) {
	if len(raw) == 0 {
		return "", "", "", false
	}
	var ae v1AssembledEnvelope
	if err := json.Unmarshal(raw, &ae); err != nil {
		return "", "", "", false
	}
	for _, ch := range ae.Channels {
		if ch.Channel != "message" {
			continue
		}
		var refs []string
		for _, sr := range ch.SourceRefs {
			if sr.Owner == "message" && sr.Ref != "" {
				if i := strings.LastIndex(sr.Ref, ":"); i >= 0 {
					refs = append(refs, sr.Ref[i+1:])
				}
			}
		}
		for _, msgID := range refs {
			if txt, sp, ok := v1UserTextFromBody(ch.Body, msgID); ok {
				return txt, sp, msgID, true
			}
		}
		if txt, sp, ok := v1UserTextFromBody(ch.Body, ""); ok {
			return txt, sp, "", true
		}
	}
	return "", "", "", false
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

// v1ThreadExternalKey namespaces the v1 thread identity under the same
// clowder: prefix family as group/friend/companion topics, so idempotent
// re-runs find their topic regardless of the store-generated v2 ID.
func v1ThreadExternalKey(threadID string) string {
	return "clowder:v1thread:" + threadID
}

// regularFileWithin reports whether path is a plain regular file (not a
// symlink) whose resolved location stays inside root. It hardens the import
// against session trees that link evidence outside the source directory.
func regularFileWithin(root, path string) bool {
	fi, err := os.Lstat(path)
	if err != nil || !fi.Mode().IsRegular() {
		return false
	}
	// Resolve both sides: on macOS /var is a symlink to /private/var, so an
	// unresolved root would reject every real file beneath a resolved path.
	rootResolved, err := procutil.EvalPath(root)
	if err != nil {
		return false
	}
	resolved, err := procutil.EvalPath(path)
	if err != nil {
		return false
	}
	return procutil.HasPathPrefix(resolved, rootResolved)
}

// v1BearerTokenRe strips bearer tokens from error payloads before they
// land in error_text.
var v1BearerTokenRe = regexp.MustCompile(`(?i)bearer\s+[A-Za-z0-9._~+/=-]+`)

// v1SecretAssignRe strips credential-looking assignments (JSON-quoted keys
// and values both tolerated); the key structure is kept, only the value is
// redacted.
var v1SecretAssignRe = regexp.MustCompile(`(?i)((?:authorization|api[_-]?key|access[_-]?token|refresh[_-]?token|secret|password)"?\s*[:=]\s*)("[^"]*"|[^\s,"'}\]]+)`)

// sanitizeV1ErrorText redacts credential-shaped fragments and caps the
// length of v1 error payloads before they are persisted.
func sanitizeV1ErrorText(s string) string {
	s = v1BearerTokenRe.ReplaceAllString(s, "Bearer [redacted]")
	s = v1SecretAssignRe.ReplaceAllString(s, "$1[redacted]")
	if r := []rune(s); len(r) > 2000 {
		s = string(r[:2000]) + "…[truncated]"
	}
	return s
}
