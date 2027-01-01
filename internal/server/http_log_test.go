package server

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"testing/synctest"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/applog"
)

func TestHTTPLogMiddlewareCaptures5xxAndPanicSkips2xx(t *testing.T) {
	var buf bytes.Buffer
	restore := applog.SetOutputForTest(&buf)
	defer restore()

	mux := http.NewServeMux()
	mux.HandleFunc("/ok", func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte("ok"))
	})
	mux.HandleFunc("/fail", func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, http.StatusInternalServerError, map[string]string{"error": "db locked"})
	})
	mux.HandleFunc("/boom", func(w http.ResponseWriter, r *http.Request) {
		panic("unexpected nil pointer")
	})

	h := httpLogMiddleware(mux)

	// 2xx stays silent
	recOK := httptest.NewRecorder()
	h.ServeHTTP(recOK, httptest.NewRequest(http.MethodGet, "/ok", nil))
	if buf.Len() != 0 {
		t.Fatalf("expected 2xx request to log nothing, got: %s", buf.String())
	}

	// 5xx logs method, path, status, and error snippet
	recFail := httptest.NewRecorder()
	h.ServeHTTP(recFail, httptest.NewRequest(http.MethodPost, "/fail", nil))
	if recFail.Code != http.StatusInternalServerError {
		t.Fatalf("expected 500, got %d", recFail.Code)
	}
	if !strings.Contains(buf.String(), "ERR [http] request.5xx method=POST path=/fail status=500") || !strings.Contains(buf.String(), "db locked") {
		t.Fatalf("unexpected 5xx log: %s", buf.String())
	}

	// Panic is recovered, returns 500 JSON, and logs compact stack
	buf.Reset()
	recBoom := httptest.NewRecorder()
	h.ServeHTTP(recBoom, httptest.NewRequest(http.MethodGet, "/boom", nil))
	if recBoom.Code != http.StatusInternalServerError {
		t.Fatalf("expected 500 on panic, got %d", recBoom.Code)
	}
	if !strings.Contains(buf.String(), "ERR [http] panic method=GET path=/boom") || !strings.Contains(buf.String(), "unexpected nil pointer") {
		t.Fatalf("unexpected panic log: %s", buf.String())
	}

	// Slow 200 logs request.slow; slow 206 partial content stays silent.
	synctest.Test(t, func(t *testing.T) {
		mux.HandleFunc("/slow-200", func(w http.ResponseWriter, r *http.Request) {
			time.Sleep(slowHTTPThreshold)
			w.WriteHeader(http.StatusOK)
		})
		mux.HandleFunc("/slow-206", func(w http.ResponseWriter, r *http.Request) {
			time.Sleep(slowHTTPThreshold)
			w.WriteHeader(http.StatusPartialContent)
		})
		buf.Reset()
		h.ServeHTTP(httptest.NewRecorder(), httptest.NewRequest(http.MethodGet, "/slow-200", nil))
		if !strings.Contains(buf.String(), "WRN [http] request.slow") {
			t.Fatalf("expected slow warn for 200, got: %s", buf.String())
		}
		buf.Reset()
		h.ServeHTTP(httptest.NewRecorder(), httptest.NewRequest(http.MethodGet, "/slow-206", nil))
		if strings.Contains(buf.String(), "request.slow") {
			t.Fatalf("206 partial content should not log request.slow, got: %s", buf.String())
		}
	})
}

func TestWriteErrMapsCanceled5xxTo499WithoutAffectingTimeoutOr4xx(t *testing.T) {
	var buf bytes.Buffer
	restore := applog.SetOutputForTest(&buf)
	defer restore()

	mux := http.NewServeMux()
	mux.HandleFunc("/canceled-500", func(w http.ResponseWriter, r *http.Request) {
		writeErr(w, http.StatusInternalServerError, fmt.Errorf("store query: %w", context.Canceled))
	})
	mux.HandleFunc("/deadline-500", func(w http.ResponseWriter, r *http.Request) {
		writeErr(w, http.StatusInternalServerError, context.DeadlineExceeded)
	})
	mux.HandleFunc("/canceled-408", func(w http.ResponseWriter, r *http.Request) {
		writeErr(w, http.StatusRequestTimeout, context.Canceled)
	})
	mux.HandleFunc("/db-closed-500", func(w http.ResponseWriter, r *http.Request) {
		writeErr(w, http.StatusInternalServerError, errors.New("sql: database is closed"))
	})

	h := httpLogMiddleware(mux)

	recCanceled := httptest.NewRecorder()
	h.ServeHTTP(recCanceled, httptest.NewRequest(http.MethodGet, "/canceled-500", nil))
	if recCanceled.Code != statusClientClosedRequest || !strings.Contains(recCanceled.Body.String(), "request canceled") {
		t.Fatalf("canceled-500 got status=%d body=%s", recCanceled.Code, recCanceled.Body.String())
	}
	if strings.Contains(buf.String(), "request.5xx") {
		t.Fatalf("canceled-500 unexpectedly logged request.5xx: %s", buf.String())
	}

	buf.Reset()
	recDeadline := httptest.NewRecorder()
	h.ServeHTTP(recDeadline, httptest.NewRequest(http.MethodGet, "/deadline-500", nil))
	if recDeadline.Code != http.StatusGatewayTimeout || !strings.Contains(recDeadline.Body.String(), "request timed out") {
		t.Fatalf("deadline-500 got status=%d body=%s want 504", recDeadline.Code, recDeadline.Body.String())
	}
	if !strings.Contains(buf.String(), "ERR [http] request.5xx") {
		t.Fatalf("deadline-500 expected request.5xx log, got: %s", buf.String())
	}

	buf.Reset()
	rec408 := httptest.NewRecorder()
	h.ServeHTTP(rec408, httptest.NewRequest(http.MethodGet, "/canceled-408", nil))
	if rec408.Code != http.StatusRequestTimeout {
		t.Fatalf("canceled-408 got status=%d want 408", rec408.Code)
	}
	if strings.Contains(buf.String(), "request.5xx") {
		t.Fatalf("canceled-408 unexpectedly logged request.5xx: %s", buf.String())
	}

	buf.Reset()
	recClosed := httptest.NewRecorder()
	h.ServeHTTP(recClosed, httptest.NewRequest(http.MethodGet, "/db-closed-500", nil))
	if recClosed.Code != http.StatusInternalServerError {
		t.Fatalf("db-closed-500 got status=%d want 500", recClosed.Code)
	}
	if strings.Contains(recClosed.Body.String(), "sql:") {
		t.Fatalf("db-closed-500 leaked internal sql error in response body: %s", recClosed.Body.String())
	}
	if !strings.Contains(buf.String(), "ERR [http] request.5xx") || !strings.Contains(buf.String(), "sql: database is closed") {
		t.Fatalf("db-closed-500 expected request.5xx and redacted raw log, got: %s", buf.String())
	}
}
