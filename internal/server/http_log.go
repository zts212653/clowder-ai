package server

import (
	"bufio"
	"bytes"
	"context"
	"fmt"
	"net"
	"net/http"
	"runtime/debug"
	"strings"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/applog"
)

const (
	slowHTTPThreshold   = 5 * time.Second
	maxCapturedErrBytes = 256
)

type rawResponseWriterCtxKey struct{}

func unwrapResponseWriter(w http.ResponseWriter) http.ResponseWriter {
	for w != nil {
		u, ok := w.(interface{ Unwrap() http.ResponseWriter })
		if !ok {
			return w
		}
		next := u.Unwrap()
		if next == nil || next == w {
			return w
		}
		w = next
	}
	return nil
}

func responseWriterFromRequest(r *http.Request) http.ResponseWriter {
	if r == nil {
		return nil
	}
	w, _ := r.Context().Value(rawResponseWriterCtxKey{}).(http.ResponseWriter)
	return w
}

type statusCaptureWriter struct {
	http.ResponseWriter
	status      int
	wroteHeader bool
	errBuf      bytes.Buffer
}

func (w *statusCaptureWriter) WriteHeader(code int) {
	if !w.wroteHeader {
		w.status = code
		w.wroteHeader = true
	}
	w.ResponseWriter.WriteHeader(code)
}

func (w *statusCaptureWriter) Write(p []byte) (int, error) {
	if !w.wroteHeader {
		w.status = http.StatusOK
		w.wroteHeader = true
	}
	if w.status >= http.StatusInternalServerError && w.errBuf.Len() < maxCapturedErrBytes {
		rem := maxCapturedErrBytes - w.errBuf.Len()
		if len(p) < rem {
			rem = len(p)
		}
		_, _ = w.errBuf.Write(p[:rem])
	}
	return w.ResponseWriter.Write(p)
}

func (w *statusCaptureWriter) Flush() {
	if fl, ok := w.ResponseWriter.(http.Flusher); ok {
		fl.Flush()
	}
}

func (w *statusCaptureWriter) Hijack() (net.Conn, *bufio.ReadWriter, error) {
	if hj, ok := w.ResponseWriter.(http.Hijacker); ok {
		return hj.Hijack()
	}
	return nil, nil, fmt.Errorf("response writer does not implement http.Hijacker")
}

func (w *statusCaptureWriter) Unwrap() http.ResponseWriter {
	return w.ResponseWriter
}

func isLongLivedHTTPPath(p string) bool {
	if strings.HasSuffix(p, "/events") || strings.HasSuffix(p, "/ws") || strings.HasSuffix(p, "/mcp") {
		return true
	}
	if strings.Contains(p, "/upgrade") || strings.HasSuffix(p, "/apply") || strings.HasSuffix(p, "/refresh") || strings.HasSuffix(p, "/handover") {
		return true
	}
	return false
}

func compactPanicStack(raw []byte) string {
	lines := strings.Split(strings.TrimSpace(string(raw)), "\n")
	var frames []string
	for i := 0; i < len(lines) && len(frames) < 4; i++ {
		line := strings.TrimSpace(lines[i])
		if line == "" || strings.HasPrefix(line, "goroutine ") || strings.Contains(line, "runtime/debug.Stack") || strings.Contains(line, "httpLogMiddleware") {
			continue
		}
		if strings.Contains(line, ".go:") {
			if idx := strings.LastIndex(line, "/"); idx >= 0 && idx+1 < len(line) {
				line = line[idx+1:]
			}
			frames = append(frames, line)
		}
	}
	return strings.Join(frames, " <- ")
}

func httpLogMiddleware(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		start := time.Now()
		cw := &statusCaptureWriter{ResponseWriter: w, status: http.StatusOK}
		if rawW := unwrapResponseWriter(w); rawW != nil {
			r = r.WithContext(context.WithValue(r.Context(), rawResponseWriterCtxKey{}, rawW))
		}
		defer func() {
			if rec := recover(); rec != nil {
				if rec == http.ErrAbortHandler {
					panic(rec)
				}
				applog.Error("http", "panic",
					"method", r.Method,
					"path", r.URL.Path,
					"panic", fmt.Sprint(rec),
					"stack", compactPanicStack(debug.Stack()),
				)
				if !cw.wroteHeader {
					writeJSON(cw, http.StatusInternalServerError, map[string]string{"error": "internal server error"})
				}
				return
			}

			dur := time.Since(start)
			if cw.status >= http.StatusInternalServerError {
				applog.Error("http", "request.5xx",
					"method", r.Method,
					"path", r.URL.Path,
					"status", cw.status,
					"dur", dur,
					"err", applog.Clip(cw.errBuf.String(), 200),
				)
			} else if cw.status == http.StatusRequestEntityTooLarge {
				applog.Warn("http", "request.too_large",
					"method", r.Method,
					"path", r.URL.Path,
					"status", cw.status,
					"contentLength", r.ContentLength,
					"dur", dur,
				)
			} else if dur >= slowHTTPThreshold && cw.status != http.StatusPartialContent && !isLongLivedHTTPPath(r.URL.Path) {
				applog.Warn("http", "request.slow",
					"method", r.Method,
					"path", r.URL.Path,
					"status", cw.status,
					"dur", dur,
				)
			}
		}()

		next.ServeHTTP(cw, r)
	})
}
