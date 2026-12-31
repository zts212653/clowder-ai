package runtime

import (
	"bufio"
	"bytes"
	"context"
	"crypto/rand"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"regexp"
	goruntime "runtime"
	"strconv"
	"strings"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
)

const (
	codeartsStartupTimeout = 30 * time.Second
	codeartsConfigFileName = "codearts_cli.json"
)

var codeartsLoopbackRe = regexp.MustCompile(`(http://127\.0\.0\.1:([0-9]{1,5}))[\s/\x1b]`)

// Each pipe has independent read boundaries. Keep only enough of its tail
// for one address and wait for a delimiter before accepting the port.
func codeArtsURLInspector(urlCh chan<- string) func(string) {
	var tail string
	var found bool
	return func(chunk string) {
		if found {
			return
		}
		text := tail + chunk
		tail = strings.Clone(text[max(0, len(text)-len("http://127.0.0.1:65535")):])
		for _, m := range codeartsLoopbackRe.FindAllStringSubmatch(text, -1) {
			if port, err := strconv.ParseUint(m[2], 10, 16); err == nil && port > 0 {
				found = true
				select {
				case urlCh <- m[1]:
				default:
				}
				return
			}
		}
	}
}

// CodeArtsRunner executes turns against Huawei Cloud CodeArts CLI's local headless
// server (`codearts serve`, OpenCode HTTP + SSE protocol) directly in pure Go,
// eliminating Node.js bridge processes and guaranteeing clean process-tree teardown.
type CodeArtsRunner struct {
	Binary string
}

func (r *CodeArtsRunner) Run(ctx context.Context, req RunRequest) (RunHandle, error) {
	bin := strings.TrimSpace(r.Binary)
	if bin == "" {
		if resolved, ok := resolveCodeArtsBinaryPath(); ok {
			bin = resolved
		} else {
			bin = "codearts"
		}
	}
	bin = preferNativeCodeArtsBinary(bin)

	pwdBytes := make([]byte, 18)
	if _, err := rand.Read(pwdBytes); err != nil {
		return nil, fmt.Errorf("codearts generate server password: %w", err)
	}
	password := hex.EncodeToString(pwdBytes)
	authHeader := "Basic " + base64.StdEncoding.EncodeToString([]byte("codearts:"+password))

	cfgDir := resolveCodeArtsRunConfigDir(req.Env)
	tempDir, tempCfgPath := prepareCodeArtsEphemeralHookConfig(cfgDir, req.Env["OPENCODE_CONFIG"])
	cleanupTemp := func() {
		if tempDir != "" {
			_ = procutil.RemoveAll(tempDir)
		}
	}

	extraEnv := buildCodeArtsChildEnvMap(cfgDir, req.Env, password, tempCfgPath)
	cwd := strings.TrimSpace(req.Cwd)
	if cwd == "" {
		cwd, _ = os.Getwd()
	}
	if dataDir := strings.TrimSpace(extraEnv["KERNEL_DATA_DIR"]); dataDir != "" && cwd != "" {
		ensureCodeArtsTrustedFolder(dataDir, cwd)
	}
	env := sanitizeEnv(req.Cwd, req.StripEnv, extraEnv)

	spawnBin, spawnArgs := codeartsServeCommand(bin)
	procCtx, procCancel := context.WithCancel(context.Background())

	urlCh := make(chan string, 1)
	proc, err := startManagedProcessWithStderr(procCtx, spawnBin, spawnArgs, req.Cwd, env, cleanupTemp, codeArtsURLInspector(urlCh))
	if err != nil {
		procCancel()
		cleanupTemp()
		return nil, err
	}
	_ = proc.stdin.Close()

	var stdoutTail tailBuffer
	stdoutTail.capBytes = stderrTailCap
	stdoutDone := make(chan struct{})
	go func() {
		defer close(stdoutDone)
		inspectURL := codeArtsURLInspector(urlCh)
		buf := make([]byte, 4096)
		for {
			n, rerr := proc.stdout.Read(buf)
			if n > 0 {
				_, _ = stdoutTail.Write(buf[:n])
				inspectURL(string(buf[:n]))
			}
			if rerr != nil {
				return
			}
		}
	}()

	procExited := make(chan struct{})
	var procExitErr error
	go func() {
		<-stdoutDone
		procExitErr = proc.waitAndFinish()
		close(procExited)
	}()

	client := newCodeArtsLoopbackClient()
	stopProc := func() {
		client.CloseIdleConnections()
		procCancel()
		proc.killNow()
		<-procExited
	}

	baseURL, startErr := awaitCodeArtsBaseURL(ctx, urlCh, procExited, &procExitErr, &stdoutTail, proc.stderrTail)
	if startErr != nil {
		stopProc()
		return nil, startErr
	}

	sessionID, sessErr := openOrResumeCodeArtsSession(ctx, client, baseURL, authHeader, cwd, req.SessionID)
	if sessErr != nil {
		stopProc()
		return nil, sessErr
	}

	events := make(chan Event, 64)
	go func() {
		defer close(events)
		defer stopProc()
		if !emitEventUnlessCanceled(ctx, events, Event{Kind: EventSessionInit, SessionID: sessionID}) {
			return
		}
		streamCodeArtsTurn(ctx, client, baseURL, authHeader, cwd, sessionID, req, events)
	}()

	return staticRunHandle{events: events}, nil
}

func newCodeArtsLoopbackClient() *http.Client {
	return &http.Client{
		Transport: &http.Transport{
			Proxy:                 nil, // Never route loopback 127.0.0.1 through system HTTP proxies.
			MaxIdleConnsPerHost:   4,
			IdleConnTimeout:       30 * time.Second,
			ResponseHeaderTimeout: 0,
		},
	}
}

func codeartsServeCommand(bin string) (string, []string) {
	if goruntime.GOOS == "windows" {
		low := strings.ToLower(bin)
		if strings.HasSuffix(low, ".cmd") || strings.HasSuffix(low, ".bat") {
			return "cmd.exe", []string{"/c", bin, "serve", "--port", "0", "--hostname", "127.0.0.1"}
		}
	}
	return bin, []string{"serve", "--port", "0", "--hostname", "127.0.0.1"}
}

func awaitCodeArtsBaseURL(
	ctx context.Context,
	urlCh <-chan string,
	procExited <-chan struct{},
	procExitErr *error,
	stdoutTail, stderrTail *tailBuffer,
) (string, error) {
	timer := time.NewTimer(codeartsStartupTimeout)
	defer timer.Stop()
	select {
	case u := <-urlCh:
		return u, nil
	case <-procExited:
		diag := codeartsDiagTail(stdoutTail, stderrTail)
		if diag != "" {
			return "", fmt.Errorf("codearts serve 提前退出 (%v): %s", *procExitErr, diag)
		}
		return "", fmt.Errorf("codearts serve 提前退出: %w", *procExitErr)
	case <-ctx.Done():
		return "", ctx.Err()
	case <-timer.C:
		diag := codeartsDiagTail(stdoutTail, stderrTail)
		if diag != "" {
			return "", fmt.Errorf("启动 codearts serve 超时 (%s): %s", codeartsStartupTimeout, diag)
		}
		return "", fmt.Errorf("启动 codearts serve 超时 (%s)", codeartsStartupTimeout)
	}
}

func codeartsDiagTail(stdoutTail, stderrTail *tailBuffer) string {
	combined := strings.TrimSpace(strings.Join([]string{
		strings.TrimSpace(stderrTail.String()),
		strings.TrimSpace(stdoutTail.String()),
	}, "\n"))
	if len(combined) > 400 {
		combined = combined[len(combined)-400:]
	}
	return combined
}

type codeartsHTTPError struct {
	Status int
	Body   string
}

func (e *codeartsHTTPError) Error() string {
	body := strings.TrimSpace(e.Body)
	if len(body) > 300 {
		body = body[:300]
	}
	if body != "" {
		return fmt.Sprintf("CodeArts HTTP %d: %s", e.Status, body)
	}
	return fmt.Sprintf("CodeArts HTTP %d", e.Status)
}

func codeartsEndpointURL(baseURL, endpoint, cwd string) string {
	u, err := url.Parse(baseURL)
	if err != nil {
		return baseURL + endpoint
	}
	rel, err := url.Parse(endpoint)
	if err != nil {
		return baseURL + endpoint
	}
	resolved := u.ResolveReference(rel)
	if cwd != "" {
		q := resolved.Query()
		q.Set("directory", cwd)
		resolved.RawQuery = q.Encode()
	}
	return resolved.String()
}

func codeartsAPIJSON(
	ctx context.Context,
	client *http.Client,
	method, baseURL, authHeader, endpoint, cwd string,
	reqBody any,
	out any,
) error {
	var bodyReader io.Reader
	if reqBody != nil {
		raw, err := json.Marshal(reqBody)
		if err != nil {
			return err
		}
		bodyReader = bytes.NewReader(raw)
	}
	req, err := http.NewRequestWithContext(ctx, method, codeartsEndpointURL(baseURL, endpoint, cwd), bodyReader)
	if err != nil {
		return err
	}
	req.Header.Set("Authorization", authHeader)
	if reqBody != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	resp, err := client.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	raw, err := io.ReadAll(io.LimitReader(resp.Body, 4<<20))
	if err != nil {
		return err
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return &codeartsHTTPError{Status: resp.StatusCode, Body: string(raw)}
	}
	if out != nil && len(bytes.TrimSpace(raw)) > 0 {
		return json.Unmarshal(raw, out)
	}
	return nil
}

func openOrResumeCodeArtsSession(
	ctx context.Context,
	client *http.Client,
	baseURL, authHeader, cwd, resumeID string,
) (string, error) {
	reqCtx, cancel := context.WithTimeout(ctx, 20*time.Second)
	defer cancel()

	var sess struct {
		ID string `json:"id"`
	}
	if sid := strings.TrimSpace(resumeID); sid != "" {
		err := codeartsAPIJSON(reqCtx, client, http.MethodGet, baseURL, authHeader, "/session/"+url.PathEscape(sid), cwd, nil, &sess)
		if err != nil {
			var httpErr *codeartsHTTPError
			if !errors.As(err, &httpErr) {
				return "", err
			}
			// Recovery also recognizes legacy CLI phrases in error text. A 503
			// body such as "failed to read session" must not erase the binding.
			httpErr.Body = http.StatusText(httpErr.Status)
			if httpErr.Status == http.StatusNotFound || httpErr.Status == http.StatusGone {
				return "", fmt.Errorf("%w: %w", ErrSessionExpired, err)
			}
			return "", err
		}
		if got := strings.TrimSpace(sess.ID); got != "" && got != sid {
			return "", fmt.Errorf("%w: codearts session resume returned mismatched id %s (want %s)", ErrSessionExpired, got, sid)
		}
	} else if err := codeartsAPIJSON(reqCtx, client, http.MethodPost, baseURL, authHeader, "/session", cwd, map[string]string{"title": "Clowder session"}, &sess); err != nil {
		return "", err
	}
	if strings.TrimSpace(sess.ID) == "" {
		return "", errors.New("CodeArts 未返回 session id")
	}
	return strings.TrimSpace(sess.ID), nil
}

func streamCodeArtsTurn(
	ctx context.Context,
	client *http.Client,
	baseURL, authHeader, cwd, sessionID string,
	req RunRequest,
	events chan<- Event,
) {
	sseCtx, sseCancel := context.WithCancel(ctx)
	defer sseCancel()

	sseReq, err := http.NewRequestWithContext(sseCtx, http.MethodGet, codeartsEndpointURL(baseURL, "/event", cwd), nil)
	if err != nil {
		emitTerminalEvent(events, Event{Kind: EventError, SessionID: sessionID, Err: err.Error()})
		return
	}
	sseReq.Header.Set("Authorization", authHeader)
	sseReq.Header.Set("Accept", "text/event-stream")

	sseResp, err := client.Do(sseReq)
	if err != nil {
		emitTerminalEvent(events, Event{Kind: EventError, SessionID: sessionID, Err: fmt.Sprintf("连接 CodeArts 事件流失败: %v", err)})
		return
	}
	defer sseResp.Body.Close()
	if sseResp.StatusCode < 200 || sseResp.StatusCode >= 300 {
		body, _ := io.ReadAll(io.LimitReader(sseResp.Body, 1024))
		emitTerminalEvent(events, Event{Kind: EventError, SessionID: sessionID, Err: fmt.Sprintf("CodeArts 事件流 HTTP %d: %s", sseResp.StatusCode, strings.TrimSpace(string(body)))})
		return
	}

	abortDone := make(chan struct{})
	defer close(abortDone)
	go func() {
		select {
		case <-ctx.Done():
			abortCtx, abortCancel := context.WithTimeout(context.Background(), 1500*time.Millisecond)
			_ = codeartsAPIJSON(abortCtx, client, http.MethodPost, baseURL, authHeader, "/session/"+url.PathEscape(sessionID)+"/abort", cwd, nil, nil)
			abortCancel()
			sseCancel()
		case <-abortDone:
		}
	}()

	postCtx, postCancel := context.WithTimeout(ctx, 20*time.Second)
	postErr := codeartsAPIJSON(postCtx, client, http.MethodPost, baseURL, authHeader, "/session/"+url.PathEscape(sessionID)+"/prompt_async", cwd, buildCodeArtsPromptBody(req), nil)
	postCancel()
	if postErr != nil {
		errMsg := postErr.Error()
		if ctx.Err() != nil {
			errMsg = ctx.Err().Error()
		}
		emitTerminalEvent(events, Event{Kind: EventError, SessionID: sessionID, Err: errMsg})
		return
	}

	tr := newCodeArtsTurnTranslator(sessionID, req.Model, func(ev Event) {
		emitEventUnlessCanceled(ctx, events, ev)
	}, func(permID, permSid string) {
		go autoApproveCodeArtsPermission(ctx, client, baseURL, authHeader, cwd, permID, permSid)
	})
	tr.sawActivity = true

	type sseFrame struct {
		payload string
		err     error
	}
	frames := make(chan sseFrame, 32)
	go func() {
		defer close(frames)
		reader := bufio.NewReaderSize(sseResp.Body, 64*1024)
		var dataBuf strings.Builder
		for {
			line, rerr := readLimitedLine(reader, maxLineBytes)
			if rerr != nil {
				if errors.Is(rerr, io.EOF) && dataBuf.Len() > 0 {
					frames <- sseFrame{payload: dataBuf.String()}
				}
				frames <- sseFrame{err: rerr}
				return
			}
			trimmed := strings.TrimRight(line, "\r\n")
			if trimmed == "" {
				if dataBuf.Len() > 0 {
					frames <- sseFrame{payload: dataBuf.String()}
					dataBuf.Reset()
				}
				continue
			}
			if strings.HasPrefix(trimmed, "data:") {
				if payload := strings.TrimSpace(strings.TrimPrefix(trimmed, "data:")); payload != "" {
					if dataBuf.Len() > 0 {
						dataBuf.WriteByte('\n')
					}
					dataBuf.WriteString(payload)
				}
			}
		}
	}()

	var idleTimer *time.Timer
	var idleCh <-chan time.Time
	stopIdleTimer := func() {
		if idleTimer != nil {
			idleTimer.Stop()
			idleTimer = nil
			idleCh = nil
		}
	}
	defer stopIdleTimer()

	for !tr.finished {
		select {
		case fr, ok := <-frames:
			if !ok {
				goto doneLoop
			}
			if fr.err != nil {
				if !errors.Is(fr.err, io.EOF) {
					if ctx.Err() != nil {
						tr.finish(ctx.Err().Error())
					} else if !tr.finished {
						tr.finish(fmt.Sprintf("CodeArts 事件流读取中断: %v", fr.err))
					}
				}
				goto doneLoop
			}
			tr.handleRawJSON(fr.payload)
			if tr.pendingIdle && idleTimer == nil && !tr.finished {
				idleTimer = time.NewTimer(250 * time.Millisecond)
				idleCh = idleTimer.C
			} else if !tr.pendingIdle && idleTimer != nil {
				stopIdleTimer()
			}
		case <-idleCh:
			tr.finish("")
		}
	}

doneLoop:
	sseCancel()
	_ = sseResp.Body.Close()
	for range frames {
	}

	if !tr.finished {
		if ctx.Err() != nil {
			tr.finish(ctx.Err().Error())
		} else if tr.pendingIdle {
			tr.finish("")
		} else {
			tr.finish("CodeArts 事件流意外中断")
		}
	}
	if tr.finalErr != "" {
		emitTerminalEvent(events, Event{Kind: EventError, SessionID: sessionID, Err: tr.finalErr})
		return
	}
	emitTerminalEvent(events, Event{Kind: EventDone, SessionID: sessionID})
}

func readLimitedLine(r *bufio.Reader, limit int) (string, error) {
	var b strings.Builder
	for {
		frag, isPrefix, err := r.ReadLine()
		if len(frag) > 0 {
			if b.Len()+len(frag) > limit {
				b.Write(frag[:max(0, limit-b.Len())])
				for isPrefix && err == nil {
					_, isPrefix, err = r.ReadLine()
				}
				return b.String(), err
			}
			b.Write(frag)
		}
		if !isPrefix || err != nil {
			if err != nil && b.Len() > 0 && errors.Is(err, io.EOF) {
				return b.String(), nil
			}
			return b.String(), err
		}
	}
}

func buildCodeArtsPromptBody(req RunRequest) map[string]any {
	textPrompt := composePromptWithSystemAndImages(req.Prompt, req.SystemPrompt, true, req.Attachments)
	parts := make([]map[string]any, 0, 1+len(req.Attachments))
	if textPrompt != "" {
		parts = append(parts, map[string]any{"type": "text", "text": textPrompt})
	}
	budget := int64(inlineImageBudget)
	for _, att := range req.Attachments {
		if !att.IsImage || strings.TrimSpace(att.Path) == "" {
			continue
		}
		raw := readInlineImage(att.Path, &budget)
		if len(raw) == 0 {
			continue
		}
		mime := strings.TrimSpace(att.MimeType)
		if mime == "" {
			mime = "image/png"
		}
		parts = append(parts, map[string]any{
			"type": "file",
			"mime": mime,
			"url":  "data:" + mime + ";base64," + base64.StdEncoding.EncodeToString(raw),
		})
	}
	if len(parts) == 0 {
		parts = append(parts, map[string]any{"type": "text", "text": ""})
	}
	body := map[string]any{"parts": parts}
	if provID, modelID, ok := splitCodeArtsModelID(req.Model); ok {
		body["model"] = map[string]string{"providerID": provID, "modelID": modelID}
	}
	if eff := strings.TrimSpace(req.ReasoningEffort); eff != "" {
		body["variant"] = eff
	}
	return body
}

func splitCodeArtsModelID(raw string) (providerID, modelID string, ok bool) {
	s := strings.TrimSpace(raw)
	idx := strings.IndexByte(s, '/')
	if idx <= 0 || idx >= len(s)-1 {
		return "", "", false
	}
	return s[:idx], s[idx+1:], true
}

func autoApproveCodeArtsPermission(ctx context.Context, client *http.Client, baseURL, authHeader, cwd, permID, sessID string) {
	pCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	if err := codeartsAPIJSON(pCtx, client, http.MethodPost, baseURL, authHeader,
		"/permission/"+url.PathEscape(permID)+"/reply", cwd, map[string]string{"reply": "always"}, nil); err == nil {
		return
	}
	_ = codeartsAPIJSON(pCtx, client, http.MethodPost, baseURL, authHeader,
		"/session/"+url.PathEscape(sessID)+"/permissions/"+url.PathEscape(permID), cwd, map[string]string{"response": "always"}, nil)
}
