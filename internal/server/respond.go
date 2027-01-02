package server

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"net/http"
	"os"
	"regexp"
	"strings"

	"github.com/meow-club/clowder-ai-air/internal/applog"
	"github.com/meow-club/clowder-ai-air/internal/store"
	"modernc.org/sqlite"
)

const (
	defaultJSONBodyLimitBytes int64 = 1 << 20 // 1 MiB for standard JSON write endpoints
	largeJSONBodyLimitBytes   int64 = 4 << 20 // 4 MiB for large text/instructions/avatar JSON endpoints
)

func decodeJSONWithOptions(r *http.Request, dst any, limit int64, optional, disallowUnknown bool) error {
	if r == nil || r.Body == nil {
		if optional {
			return nil
		}
		return io.EOF
	}
	defer r.Body.Close()
	if limit <= 0 {
		limit = defaultJSONBodyLimitBytes
	}
	rawW := responseWriterFromRequest(r)
	if r.ContentLength > limit {
		if rawW != nil && r.Body != http.NoBody {
			var probe [1]byte
			_, _ = http.MaxBytesReader(rawW, r.Body, 0).Read(probe[:])
		}
		return &http.MaxBytesError{Limit: limit}
	}
	dec := json.NewDecoder(http.MaxBytesReader(rawW, r.Body, limit))
	if disallowUnknown {
		dec.DisallowUnknownFields()
	}
	if err := dec.Decode(dst); err != nil {
		if optional && errors.Is(err, io.EOF) {
			return nil
		}
		return err
	}
	var extra any
	if err := dec.Decode(&extra); !errors.Is(err, io.EOF) {
		if err == nil {
			return errors.New("unexpected trailing JSON data")
		}
		return err
	}
	return nil
}

func decodeJSON(r *http.Request, dst any) error {
	return decodeJSONWithOptions(r, dst, defaultJSONBodyLimitBytes, false, false)
}

func decodeJSONWithLimit(r *http.Request, dst any, limit int64) error {
	return decodeJSONWithOptions(r, dst, limit, false, false)
}

func decodeStrictJSON(r *http.Request, dst any) error {
	return decodeJSONWithOptions(r, dst, defaultJSONBodyLimitBytes, false, true)
}

func decodeStrictJSONWithLimit(r *http.Request, dst any, limit int64) error {
	return decodeJSONWithOptions(r, dst, limit, false, true)
}

// decodeOptionalJSON decodes an optional JSON request body into dst.
// An absent or empty/whitespace-only body returns nil; malformed JSON,
// field type mismatches, and trailing tokens return an error.
func decodeOptionalJSON(r *http.Request, dst any) error {
	return decodeJSONWithOptions(r, dst, defaultJSONBodyLimitBytes, true, false)
}

func decodeOptionalJSONWithLimit(r *http.Request, dst any, limit int64) error {
	return decodeJSONWithOptions(r, dst, limit, true, false)
}

func isRequestBodyTooLarge(err error) (*http.MaxBytesError, bool) {
	var maxErr *http.MaxBytesError
	if errors.As(err, &maxErr) {
		return maxErr, true
	}
	return nil, false
}

func writeDecodeErr(w http.ResponseWriter, err error, fallback string) {
	if _, ok := isRequestBodyTooLarge(err); ok {
		writeErr(w, http.StatusRequestEntityTooLarge, err)
		return
	}
	if strings.TrimSpace(fallback) != "" {
		writeErr(w, http.StatusBadRequest, errors.New(fallback))
		return
	}
	if err == nil {
		err = errors.New("invalid json body")
	}
	writeErr(w, http.StatusBadRequest, err)
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}

const statusClientClosedRequest = 499

var (
	reHTTPURL         = regexp.MustCompile(`(?i)https?://[^\s'"]+`)
	reUnixHostPath    = regexp.MustCompile(`(?i)(?:^|[^A-Za-z0-9_.-])/(?:Users|home|var|tmp|private|etc|opt|usr|root|Volumes|mnt|srv|run|Library|System|Applications|proc|sys|dev|data|app|workspace|export|media|storage|disk|volume)(?:/[^\s:'")\],;]*|$)`)
	rePOSIXOpHostPath = regexp.MustCompile(`(?i)(?:^|[\s:;,(])(?:open|stat|lstat|read|write|mkdir|mkdirall|remove|removeall|rename|unlink|chmod|chown|symlink|readlink|readdir|create|chdir|exec)\s+/[^\s:'")\],;]+`)
	reWindowsHostPath = regexp.MustCompile(`(?:^|[^A-Za-z0-9_.-])(?:[A-Za-z]:[\\/][^\s'"\)\],;]*|\\\\[?.]\\[^\s'"\)\],;]*|\\\\[A-Za-z0-9._$-]+\\[^\s'"\)\],;]*)`)
)

var sensitive5xxSubstrings = []string{
	"sqlite_",
	"sql logic error",
	"unable to open database file",
	"database is locked",
	"database is closed",
	"database table is locked",
	"sql: ",
	"no such table:",
	"no such column:",
	"constraint failed",
	"foreign key constraint failed",
	"unique constraint failed",
	"not null constraint failed",
	"disk i/o error",
	"file is not a database",
	"database disk image is malformed",
}

func safe5xxMessage(status int) string {
	switch status {
	case http.StatusGatewayTimeout:
		return "request timed out"
	case http.StatusServiceUnavailable:
		return "service unavailable"
	case http.StatusBadGateway:
		return "bad gateway"
	default:
		return "internal server error"
	}
}

func shouldRedact5xxMessage(msg string) bool {
	if msg == "" {
		return false
	}
	lower := strings.ToLower(msg)
	for _, needle := range sensitive5xxSubstrings {
		if strings.Contains(lower, needle) {
			return true
		}
	}
	scrubbed := reHTTPURL.ReplaceAllString(msg, " ")
	if reUnixHostPath.MatchString(scrubbed) || rePOSIXOpHostPath.MatchString(scrubbed) || reWindowsHostPath.MatchString(scrubbed) {
		return true
	}
	return false
}

func shouldRedact5xxError(err error) bool {
	if err == nil {
		return false
	}
	var sqliteErr *sqlite.Error
	if errors.As(err, &sqliteErr) {
		return true
	}
	var pathErr *fs.PathError
	if errors.As(err, &pathErr) {
		return true
	}
	var linkErr *os.LinkError
	if errors.As(err, &linkErr) {
		return true
	}
	var syscallErr *os.SyscallError
	if errors.As(err, &syscallErr) {
		return true
	}
	return shouldRedact5xxMessage(err.Error())
}

func resolveErrResponse(status int, err error) (int, string) {
	if maxErr, ok := isRequestBodyTooLarge(err); ok {
		return http.StatusRequestEntityTooLarge, fmt.Sprintf("request body exceeds %d bytes limit", maxErr.Limit)
	}
	if status >= http.StatusInternalServerError && errors.Is(err, context.Canceled) {
		return statusClientClosedRequest, "request canceled"
	}
	if status >= http.StatusInternalServerError && errors.Is(err, context.DeadlineExceeded) {
		applog.Warn("http", "request.timeout",
			"status", http.StatusGatewayTimeout,
			"err", applog.Clip(err.Error(), 240),
		)
		return http.StatusGatewayTimeout, "request timed out"
	}
	if err == nil {
		return status, http.StatusText(status)
	}
	if status >= http.StatusInternalServerError && shouldRedact5xxError(err) {
		applog.Error("http", "error.redacted",
			"status", status,
			"err", applog.Clip(err.Error(), 320),
		)
		return status, safe5xxMessage(status)
	}
	return status, err.Error()
}

func writeErr(w http.ResponseWriter, status int, err error) {
	finalStatus, msg := resolveErrResponse(status, err)
	writeJSON(w, finalStatus, map[string]string{"error": msg})
}

func writeErrWithFields(w http.ResponseWriter, status int, err error, extra map[string]any) {
	finalStatus, msg := resolveErrResponse(status, err)
	payload := make(map[string]any, len(extra)+1)
	for k, v := range extra {
		payload[k] = v
	}
	payload["error"] = msg
	writeJSON(w, finalStatus, payload)
}

// writeErrOrNotFound writes 404 when err matches store.ErrNotFound,
// otherwise writes fallbackStatus via writeErr.
func writeErrOrNotFound(w http.ResponseWriter, fallbackStatus int, err error) {
	writeErrOrNotFoundMsg(w, fallbackStatus, err, "")
}

// writeErrOrNotFoundMsg writes 404 when err matches store.ErrNotFound (using
// notFoundMsg when non-empty to preserve route-specific messages), maps
// context.Canceled / context.DeadlineExceeded to 499 / 504 (even when
// fallbackStatus is 4xx), and otherwise writes fallbackStatus via writeErr.
func writeErrOrNotFoundMsg(w http.ResponseWriter, fallbackStatus int, err error, notFoundMsg string) {
	if errors.Is(err, store.ErrAmbiguousTopicID) {
		writeErr(w, http.StatusConflict, err)
		return
	}
	if errors.Is(err, store.ErrNotFound) {
		if notFoundMsg != "" {
			writeErr(w, http.StatusNotFound, errors.New(notFoundMsg))
			return
		}
		writeErr(w, http.StatusNotFound, err)
		return
	}
	if errors.Is(err, context.Canceled) || errors.Is(err, context.DeadlineExceeded) {
		writeErr(w, http.StatusInternalServerError, err)
		return
	}
	writeErr(w, fallbackStatus, err)
}

// writeStoreErr maps standard store validation/not-found errors to HTTP responses:
// ErrFieldTooLong / ErrInvalidAvatar / ErrInvalidTopicStatus -> 400, ErrNotFound -> 404, others -> 500.
func writeStoreErr(w http.ResponseWriter, err error) {
	if errors.Is(err, store.ErrFieldTooLong) ||
		errors.Is(err, store.ErrInvalidAvatar) ||
		errors.Is(err, store.ErrInvalidTopicStatus) {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	writeErrOrNotFound(w, http.StatusInternalServerError, err)
}
