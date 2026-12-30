package migration

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"maps"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"sort"
	"strings"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
	"github.com/meow-club/clowder-ai-air/internal/sqliteutil"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

const (
	v1InvocationDBName  = "invocations.v1.sqlite"
	v1LiveFile          = "events.live.jsonl"
	v1EvidenceFile      = "events.jsonl"
	v1TrashDirName      = "storage-trash"
	maxImportTitleRunes = 80
)

var (
	v1MsgLineRe      = regexp.MustCompile(`^\[[0-9]+-[0-9]+-[0-9a-f]+\] \[[^\]]*\] `)
	v1QuotePrefixRe  = regexp.MustCompile(`^\[↩ [^\]]*\] `)
	v1BearerTokenRe  = regexp.MustCompile(`(?i)bearer\s+[A-Za-z0-9._~+/=-]+`)
	v1SecretAssignRe = regexp.MustCompile(`(?i)((?:authorization|api[_-]?key|access[_-]?token|refresh[_-]?token|secret|password)"?\s*[:=]\s*)("[^"]*"|[^\s,"'}\]]+)`)
)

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

type v1Envelope struct {
	T            int64       `json:"t"`
	ThreadID     string      `json:"threadId"`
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

type v1OutputID struct {
	Provider         string `json:"provider"`
	RuntimeSessionID string `json:"runtimeSessionId"`
	TurnID           string `json:"turnId"`
	NativeID         string `json:"nativeId"`
}

func (id v1OutputID) valid() bool {
	return id.Provider != "" && id.RuntimeSessionID != "" && id.TurnID != "" && id.NativeID != ""
}

type v1Turn struct {
	firstT   int64
	msgID    string
	user     string
	speaker  string
	segments []string
	curSeg   strings.Builder
	curID    v1OutputID
	errText  string
}

type v1ThreadPlan struct {
	turns    []*v1Turn
	sessions int
	corrupt  bool
}

// ImportTranscripts walks a v1 transcripts root and imports each thread into
// one v2 topic keyed by clowder:v1thread:<threadId>. Existing topics are
// skipped untouched; per-session failures are recorded in SessionErrors.
func ImportTranscripts(ctx context.Context, st *store.Store, root string) (TranscriptsImportResult, error) {
	res := TranscriptsImportResult{}
	rootResolved, dirs, err := findV1SessionDirs(root)
	if err != nil {
		return res, err
	}
	if len(dirs) == 0 {
		res.Warnings = append(res.Warnings, fmt.Sprintf("%s 下没有找到任何 v1 会话目录（应存在 threads/<id>/<adapter>/sessions/<sid>/ 结构）；请确认 --from 指向的数据目录", root))
		return res, nil
	}

	plans := map[string]*v1ThreadPlan{}
	planFor := func(tid string) *v1ThreadPlan {
		if p, ok := plans[tid]; ok {
			return p
		}
		p := &v1ThreadPlan{}
		plans[tid] = p
		return p
	}
	for _, dir := range dirs {
		res.Sessions++
		events, threadID, errs, corrupt, readErr := readV1SessionEvents(ctx, rootResolved, dir)
		res.SessionErrors = append(res.SessionErrors, errs...)
		if readErr != nil {
			res.SessionErrors = append(res.SessionErrors, fmt.Sprintf("%s: %v", dir, readErr))
		}
		if readErr != nil || corrupt {
			planFor(threadID).corrupt = true
			continue
		}
		if len(events) == 0 {
			res.EmptySessions++
			continue
		}
		turns, hasUser, truncCount := buildV1SessionTurns(events)
		p := planFor(threadID)
		if truncCount > 0 {
			res.SessionErrors = append(res.SessionErrors, fmt.Sprintf("%s: %d truncated canonical text event(s) cannot be recovered without JSONL", dir, truncCount))
			p.corrupt = true
			continue
		}
		if !hasUser {
			res.AssistantOnlySessions++
		}
		p.turns = append(p.turns, turns...)
		p.sessions++
	}

	for _, threadID := range slices.Sorted(maps.Keys(plans)) {
		externalKey := "clowder:v1thread:" + threadID
		if _, err := st.GetTopicByExternalKey(ctx, externalKey); err == nil {
			res.TopicsSkipped++
			continue
		} else if !errors.Is(err, store.ErrNotFound) {
			res.SessionErrors = append(res.SessionErrors, fmt.Sprintf("topic %s: %v", threadID, err))
			continue
		}
		p := plans[threadID]
		if p.corrupt {
			continue
		}
		title, msgs := buildV1ThreadMessages(threadID, p.turns)
		if len(msgs) == 0 {
			res.EmptySessions += p.sessions
			continue
		}
		topic := store.Topic{Title: title, TitleSource: store.TitleSourceAuto, Status: store.TopicIdle, ExternalKey: externalKey}
		if imported, err := st.CreateImportedTopic(ctx, topic, msgs); err != nil {
			res.SessionErrors = append(res.SessionErrors, fmt.Sprintf("topic %s: %v", threadID, err))
		} else {
			res.TopicsImported++
			res.MessagesImported += imported
		}
	}
	return res, nil
}

func findV1SessionDirs(root string) (string, []string, error) {
	if strings.TrimSpace(root) == "" {
		return "", nil, errors.New("missing source directory")
	}
	if info, err := os.Stat(root); err != nil {
		return "", nil, err
	} else if !info.IsDir() {
		return "", nil, fmt.Errorf("not a directory: %s", root)
	}
	rootResolved, err := procutil.EvalPath(root)
	if err != nil {
		return "", nil, err
	}
	found := map[string]struct{}{}
	err = filepath.WalkDir(root, func(p string, d fs.DirEntry, walkErr error) error {
		if walkErr != nil {
			return walkErr
		}
		if d.IsDir() {
			if d.Name() == v1TrashDirName {
				return fs.SkipDir
			}
			return nil
		}
		if (d.Name() == v1InvocationDBName || d.Name() == v1LiveFile || d.Name() == v1EvidenceFile) && d.Type().IsRegular() && regularFileWithin(rootResolved, p) {
			found[filepath.Dir(p)] = struct{}{}
		}
		return nil
	})
	if err != nil {
		return "", nil, err
	}
	return rootResolved, slices.Sorted(maps.Keys(found)), nil
}

// readV1SessionEvents loads JSONL sidecars (primary) and canonical rows
// (fallback), drops non-importable events on read, isolates mismatched
// threadIds, deduplicates, and sorts chronologically.
func readV1SessionEvents(ctx context.Context, rootResolved, dir string) ([]v1Envelope, string, []string, bool, error) {
	var events []v1Envelope
	firstThread := ""
	threadCounts := map[string]int{}
	seen := map[string]struct{}{}
	unreadable := 0

	ingest := func(data []byte) {
		var env v1Envelope
		if json.Unmarshal(data, &env) != nil {
			unreadable++
			return
		}
		if env.ThreadID != "" {
			if firstThread == "" {
				firstThread = env.ThreadID
			}
			threadCounts[env.ThreadID]++
		}
		switch env.Event.Type {
		case "text", "request_generation_assembled", "error":
		default:
			return
		}
		key := fmt.Sprintf("%s|%s|%d|%s", env.ThreadID, env.InvocationID, env.EventNo, env.Event.Type)
		if _, dup := seen[key]; dup {
			return
		}
		seen[key] = struct{}{}
		events = append(events, env)
	}

	var readErr error
	hasJSONL := false
	for _, name := range []string{v1LiveFile, v1EvidenceFile} {
		if path := filepath.Join(dir, name); regularFileWithin(rootResolved, path) {
			hasJSONL = true
			if readErr = readV1JSONLFile(path, ingest); readErr != nil {
				break
			}
		}
	}
	if readErr == nil {
		if dbPath := filepath.Join(dir, v1InvocationDBName); regularFileWithin(rootResolved, dbPath) {
			var missing int
			missing, readErr = readV1CanonicalRows(ctx, dbPath, hasJSONL, ingest)
			unreadable += missing
		}
	}
	expectedThread, isolatedCount, otherThreads := resolveV1SessionThread(dir, firstThread, threadCounts)
	if readErr != nil {
		return nil, expectedThread, nil, true, readErr
	}

	var errs []string
	if unreadable > 0 {
		errs = append(errs, fmt.Sprintf("%s: skipped %d unreadable row(s)", dir, unreadable))
	}
	if isolatedCount > 0 {
		errs = append(errs, fmt.Sprintf(
			"%s: isolated %d event(s) with mismatched threadId (expected %s, saw %s)",
			dir, isolatedCount, expectedThread, strings.Join(otherThreads, ", "),
		))
		events = slices.DeleteFunc(events, func(e v1Envelope) bool {
			return e.ThreadID != "" && e.ThreadID != expectedThread
		})
	}
	sort.SliceStable(events, func(i, j int) bool { return events[i].T < events[j].T })
	return events, expectedThread, errs, unreadable > 0, nil
}

func readV1JSONLFile(path string, ingest func([]byte)) error {
	f, err := os.Open(path)
	if errors.Is(err, fs.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	defer f.Close()

	reader := bufio.NewReaderSize(f, 1<<20)
	for {
		line, readErr := reader.ReadString('\n')
		if trimmed := strings.TrimSpace(line); trimmed != "" {
			ingest([]byte(trimmed))
		}
		if readErr != nil {
			if errors.Is(readErr, io.EOF) {
				return nil
			}
			return readErr
		}
	}
}

func readV1CanonicalRows(ctx context.Context, path string, hasJSONL bool, ingest func([]byte)) (int, error) {
	db, err := sqliteutil.OpenReadOnly(sqliteutil.FileURI(path), 1000)
	if err != nil {
		return 0, fmt.Errorf("open v1 session db: %w", err)
	}
	defer db.Close()

	// v1-final stores empty canonical.projection pointers referencing source_events(source, seq);
	// source=2 points to an in-memory buffer table absent on disk (normal for active sessions when
	// JSONL sidecars are present). Older caches store projection directly in canonical.
	const pointerSQL = `SELECT COALESCE(NULLIF(c.projection, ''), s.projection, ''),
		CASE WHEN c.projection = '' AND s.projection IS NULL AND (c.source != 2 OR ? = 0) THEN 1 ELSE 0 END
		FROM canonical c LEFT JOIN source_events s ON s.source = c.source AND s.seq = c.seq
		ORDER BY c.logical_no ASC`
	hasJSONLInt := 0
	if hasJSONL {
		hasJSONLInt = 1
	}
	rows, err := db.QueryContext(ctx, pointerSQL, hasJSONLInt)
	if err != nil {
		if lower := strings.ToLower(err.Error()); strings.Contains(lower, "no such table: source_events") || strings.Contains(lower, "no such column") {
			rows, err = db.QueryContext(ctx, `SELECT projection, 0 FROM canonical ORDER BY logical_no ASC`)
		}
	}
	if err != nil {
		if strings.Contains(strings.ToLower(err.Error()), "no such table") {
			return 0, nil
		}
		return 0, fmt.Errorf("query canonical: %w", err)
	}
	defer rows.Close()

	missing := 0
	for rows.Next() {
		var raw string
		var dangling int
		if err := rows.Scan(&raw, &dangling); err != nil {
			return missing, err
		}
		if dangling != 0 {
			missing++
		} else if raw != "" {
			ingest([]byte(raw))
		}
	}
	return missing, rows.Err()
}

func resolveV1SessionThread(dir, firstThread string, counts map[string]int) (expected string, isolated int, others []string) {
	parts := strings.Split(filepath.ToSlash(dir), "/")
	strictDirThread := ""
	if n := len(parts); n >= 5 && parts[n-2] == "sessions" && parts[n-5] == "threads" {
		strictDirThread = parts[n-4]
	}
	if len(counts) == 0 {
		if strictDirThread != "" {
			return strictDirThread, 0, nil
		}
		if base := filepath.Base(filepath.Dir(filepath.Dir(filepath.Dir(dir)))); base != "" && base != "." && base != string(filepath.Separator) {
			return base, 0, nil
		}
		return filepath.Base(dir), 0, nil
	}
	expected = firstThread
	if len(counts) > 1 && strictDirThread != "" && counts[strictDirThread] > 0 {
		expected = strictDirThread
	}
	for _, tid := range slices.Sorted(maps.Keys(counts)) {
		if tid != expected {
			isolated += counts[tid]
			others = append(others, tid)
		}
	}
	return expected, isolated, others
}

func buildV1SessionTurns(events []v1Envelope) ([]*v1Turn, bool, int) {
	byKey := map[string]*v1Turn{}
	var turns []*v1Turn
	hasUser := false
	truncated := 0
	for _, env := range events {
		turn, ok := byKey[env.InvocationID]
		if !ok {
			turn = &v1Turn{firstT: env.T}
			byKey[env.InvocationID] = turn
			turns = append(turns, turn)
		}
		switch env.Event.Type {
		case "text":
			content, mode, wholeBubble, id, isTrunc := parseV1TextEvent(env.Event)
			if isTrunc {
				truncated++
			}
			if content != "" {
				turn.foldText(content, mode, wholeBubble, id)
			}
		case "request_generation_assembled":
			if turn.user == "" {
				if txt, sp, msgID, ok := v1UserText(env.Event.Envelope); ok && txt != "" {
					turn.user, turn.speaker, turn.msgID, hasUser = txt, sp, msgID, true
				}
			}
		case "error":
			if turn.errText == "" && len(env.Event.Error) > 0 && string(env.Event.Error) != "null" {
				var txt string
				if json.Unmarshal(env.Event.Error, &txt) != nil {
					txt = string(env.Event.Error)
				}
				if txt != "" {
					turn.errText = sanitizeV1ErrorText(txt)
				}
			}
		}
	}
	return turns, hasUser, truncated
}

// foldText follows v1 TranscriptWriter (coalesceVisibleText) and
// message-output-accumulator semantics: top-level textMode="replace" without a
// native outputMessage identity replaces the whole bubble; native/fragment
// replace overwrites the active run on matching identity or starts a new one.
func (t *v1Turn) foldText(content, mode string, wholeBubble bool, id v1OutputID) {
	if wholeBubble {
		t.segments = nil
		t.curSeg.Reset()
		t.curSeg.WriteString(content)
		t.curID = v1OutputID{}
		return
	}
	if mode == "replace" && id.valid() && id == t.curID {
		t.curSeg.Reset()
		t.curSeg.WriteString(content)
		return
	}
	if (mode == "replace" || (id.valid() && t.curID.valid() && id != t.curID)) && t.curSeg.Len() > 0 {
		t.segments = append(t.segments, t.curSeg.String())
		t.curSeg.Reset()
	}
	t.curSeg.WriteString(content)
	if mode == "replace" || id.valid() {
		t.curID = id
	}
}

func parseV1TextEvent(ev v1EventBody) (content, mode string, wholeBubble bool, id v1OutputID, truncated bool) {
	_ = json.Unmarshal(ev.Content, &content)
	var om struct {
		v1OutputID
		TextMode string `json:"textMode"`
	}
	if len(ev.OutputMessage) > 0 && json.Unmarshal(ev.OutputMessage, &om) == nil && om.v1OutputID.valid() {
		id = om.v1OutputID
	}
	var fr struct {
		Mode       string     `json:"mode"`
		Content    string     `json:"content"`
		ByteLength int        `json:"byteLength"`
		Identity   v1OutputID `json:"identity"`
	}
	if len(ev.AssistantOutputFragment) > 0 && json.Unmarshal(ev.AssistantOutputFragment, &fr) == nil {
		if !id.valid() && fr.Identity.valid() {
			id = fr.Identity
		}
		// Compact SQLite projections clip event.content to 140 chars while keeping
		// full text (up to 4 KiB) in assistantOutputFragment.content.
		if fr.Content != "" {
			content = fr.Content
		} else if fr.ByteLength > len(content) {
			truncated = true
		}
	}
	switch {
	case ev.TextMode == "replace" && !id.valid():
		return content, "replace", true, v1OutputID{}, truncated
	case om.TextMode != "":
		return content, om.TextMode, false, id, truncated
	case fr.Mode != "":
		return content, fr.Mode, false, id, truncated
	case ev.TextMode != "":
		return content, ev.TextMode, false, id, truncated
	default:
		return content, "append", false, id, truncated
	}
}

func buildV1ThreadMessages(threadID string, turns []*v1Turn) (string, []store.Message) {
	sort.SliceStable(turns, func(i, j int) bool { return turns[i].firstT < turns[j].firstT })
	title := threadID
	seenMsg := map[string]struct{}{}
	out := make([]store.Message, 0, len(turns)*2)
	for _, t := range turns {
		if t.user != "" {
			if title == threadID {
				if line, _, _ := strings.Cut(t.user, "\n"); strings.TrimSpace(line) != "" {
					title = strings.TrimSpace(line)
				}
			}
			dup := false
			if t.msgID != "" {
				_, dup = seenMsg[t.msgID]
				seenMsg[t.msgID] = struct{}{}
			}
			if !dup {
				out = append(out, store.Message{SenderType: store.SenderUser, SenderName: t.speaker, Content: t.user})
			}
		}
		if t.curSeg.Len() > 0 || len(t.segments) > 0 || t.errText != "" {
			content := t.curSeg.String()
			if len(t.segments) > 0 {
				all := slices.Clone(t.segments)
				if content != "" {
					all = append(all, content)
				}
				content = strings.Join(all, "\n")
			}
			m := store.Message{SenderType: store.SenderAgent, Content: content, ErrorText: t.errText}
			if t.errText != "" {
				m.Status = store.StatusError
			}
			out = append(out, m)
		}
	}
	if r := []rune(title); len(r) > maxImportTitleRunes {
		title = string(r[:maxImportTitleRunes])
	}
	return title, out
}

// v1UserText extracts the triggering user message from an assembled envelope.
// Exact sourceRef matching scans the history block from newest to oldest so
// multi-ref contexts pick the latest triggering message; unanchored fallback
// preserves speaker while returning an empty msgID so missing refs never bind.
func v1UserText(raw json.RawMessage) (string, string, string, bool) {
	var ae struct {
		Channels []struct {
			Channel    string `json:"channel"`
			SourceRefs []struct {
				Owner string `json:"owner"`
				Ref   string `json:"ref"`
			} `json:"sourceRefs"`
			Body string `json:"body"`
		} `json:"channels"`
	}
	if len(raw) == 0 || json.Unmarshal(raw, &ae) != nil {
		return "", "", "", false
	}
	for _, ch := range ae.Channels {
		start := strings.LastIndex(ch.Body, "[对话历史增量")
		if ch.Channel != "message" || start < 0 {
			continue
		}
		seg, _, _ := strings.Cut(ch.Body[start:], "[/对话历史]")
		lines := strings.Split(seg, "\n")
		refSet := map[string]struct{}{}
		for _, sr := range ch.SourceRefs {
			if sr.Owner == "message" {
				if i := strings.LastIndex(sr.Ref, ":"); i >= 0 && i+1 < len(sr.Ref) {
					refSet[sr.Ref[i+1:]] = struct{}{}
				}
			}
		}
		for i := len(lines) - 1; len(refSet) > 0 && i >= 0; i-- {
			id, _, ok := cutLeadingBracket(lines[i])
			if _, match := refSet[id]; ok && match {
				if txt, sp, ok := parseV1HistoryMessage(lines, i); ok {
					return txt, sp, id, true
				}
			}
		}
		for i := len(lines) - 1; i >= 0; i-- {
			if v1MsgLineRe.MatchString(lines[i]) {
				if txt, sp, ok := parseV1HistoryMessage(lines, i); ok {
					return txt, sp, "", true
				}
			}
		}
	}
	return "", "", "", false
}

func cutLeadingBracket(s string) (content, rest string, ok bool) {
	if !strings.HasPrefix(s, "[") {
		return "", "", false
	}
	if end := strings.Index(s, "] "); end > 1 {
		return s[1:end], s[end+2:], true
	}
	return "", "", false
}

func parseV1HistoryMessage(lines []string, idx int) (string, string, bool) {
	_, rest, ok := cutLeadingBracket(lines[idx])
	if !ok {
		return "", "", false
	}
	speaker := ""
	if meta, after, hasMeta := cutLeadingBracket(rest); hasMeta {
		if fields := strings.Fields(meta); len(fields) >= 4 {
			speaker = strings.Join(fields[3:], " ")
		}
		rest = after
	}
	var b strings.Builder
	b.WriteString(rest)
	for _, ln := range lines[idx+1:] {
		if v1MsgLineRe.MatchString(ln) {
			break
		}
		b.WriteByte('\n')
		b.WriteString(ln)
	}
	out := strings.TrimSpace(b.String())
	if m := v1QuotePrefixRe.FindStringIndex(out); m != nil {
		out = strings.TrimSpace(out[m[1]:])
	}
	return out, speaker, out != ""
}

func regularFileWithin(rootResolved, path string) bool {
	fi, err := os.Lstat(path)
	if err != nil || !fi.Mode().IsRegular() {
		return false
	}
	resolved, err := procutil.EvalPath(path)
	return err == nil && procutil.HasPathPrefix(resolved, rootResolved)
}

func sanitizeV1ErrorText(s string) string {
	s = v1BearerTokenRe.ReplaceAllString(s, "Bearer [redacted]")
	s = v1SecretAssignRe.ReplaceAllString(s, "$1[redacted]")
	if r := []rune(s); len(r) > 2000 {
		return string(r[:2000]) + "…[truncated]"
	}
	return s
}
