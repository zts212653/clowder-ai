package server

import (
	"bytes"
	"context"
	"database/sql"
	"errors"
	"fmt"
	"io/fs"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/meow-club/clowder-ai-air/internal/applog"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func TestRespondWriteErrAndHelpers(t *testing.T) {
	assertErr := func(t *testing.T, rec *httptest.ResponseRecorder, wantCode int, wantErr string) map[string]string {
		t.Helper()
		if rec.Code != wantCode {
			t.Fatalf("status = %d, want %d (body=%s)", rec.Code, wantCode, rec.Body.String())
		}
		var body map[string]string
		mustDecodeJSON(t, rec.Body.Bytes(), &body)
		if wantErr != "" && body["error"] != wantErr {
			t.Fatalf("error = %q, want %q", body["error"], wantErr)
		}
		return body
	}

	t.Run("writeErr status mappings", func(t *testing.T) {
		var logBuf bytes.Buffer
		defer applog.SetOutputForTest(&logBuf)()

		for _, tc := range []struct {
			name    string
			status  int
			err     error
			want    int
			wantMsg string
			wantLog string
		}{
			{"MaxBytesError->413", http.StatusBadRequest, fmt.Errorf("wrap: %w", &http.MaxBytesError{Limit: 128}), http.StatusRequestEntityTooLarge, "request body exceeds 128 bytes limit", ""},
			{"5xx DeadlineExceeded->504", http.StatusInternalServerError, fmt.Errorf("db query: %w", context.DeadlineExceeded), http.StatusGatewayTimeout, "request timed out", "request.timeout"},
			{"custom 504 preserved", http.StatusGatewayTimeout, errors.New("suggestion provider timed out"), http.StatusGatewayTimeout, "suggestion provider timed out", ""},
			{"4xx DeadlineExceeded kept", http.StatusRequestTimeout, context.DeadlineExceeded, http.StatusRequestTimeout, "", ""},
			{"nil error safe", http.StatusBadGateway, nil, http.StatusBadGateway, http.StatusText(http.StatusBadGateway), ""},
		} {
			logBuf.Reset()
			rec := httptest.NewRecorder()
			writeErr(rec, tc.status, tc.err)
			assertErr(t, rec, tc.want, tc.wantMsg)
			if tc.wantLog != "" && !strings.Contains(logBuf.String(), tc.wantLog) {
				t.Fatalf("%s: expected log %q, got %s", tc.name, tc.wantLog, logBuf.String())
			}
		}
	})

	t.Run("writeErr redacts 5xx host paths, PathError, and SQLite internals while preserving safe messages", func(t *testing.T) {
		var logBuf bytes.Buffer
		defer applog.SetOutputForTest(&logBuf)()

		sensitiveCases := []struct {
			name   string
			status int
			err    error
			leak   string
			want   string
		}{
			{"fs.PathError", http.StatusInternalServerError, fmt.Errorf("load state: %w", &fs.PathError{Op: "open", Path: "/Users/alice/secret/clowder.db", Err: os.ErrPermission}), "/Users/alice", "internal server error"},
			{"os.LinkError", http.StatusInternalServerError, &os.LinkError{Op: "rename", Old: "/var/tmp/a", New: "/var/tmp/b", Err: os.ErrPermission}, "/var/tmp", "internal server error"},
			{"unix home path", http.StatusInternalServerError, errors.New("failed reading /home/bob/.config/secret.json: permission denied"), "/home/bob", "internal server error"},
			{"windows drive path", http.StatusInternalServerError, errors.New(`failed reading C:\Users\alice\AppData\Local\clowder\db.sqlite`), `C:\Users\alice`, "internal server error"},
			{"windows UNC path", http.StatusInternalServerError, errors.New(`open \\fileserver\share\secret.txt failed`), `\\fileserver\share`, "internal server error"},
			{"sqlite busy code", http.StatusInternalServerError, errors.New("store update: SQLITE_BUSY (5): database is locked"), "SQLITE_BUSY", "internal server error"},
			{"sql database closed", http.StatusInternalServerError, errors.New("sql: database is closed"), "sql:", "internal server error"},
			{"unix data path", http.StatusInternalServerError, errors.New("open /data/alice/config.json: permission denied"), "/data/alice", "internal server error"},
			{"unix custom mount", http.StatusInternalServerError, errors.New("open /srv-custom/secret.json: permission denied"), "/srv-custom", "internal server error"},
			{"windows extended device", http.StatusInternalServerError, errors.New(`open \\?\C:\Users\alice\db failed`), `\\?\C:\Users\alice`, "internal server error"},
			{"sqlite logic error", http.StatusInternalServerError, errors.New(`SQL logic error: near "FROM": syntax error (1)`), "SQL logic error", "internal server error"},
			{"sqlite unable to open", http.StatusInternalServerError, errors.New("unable to open database file (14)"), "unable to open database file", "internal server error"},
			{"502 with path", http.StatusBadGateway, errors.New("exec /opt/internal/bin/helper failed"), "/opt/internal", "bad gateway"},
		}
		for _, tc := range sensitiveCases {
			logBuf.Reset()
			rec := httptest.NewRecorder()
			writeErr(rec, tc.status, tc.err)
			assertErr(t, rec, tc.status, tc.want)
			if strings.Contains(rec.Body.String(), tc.leak) {
				t.Fatalf("%s: response leaked %q: %s", tc.name, tc.leak, rec.Body.String())
			}
			escapedLeak := strings.ReplaceAll(tc.leak, `\`, `\\`)
			if !strings.Contains(logBuf.String(), "error.redacted") || (!strings.Contains(logBuf.String(), tc.leak) && !strings.Contains(logBuf.String(), escapedLeak)) {
				t.Fatalf("%s: expected full raw error in backend log, got: %s", tc.name, logBuf.String())
			}
		}

		// Real modernc.org/sqlite *sqlite.Error driver error is redacted by type.
		db, err := sql.Open("sqlite", filepath.Join(t.TempDir(), "probe.db"))
		if err != nil {
			t.Fatal(err)
		}
		defer db.Close()
		_, sqlErr := db.Exec("SELECT * FROM nonexistent_guard_table")
		if sqlErr == nil {
			t.Fatal("expected sqlite driver error")
		}
		recSQL := httptest.NewRecorder()
		writeErr(recSQL, http.StatusInternalServerError, sqlErr)
		assertErr(t, recSQL, http.StatusInternalServerError, "internal server error")
		if strings.Contains(recSQL.Body.String(), "nonexistent_guard_table") {
			t.Fatalf("real sqlite driver error leaked table name: %s", recSQL.Body.String())
		}

		// Safe 5xx messages and 4xx messages are preserved.
		for _, msg := range []string{
			"failed to reveal in file manager: reveal boom",
			"downloads directory failure",
			"upstream https://example.com/home/api returned 502",
			"无法定位当前可执行文件路径",
		} {
			rec := httptest.NewRecorder()
			writeErr(rec, http.StatusInternalServerError, errors.New(msg))
			assertErr(t, rec, http.StatusInternalServerError, msg)
		}
		rec400 := httptest.NewRecorder()
		writeErr(rec400, http.StatusBadRequest, errors.New("path /Users/alice/foo is invalid"))
		if !strings.Contains(rec400.Body.String(), "/Users/alice/foo") {
			t.Fatalf("4xx message should not be redacted, got: %s", rec400.Body.String())
		}

		// writeErrWithFields preserves extra fields while applying redaction.
		recExtra := httptest.NewRecorder()
		writeErrWithFields(recExtra, http.StatusInternalServerError, &fs.PathError{Op: "open", Path: "/Users/alice/bin", Err: os.ErrNotExist}, map[string]any{"code": "launch_failed"})
		if extra := assertErr(t, recExtra, http.StatusInternalServerError, "internal server error"); extra["code"] != "launch_failed" {
			t.Fatalf("unexpected writeErrWithFields payload: %+v", extra)
		}
	})

	t.Run("writeErrOrNotFound and writeStoreErr", func(t *testing.T) {
		for _, tc := range []struct {
			fn   func(*httptest.ResponseRecorder)
			want int
			msg  string
		}{
			{func(r *httptest.ResponseRecorder) {
				writeErrOrNotFound(r, http.StatusInternalServerError, fmt.Errorf("topic: %w", store.ErrNotFound))
			}, http.StatusNotFound, ""},
			{func(r *httptest.ResponseRecorder) {
				writeErrOrNotFound(r, http.StatusBadRequest, errors.New("bad input"))
			}, http.StatusBadRequest, ""},
			{func(r *httptest.ResponseRecorder) {
				writeErrOrNotFound(r, http.StatusInternalServerError, context.Canceled)
			}, statusClientClosedRequest, ""},
			{func(r *httptest.ResponseRecorder) {
				writeErrOrNotFoundMsg(r, http.StatusInternalServerError, store.ErrNotFound, "定时任务不存在")
			}, http.StatusNotFound, "定时任务不存在"},
			{func(r *httptest.ResponseRecorder) { writeStoreErr(r, store.ErrFieldTooLong) }, http.StatusBadRequest, ""},
			{func(r *httptest.ResponseRecorder) { writeStoreErr(r, store.ErrInvalidTopicStatus) }, http.StatusBadRequest, ""},
			{func(r *httptest.ResponseRecorder) { writeStoreErr(r, store.ErrNotFound) }, http.StatusNotFound, ""},
			{func(r *httptest.ResponseRecorder) { writeStoreErr(r, context.Canceled) }, statusClientClosedRequest, ""},
			{func(r *httptest.ResponseRecorder) { writeStoreErr(r, errors.New("boom")) }, http.StatusInternalServerError, ""},
		} {
			rec := httptest.NewRecorder()
			tc.fn(rec)
			assertErr(t, rec, tc.want, tc.msg)
		}
	})
}
