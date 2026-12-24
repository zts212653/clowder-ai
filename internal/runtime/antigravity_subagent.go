package runtime

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"time"
	"unicode/utf8"
)

const (
	defaultAntigravitySubagentPollInterval = 1200 * time.Millisecond
	maxAntigravitySubagentProgressLines    = 16
	maxAntigravityTranscriptChunkBytes     = 2 << 20 // 2 MiB per poll slice
)

var (
	reAgySubagentConvID = regexp.MustCompile(`"conversationId"\s*:\s*"([^"]+)"`)
	reAgySystemSender   = regexp.MustCompile(`sender=([A-Za-z0-9._-]+)`)
)

func isAntigravitySubagentTool(name string) bool {
	norm := strings.ToLower(strings.TrimSpace(name))
	norm = strings.TrimPrefix(norm, "run ")
	norm = strings.ReplaceAll(norm, "-", "_")
	return norm == "invoke_subagent"
}

func newAntigravitySubagentObserver(req RunRequest) func(sessionID string, emit func(Event)) acpToolObserver {
	return func(sessionID string, emit func(Event)) acpToolObserver {
		appDir, ok := antigravityAppDataDir(req)
		if !ok || !isSafeAntigravitySessionID(sessionID) {
			return nil
		}
		return newAntigravitySubagentTracker(appDir, sessionID, emit, defaultAntigravitySubagentPollInterval)
	}
}

type agyTrackedSubagent struct {
	toolUseID        string
	toolName         string
	role             string
	childID          string
	childOffset      int64
	stepCount        int
	steps            []string
	lastProgressSent string
	reported         bool
	reportContent    string
	doneCandidate    bool
	donePolls        int
	finalResponse    string
	completed        bool
}

type antigravitySubagentTracker struct {
	appDir       string
	parentID     string
	parentPath   string
	emit         func(Event)
	pollInterval time.Duration

	mu              sync.Mutex
	parentOffset    int64
	pendingMeta     map[string]string // toolUseID -> role
	active          []*agyTrackedSubagent
	boundChildIDs   map[string]bool
	knownChildIDs   map[string]bool
	unboundChildren []string
	reportsByChild  map[string]string
	pollerStarted   bool
	finished        bool
	stopCh          chan struct{}
	wg              sync.WaitGroup
}

func newAntigravitySubagentTracker(appDir, parentSessionID string, emit func(Event), pollInterval time.Duration) *antigravitySubagentTracker {
	if pollInterval <= 0 {
		pollInterval = defaultAntigravitySubagentPollInterval
	}
	parentPath, _ := antigravityTranscriptPath(appDir, parentSessionID)
	var baseOffset int64
	if parentPath != "" {
		if st, err := os.Stat(parentPath); err == nil && !st.IsDir() {
			baseOffset = st.Size()
		}
	}
	return &antigravitySubagentTracker{
		appDir:         appDir,
		parentID:       parentSessionID,
		parentPath:     parentPath,
		emit:           emit,
		pollInterval:   pollInterval,
		parentOffset:   baseOffset,
		pendingMeta:    map[string]string{},
		boundChildIDs:  map[string]bool{},
		knownChildIDs:  map[string]bool{},
		reportsByChild: map[string]string{},
		stopCh:         make(chan struct{}),
	}
}

func (t *antigravitySubagentTracker) OnToolUse(toolUseID, toolName, rawInput string) {
	if toolUseID == "" || !isAntigravitySubagentTool(toolName) {
		return
	}
	role := extractAntigravitySubagentRole(rawInput)
	t.mu.Lock()
	t.pendingMeta[toolUseID] = role
	t.mu.Unlock()
}

func (t *antigravitySubagentTracker) InterceptToolResult(toolUseID, toolName, status, output string) bool {
	if toolUseID == "" {
		return false
	}

	t.mu.Lock()
	role, tracked := t.pendingMeta[toolUseID]
	delete(t.pendingMeta, toolUseID)
	if status != "ok" || (!tracked && !isAntigravitySubagentTool(toolName)) {
		t.mu.Unlock()
		return false
	}
	if t.finished {
		t.mu.Unlock()
		return false
	}

	sub := &agyTrackedSubagent{
		toolUseID: toolUseID,
		toolName:  toolName,
		role:      role,
	}
	if cid := extractSubagentConversationID(output); cid != "" && isSafeAntigravitySessionID(cid) && !t.boundChildIDs[cid] {
		sub.childID = cid
		t.boundChildIDs[cid] = true
		t.knownChildIDs[cid] = true
		t.removeUnboundChildLocked(cid)
	} else if len(t.unboundChildren) > 0 {
		for len(t.unboundChildren) > 0 {
			cid := t.unboundChildren[0]
			t.unboundChildren = t.unboundChildren[1:]
			if t.boundChildIDs[cid] {
				continue
			}
			sub.childID = cid
			t.boundChildIDs[cid] = true
			break
		}
	}
	initMsg := "已派发子代理，等待启动…"
	if sub.childID != "" {
		initMsg = "子代理已启动，等待首个步骤…"
	}
	sub.lastProgressSent = initMsg
	t.active = append(t.active, sub)
	startPoller := !t.pollerStarted
	if startPoller {
		t.pollerStarted = true
		t.wg.Add(1)
	}
	t.mu.Unlock()

	t.emit(Event{
		Kind:              EventToolProgress,
		ToolUseID:         toolUseID,
		ToolName:          toolName,
		ToolOutput:        initMsg,
		ToolOutputReplace: true,
	})

	if startPoller {
		go t.pollLoop()
	}
	return true
}

func (t *antigravitySubagentTracker) pollLoop() {
	defer t.wg.Done()
	ticker := time.NewTicker(t.pollInterval)
	defer ticker.Stop()

	// Run one quick initial poll shortly after dispatch so fast-starting children bind immediately.
	initTimer := time.NewTimer(min(250*time.Millisecond, t.pollInterval))
	select {
	case <-t.stopCh:
		initTimer.Stop()
		return
	case <-initTimer.C:
		t.pollOnce(t.emit)
	}

	for {
		select {
		case <-t.stopCh:
			return
		case <-ticker.C:
			t.pollOnce(t.emit)
		}
	}
}

func (t *antigravitySubagentTracker) Finish(ctxCanceled bool, emitFinal func(Event)) {
	t.mu.Lock()
	if t.finished {
		t.mu.Unlock()
		return
	}
	t.finished = true
	close(t.stopCh)
	t.mu.Unlock()

	t.wg.Wait()

	// Final synchronous drain (bounded) to capture child completions written right before parent exit.
	for pass := 0; pass < 8; pass++ {
		if !t.pollOnce(emitFinal) {
			break
		}
	}

	t.mu.Lock()
	remaining := make([]*agyTrackedSubagent, 0, len(t.active))
	for _, sub := range t.active {
		if !sub.completed {
			sub.completed = true
			remaining = append(remaining, sub)
		}
	}
	t.active = nil
	t.mu.Unlock()

	for _, sub := range remaining {
		out := formatAntigravitySubagentFinal(sub, ctxCanceled)
		st := "ok"
		if ctxCanceled {
			st = "error"
		}
		emitFinal(Event{
			Kind:       EventToolResult,
			ToolUseID:  sub.toolUseID,
			ToolName:   sub.toolName,
			ToolOutput: out,
			ToolStatus: st,
		})
	}
}

func (t *antigravitySubagentTracker) removeUnboundChildLocked(cid string) {
	if len(t.unboundChildren) == 0 {
		return
	}
	dst := t.unboundChildren[:0]
	for _, item := range t.unboundChildren {
		if item != cid {
			dst = append(dst, item)
		}
	}
	t.unboundChildren = dst
}

func (t *antigravitySubagentTracker) pollOnce(emitFn func(Event)) bool {
	var toEmit []Event
	advanced := false

	t.mu.Lock()
	if len(t.active) == 0 {
		t.mu.Unlock()
		return false
	}

	// 1. Read any newly appended lines from the parent transcript to discover
	// newly created child conversation IDs and incoming child completion messages.
	if t.parentPath != "" {
		lines, nextOff := readJSONLLinesFromOffset(t.parentPath, t.parentOffset)
		if nextOff != t.parentOffset {
			advanced = true
		}
		t.parentOffset = nextOff
		for _, raw := range lines {
			t.ingestParentTranscriptLineLocked(raw)
		}
	}

	t.bindDiscoveredSubagentsLocked()

	// 2. Inspect each active bound child's transcript incrementally.
	stillActive := t.active[:0]
	for _, sub := range t.active {
		if sub.completed {
			continue
		}
		subAdvanced, done := t.pollSubagentLocked(sub, &toEmit)
		if subAdvanced {
			advanced = true
		}
		if !done {
			stillActive = append(stillActive, sub)
		}
	}
	t.active = stillActive
	t.mu.Unlock()

	for _, ev := range toEmit {
		emitFn(ev)
	}
	return advanced
}

func (t *antigravitySubagentTracker) bindDiscoveredSubagentsLocked() {
	// Bind any discovered child IDs in FIFO order to still-unbound subagents.
	for _, sub := range t.active {
		if sub.completed || sub.childID != "" {
			continue
		}
		for len(t.unboundChildren) > 0 {
			cid := t.unboundChildren[0]
			t.unboundChildren = t.unboundChildren[1:]
			if t.boundChildIDs[cid] {
				continue
			}
			sub.childID = cid
			t.boundChildIDs[cid] = true
			if msg, ok := t.reportsByChild[cid]; ok {
				sub.reported = true
				sub.reportContent = msg
				delete(t.reportsByChild, cid)
			}
			break
		}
	}
}

func (t *antigravitySubagentTracker) pollSubagentLocked(sub *agyTrackedSubagent, toEmit *[]Event) (advanced, completed bool) {
	if sub.childID != "" {
		if msg, ok := t.reportsByChild[sub.childID]; ok {
			sub.reported = true
			sub.reportContent = msg
			delete(t.reportsByChild, sub.childID)
		}
		if childPath, ok := antigravityTranscriptPath(t.appDir, sub.childID); ok {
			lines, nextOff := readJSONLLinesFromOffset(childPath, sub.childOffset)
			if nextOff != sub.childOffset {
				advanced = true
			}
			sub.childOffset = nextOff
			if len(lines) > 0 {
				sub.donePolls = 0
				for _, raw := range lines {
					ingestChildTranscriptLine(sub, raw)
				}
			} else if sub.doneCandidate {
				sub.donePolls++
			}
		}
	}

	// Authoritative completion: parent received child's SYSTEM_MESSAGE report,
	// OR child emitted a final tool-less PLANNER_RESPONSE and remained idle for 2 polls.
	if sub.reported || (sub.doneCandidate && sub.donePolls >= 2) {
		sub.completed = true
		*toEmit = append(*toEmit, Event{
			Kind:       EventToolResult,
			ToolUseID:  sub.toolUseID,
			ToolName:   sub.toolName,
			ToolOutput: formatAntigravitySubagentFinal(sub, false),
			ToolStatus: "ok",
		})
		return advanced, true
	}

	progress := formatAntigravitySubagentProgress(sub)
	if progress != "" && progress != sub.lastProgressSent {
		sub.lastProgressSent = progress
		*toEmit = append(*toEmit, Event{
			Kind:              EventToolProgress,
			ToolUseID:         sub.toolUseID,
			ToolName:          sub.toolName,
			ToolOutput:        progress,
			ToolOutputReplace: true,
		})
	}
	return advanced, false
}

func (t *antigravitySubagentTracker) ingestParentTranscriptLineLocked(raw []byte) {
	var rec struct {
		Type    string `json:"type"`
		Source  string `json:"source"`
		Content string `json:"content"`
	}
	if json.Unmarshal(raw, &rec) != nil || rec.Content == "" {
		return
	}
	if strings.Contains(rec.Content, "Created the following subagent:") {
		if cid := extractSubagentConversationID(rec.Content); cid != "" && isSafeAntigravitySessionID(cid) && !t.knownChildIDs[cid] {
			t.knownChildIDs[cid] = true
			t.unboundChildren = append(t.unboundChildren, cid)
		}
	}
	if rec.Type == "SYSTEM_MESSAGE" && strings.Contains(rec.Content, "sender=") {
		if m := reAgySystemSender.FindStringSubmatch(rec.Content); len(m) == 2 {
			senderID := strings.TrimSpace(m[1])
			if senderID != "" && senderID != "system" {
				summary := extractAntigravitySystemMessageContent(rec.Content)
				t.reportsByChild[senderID] = summary
			}
		}
	}
}

func ingestChildTranscriptLine(sub *agyTrackedSubagent, raw []byte) {
	var rec struct {
		Type      string `json:"type"`
		Status    string `json:"status"`
		Content   string `json:"content"`
		Thinking  string `json:"thinking"`
		Error     string `json:"error"`
		ToolCalls []struct {
			Name string         `json:"name"`
			Args map[string]any `json:"args"`
		} `json:"tool_calls"`
	}
	if json.Unmarshal(raw, &rec) != nil {
		return
	}

	switch rec.Type {
	case "PLANNER_RESPONSE":
		if len(rec.ToolCalls) > 0 {
			sub.doneCandidate = false
			sub.donePolls = 0
			for _, tc := range rec.ToolCalls {
				sub.stepCount++
				label := summarizeAntigravityChildToolCall(tc.Name, tc.Args)
				appendSubagentStep(sub, fmt.Sprintf("[%d] %s", sub.stepCount, label))
			}
			return
		}
		if strings.EqualFold(rec.Status, "DONE") && strings.TrimSpace(rec.Content) != "" {
			sub.finalResponse = strings.TrimSpace(rec.Content)
			sub.doneCandidate = true
			return
		}
		if strings.TrimSpace(rec.Thinking) != "" && len(sub.steps) == 0 {
			appendSubagentStep(sub, "思考规划中…")
		}
	case "GENERIC":
		if strings.EqualFold(rec.Status, "ERROR") {
			errLine := firstNonEmptyLine(rec.Error)
			if errLine == "" {
				errLine = firstNonEmptyLine(rec.Content)
			}
			if errLine != "" {
				appendSubagentStep(sub, "工具报错："+truncateAntigravityRunes(errLine, 96))
			}
		}
	}
}

func appendSubagentStep(sub *agyTrackedSubagent, line string) {
	line = strings.TrimSpace(line)
	if line == "" {
		return
	}
	if len(sub.steps) > 0 && sub.steps[len(sub.steps)-1] == line {
		return
	}
	sub.steps = append(sub.steps, line)
	if len(sub.steps) > maxAntigravitySubagentProgressLines {
		sub.steps = append([]string(nil), sub.steps[len(sub.steps)-maxAntigravitySubagentProgressLines:]...)
	}
}

func formatAntigravitySubagentProgress(sub *agyTrackedSubagent) string {
	if len(sub.steps) > 0 {
		return strings.Join(sub.steps, "\n")
	}
	if sub.childID != "" {
		return "子代理已启动，等待首个步骤…"
	}
	return "已派发子代理，等待启动…"
}

func formatAntigravitySubagentFinal(sub *agyTrackedSubagent, canceled bool) string {
	var parts []string
	if len(sub.steps) > 0 {
		parts = append(parts, strings.Join(sub.steps, "\n"))
	}
	summary := strings.TrimSpace(sub.reportContent)
	if summary == "" {
		summary = strings.TrimSpace(sub.finalResponse)
	}
	if canceled {
		parts = append(parts, "已取消执行")
	} else if summary != "" {
		parts = append(parts, "—— 汇报 ——\n"+truncateAntigravityRunes(summary, 1800))
	} else if !sub.reported && !sub.doneCandidate {
		parts = append(parts, "主回合已结束（子代理状态未最终确认）")
	} else {
		parts = append(parts, "已完成")
	}
	return strings.Join(parts, "\n\n")
}

func summarizeAntigravityChildToolCall(name string, args map[string]any) string {
	norm := strings.ToLower(strings.TrimSpace(name))
	getArg := func(keys ...string) string {
		for _, k := range keys {
			v, ok := args[k]
			if !ok || v == nil {
				continue
			}
			s, ok := v.(string)
			if !ok {
				continue
			}
			s = unquoteAntigravityArg(s)
			if s != "" {
				return s
			}
		}
		return ""
	}
	switch norm {
	case "read_file", "view_file", "read":
		if p := getArg("Path", "path", "file_path", "TargetFile"); p != "" {
			return "读取 " + filepath.Base(p)
		}
		return "读取文件"
	case "edit_file", "replace_file_content", "multi_replace_file_content", "edit":
		if p := getArg("Path", "path", "file_path", "TargetFile"); p != "" {
			return "编辑 " + filepath.Base(p)
		}
		return "编辑文件"
	case "write_file", "write_to_file", "write":
		if p := getArg("Path", "path", "file_path", "TargetFile"); p != "" {
			return "写入 " + filepath.Base(p)
		}
		return "写入文件"
	case "run_command", "bash", "shell":
		if s := getArg("toolSummary"); s != "" {
			return "运行 " + truncateAntigravityRunes(s, 52)
		}
		if cmd := getArg("CommandLine", "command", "cmd"); cmd != "" {
			compact := strings.Join(strings.Fields(cmd), " ")
			return "运行 " + truncateAntigravityRunes(compact, 52)
		}
		return "运行命令"
	case "search_web", "web_search":
		if q := getArg("query", "Query"); q != "" {
			return "搜索 " + truncateAntigravityRunes(q, 48)
		}
		return "联网搜索"
	case "send_message":
		return "汇报结果给主代理"
	case "invoke_subagent":
		if r := getArg("Role", "role"); r != "" {
			return "派发子代理 " + truncateAntigravityRunes(r, 40)
		}
		return "派发子代理"
	default:
		if norm == "" {
			return "执行工具"
		}
		return "调用 " + strings.TrimSpace(name)
	}
}

func unquoteAntigravityArg(raw string) string {
	s := strings.TrimSpace(raw)
	if len(s) >= 2 && s[0] == '"' && s[len(s)-1] == '"' {
		var decoded string
		if json.Unmarshal([]byte(s), &decoded) == nil {
			return strings.TrimSpace(decoded)
		}
	}
	return s
}

func extractAntigravitySubagentRole(rawInput string) string {
	s := strings.TrimSpace(rawInput)
	if s == "" || !strings.HasPrefix(s, "{") {
		return ""
	}
	var obj map[string]any
	if json.Unmarshal([]byte(s), &obj) != nil {
		return ""
	}
	for _, k := range []string{"Role", "role", "description", "TypeName"} {
		if v, ok := obj[k].(string); ok && strings.TrimSpace(v) != "" {
			return strings.TrimSpace(v)
		}
	}
	return ""
}

func extractSubagentConversationID(text string) string {
	if text == "" {
		return ""
	}
	m := reAgySubagentConvID.FindStringSubmatch(text)
	if len(m) == 2 {
		return strings.TrimSpace(m[1])
	}
	return ""
}

func extractAntigravitySystemMessageContent(raw string) string {
	idx := strings.Index(raw, "content=")
	if idx < 0 {
		return strings.TrimSpace(raw)
	}
	s := raw[idx+len("content="):]
	if end := strings.Index(s, "\n</SYSTEM_MESSAGE>"); end >= 0 {
		s = s[:end]
	} else if end := strings.Index(s, "</SYSTEM_MESSAGE>"); end >= 0 {
		s = s[:end]
	}
	return strings.TrimSpace(s)
}

func firstNonEmptyLine(s string) string {
	for _, ln := range strings.Split(strings.ReplaceAll(s, "\r\n", "\n"), "\n") {
		if t := strings.TrimSpace(ln); t != "" {
			return t
		}
	}
	return ""
}

func truncateAntigravityRunes(s string, max int) string {
	s = strings.TrimSpace(s)
	if max <= 0 || utf8.RuneCountInString(s) <= max {
		return s
	}
	runes := []rune(s)
	return string(runes[:max-1]) + "…"
}

// readJSONLLinesFromOffset reads complete newline-terminated lines from path starting at offset.
// It never advances past an incomplete trailing line so concurrent writers cannot cause JSON tears.
func readJSONLLinesFromOffset(path string, offset int64) ([][]byte, int64) {
	f, err := os.Open(path)
	if err != nil {
		return nil, offset
	}
	defer f.Close()

	st, err := f.Stat()
	if err != nil || st.IsDir() {
		return nil, offset
	}
	size := st.Size()
	if size <= offset {
		if size < offset {
			// File was truncated/replaced; reset safely.
			return nil, 0
		}
		return nil, offset
	}
	if _, err := f.Seek(offset, io.SeekStart); err != nil {
		return nil, offset
	}
	toRead := size - offset
	if toRead > maxAntigravityTranscriptChunkBytes {
		toRead = maxAntigravityTranscriptChunkBytes
	}
	buf := make([]byte, toRead)
	n, err := io.ReadFull(f, buf)
	if err != nil && err != io.EOF && err != io.ErrUnexpectedEOF {
		return nil, offset
	}
	buf = buf[:n]
	lastNL := bytes.LastIndexByte(buf, '\n')
	if lastNL < 0 {
		// If a single line exceeds maxAntigravityTranscriptChunkBytes, scan forward until its
		// terminating newline and skip that oversized line instead of wedging offset forever.
		if toRead == maxAntigravityTranscriptChunkBytes && int64(n) == toRead {
			skipOff := offset + int64(n)
			scratch := make([]byte, 64*1024)
			for {
				m, rerr := f.Read(scratch)
				if m > 0 {
					if nl := bytes.IndexByte(scratch[:m], '\n'); nl >= 0 {
						return nil, skipOff + int64(nl) + 1
					}
					skipOff += int64(m)
				}
				if rerr != nil {
					return nil, offset
				}
			}
		}
		return nil, offset
	}
	complete := buf[:lastNL+1]
	nextOffset := offset + int64(len(complete))
	rawLines := bytes.Split(complete[:lastNL], []byte{'\n'})
	lines := make([][]byte, 0, len(rawLines))
	for _, ln := range rawLines {
		trimmed := bytes.TrimSpace(ln)
		if len(trimmed) > 0 {
			lines = append(lines, trimmed)
		}
	}
	return lines, nextOffset
}
