package server

import (
	"bytes"
	"context"
	"database/sql"
	"encoding/json"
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
	t.Run("writeErr maps MaxBytesError to 413", func(t *testing.T) {
		rec := httptest.NewRecorder()
		writeErr(rec, http.StatusBadRequest, fmt.Errorf("wrap: %w", &http.MaxBytesError{Limit: 128}))
		if rec.Code != http.StatusRequestEntityTooLarge {
			t.Fatalf("status = %d, want 413", rec.Code)
		}
		var body map[string]string
		if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
			t.Fatalf("unmarshal: %v", err)
		}
		if body["error"] != "request body exceeds 128 bytes limit" {
			t.Fatalf("error = %q", body["error"])
		}
	})

	t.Run("writeErr maps >=500 context.Canceled to 499", func(t *testing.T) {
		rec := httptest.NewRecorder()
		writeErr(rec, http.StatusInternalServerError, fmt.Errorf("db: %w", context.Canceled))
		if rec.Code != statusClientClosedRequest {
			t.Fatalf("status = %d, want %d", rec.Code, statusClientClosedRequest)
		}
		var body map[string]string
		if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
			t.Fatalf("unmarshal: %v", err)
		}
		if body["error"] != "request canceled" {
			t.Fatalf("error = %q, want %q", body["error"], "request canceled")
		}
	})

	t.Run("writeErr maps >=500 context.DeadlineExceeded to 504 and logs timeout", func(t *testing.T) {
		var logBuf bytes.Buffer
		restore := applog.SetOutputForTest(&logBuf)
		defer restore()

		rec := httptest.NewRecorder()
		writeErr(rec, http.StatusInternalServerError, fmt.Errorf("db query: %w", context.DeadlineExceeded))
		if rec.Code != http.StatusGatewayTimeout {
			t.Fatalf("status = %d, want 504", rec.Code)
		}
		var body map[string]string
		if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
			t.Fatalf("unmarshal: %v", err)
		}
		if body["error"] != "request timed out" {
			t.Fatalf("error = %q, want %q", body["error"], "request timed out")
		}
		if !strings.Contains(logBuf.String(), "request.timeout") {
			t.Fatalf("expected timeout log, got: %s", logBuf.String())
		}

		// Custom 504 message without DeadlineExceeded is preserved (if safe).
		recCustom := httptest.NewRecorder()
		writeErr(recCustom, http.StatusGatewayTimeout, errors.New("suggestion provider timed out"))
		if recCustom.Code != http.StatusGatewayTimeout || !strings.Contains(recCustom.Body.String(), "suggestion provider timed out") {
			t.Fatalf("custom 504 got status=%d body=%s", recCustom.Code, recCustom.Body.String())
		}
	})

	t.Run("writeErr keeps 4xx context.Canceled and DeadlineExceeded as 4xx", func(t *testing.T) {
		rec := httptest.NewRecorder()
		writeErr(rec, http.StatusBadRequest, context.Canceled)
		if rec.Code != http.StatusBadRequest {
			t.Fatalf("status = %d, want 400", rec.Code)
		}
		rec408 := httptest.NewRecorder()
		writeErr(rec408, http.StatusRequestTimeout, context.DeadlineExceeded)
		if rec408.Code != http.StatusRequestTimeout {
			t.Fatalf("status = %d, want 408", rec408.Code)
		}
	})

	t.Run("writeErr redacts 5xx host paths, PathError, and SQLite internals while preserving safe messages", func(t *testing.T) {
		var logBuf bytes.Buffer
		restore := applog.SetOutputForTest(&logBuf)
		defer restore()

		sensitiveCases := []struct {
			name   string
			status int
			err    error
			leak   string
			want   string
		}{
			{
				name:   "fs.PathError",
				status: http.StatusInternalServerError,
				err:    fmt.Errorf("load state: %w", &fs.PathError{Op: "open", Path: "/Users/alice/secret/clowder.db", Err: os.ErrPermission}),
				leak:   "/Users/alice",
				want:   "internal server error",
			},
			{
				name:   "os.LinkError",
				status: http.StatusInternalServerError,
				err:    &os.LinkError{Op: "rename", Old: "/var/tmp/a", New: "/var/tmp/b", Err: os.ErrPermission},
				leak:   "/var/tmp",
				want:   "internal server error",
			},
			{
				name:   "unix home path string",
				status: http.StatusInternalServerError,
				err:    errors.New("failed reading /home/bob/.config/secret.json: permission denied"),
				leak:   "/home/bob",
				want:   "internal server error",
			},
			{
				name:   "windows drive path string",
				status: http.StatusInternalServerError,
				err:    errors.New(`failed reading C:\Users\alice\AppData\Local\clowder\db.sqlite`),
				leak:   `C:\Users\alice`,
				want:   "internal server error",
			},
			{
				name:   "windows UNC path string",
				status: http.StatusInternalServerError,
				err:    errors.New(`open \\fileserver\share\secret.txt failed`),
				leak:   `\\fileserver\share`,
				want:   "internal server error",
			},
			{
				name:   "sqlite busy code",
				status: http.StatusInternalServerError,
				err:    errors.New("store update: SQLITE_BUSY (5): database is locked"),
				leak:   "SQLITE_BUSY",
				want:   "internal server error",
			},
			{
				name:   "sql database closed",
				status: http.StatusInternalServerError,
				err:    errors.New("sql: database is closed"),
				leak:   "sql:",
				want:   "internal server error",
			},
			{
				name:   "unix data path string",
				status: http.StatusInternalServerError,
				err:    errors.New("open /data/alice/config.json: permission denied"),
				leak:   "/data/alice",
				want:   "internal server error",
			},
			{
				name:   "unix custom mount path in POSIX op",
				status: http.StatusInternalServerError,
				err:    errors.New("open /srv-custom/secret.json: permission denied"),
				leak:   "/srv-custom",
				want:   "internal server error",
			},
			{
				name:   "windows extended device path string",
				status: http.StatusInternalServerError,
				err:    errors.New(`open \\?\C:\Users\alice\db failed`),
				leak:   `\\?\C:\Users\alice`,
				want:   "internal server error",
			},
			{
				name:   "sqlite logic error string",
				status: http.StatusInternalServerError,
				err:    errors.New(`SQL logic error: near "FROM": syntax error (1)`),
				leak:   "SQL logic error",
				want:   "internal server error",
			},
			{
				name:   "sqlite unable to open database file",
				status: http.StatusInternalServerError,
				err:    errors.New("unable to open database file (14)"),
				leak:   "unable to open database file",
				want:   "internal server error",
			},
			{
				name:   "502 bad gateway with path",
				status: http.StatusBadGateway,
				err:    errors.New("exec /opt/internal/bin/helper failed"),
				leak:   "/opt/internal",
				want:   "bad gateway",
			},
		}

		for _, tc := range sensitiveCases {
			t.Run(tc.name, func(t *testing.T) {
				logBuf.Reset()
				rec := httptest.NewRecorder()
				writeErr(rec, tc.status, tc.err)
				if rec.Code != tc.status {
					t.Fatalf("status = %d, want %d", rec.Code, tc.status)
				}
				var body map[string]string
				if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
					t.Fatalf("unmarshal: %v", err)
				}
				if body["error"] != tc.want {
					t.Fatalf("error = %q, want %q", body["error"], tc.want)
				}
				if strings.Contains(rec.Body.String(), tc.leak) {
					t.Fatalf("response leaked %q: %s", tc.leak, rec.Body.String())
				}
				escapedLeak := strings.ReplaceAll(tc.leak, `\`, `\\`)
				if !strings.Contains(logBuf.String(), "error.redacted") || (!strings.Contains(logBuf.String(), tc.leak) && !strings.Contains(logBuf.String(), escapedLeak)) {
					t.Fatalf("expected full raw error in backend log, got: %s", logBuf.String())
				}
			})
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
		if recSQL.Code != http.StatusInternalServerError || !strings.Contains(recSQL.Body.String(), "internal server error") || strings.Contains(recSQL.Body.String(), "nonexistent_guard_table") {
			t.Fatalf("real sqlite driver error not redacted: status=%d body=%s", recSQL.Code, recSQL.Body.String())
		}

		// Safe 5xx messages (including HTTP URLs and normal user-facing messages) are preserved.
		safeCases := []string{
			"failed to reveal in file manager: reveal boom",
			"downloads directory failure",
			"upstream https://example.com/home/api returned 502",
			"无法定位当前可执行文件路径",
		}
		for _, msg := range safeCases {
			rec := httptest.NewRecorder()
			writeErr(rec, http.StatusInternalServerError, errors.New(msg))
			var body map[string]string
			if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
				t.Fatalf("unmarshal: %v", err)
			}
			if body["error"] != msg {
				t.Fatalf("safe 5xx message altered: got %q, want %q", body["error"], msg)
			}
		}

		// 4xx messages are never redacted by 5xx filter.
		rec400 := httptest.NewRecorder()
		writeErr(rec400, http.StatusBadRequest, errors.New("path /Users/alice/foo is invalid"))
		if !strings.Contains(rec400.Body.String(), "/Users/alice/foo") {
			t.Fatalf("4xx message should not be redacted, got: %s", rec400.Body.String())
		}

		// writeErrWithFields preserves extra fields while applying redaction.
		recExtra := httptest.NewRecorder()
		writeErrWithFields(recExtra, http.StatusInternalServerError, &fs.PathError{Op: "open", Path: "/Users/alice/bin", Err: os.ErrNotExist}, map[string]any{
			"code": "launch_failed",
		})
		var extraBody map[string]string
		if err := json.Unmarshal(recExtra.Body.Bytes(), &extraBody); err != nil {
			t.Fatalf("unmarshal extra: %v", err)
		}
		if extraBody["code"] != "launch_failed" || extraBody["error"] != "internal server error" {
			t.Fatalf("unexpected writeErrWithFields payload: %+v", extraBody)
		}
	})

	t.Run("writeErr handles nil error safely", func(t *testing.T) {
		rec := httptest.NewRecorder()
		writeErr(rec, http.StatusBadGateway, nil)
		if rec.Code != http.StatusBadGateway {
			t.Fatalf("status = %d, want 502", rec.Code)
		}
		var body map[string]string
		if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
			t.Fatalf("unmarshal: %v", err)
		}
		if body["error"] != http.StatusText(http.StatusBadGateway) {
			t.Fatalf("error = %q", body["error"])
		}
	})

	t.Run("writeErrOrNotFound maps wrapped ErrNotFound to 404 and preserves fallback", func(t *testing.T) {
		rec404 := httptest.NewRecorder()
		writeErrOrNotFound(rec404, http.StatusInternalServerError, fmt.Errorf("topic: %w", store.ErrNotFound))
		if rec404.Code != http.StatusNotFound {
			t.Fatalf("status = %d, want 404", rec404.Code)
		}

		rec400 := httptest.NewRecorder()
		writeErrOrNotFound(rec400, http.StatusBadRequest, errors.New("bad input"))
		if rec400.Code != http.StatusBadRequest {
			t.Fatalf("status = %d, want 400", rec400.Code)
		}

		rec499 := httptest.NewRecorder()
		writeErrOrNotFound(rec499, http.StatusInternalServerError, context.Canceled)
		if rec499.Code != statusClientClosedRequest {
			t.Fatalf("status = %d, want %d", rec499.Code, statusClientClosedRequest)
		}
	})

	t.Run("writeErrOrNotFoundMsg preserves custom 404 message", func(t *testing.T) {
		rec := httptest.NewRecorder()
		writeErrOrNotFoundMsg(rec, http.StatusInternalServerError, store.ErrNotFound, "定时任务不存在")
		if rec.Code != http.StatusNotFound {
			t.Fatalf("status = %d, want 404", rec.Code)
		}
		var body map[string]string
		if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
			t.Fatalf("unmarshal: %v", err)
		}
		if body["error"] != "定时任务不存在" {
			t.Fatalf("error = %q, want %q", body["error"], "定时任务不存在")
		}
	})

	t.Run("writeStoreErr maps validation, not-found, canceled, and internal errors", func(t *testing.T) {
		cases := []struct {
			name string
			err  error
			want int
		}{
			{"field too long", store.ErrFieldTooLong, http.StatusBadRequest},
			{"invalid topic status", store.ErrInvalidTopicStatus, http.StatusBadRequest},
			{"not found", store.ErrNotFound, http.StatusNotFound},
			{"canceled", context.Canceled, statusClientClosedRequest},
			{"other", errors.New("boom"), http.StatusInternalServerError},
		}
		for _, tc := range cases {
			rec := httptest.NewRecorder()
			writeStoreErr(rec, tc.err)
			if rec.Code != tc.want {
				t.Fatalf("%s: status = %d, want %d", tc.name, rec.Code, tc.want)
			}
		}
	})

	t.Run("decode helpers enforce optional, strict, trailing data, and body limit", func(t *testing.T) {
		var dst struct {
			Name string `json:"name"`
		}
		reqEmpty := httptest.NewRequest(http.MethodPost, "/", strings.NewReader(""))
		if err := decodeOptionalJSON(reqEmpty, &dst); err != nil {
			t.Fatalf("decodeOptionalJSON empty: %v", err)
		}

		reqUnknown := httptest.NewRequest(http.MethodPost, "/", strings.NewReader(`{"name":"a","extra":1}`))
		if err := decodeStrictJSON(reqUnknown, &dst); err == nil {
			t.Fatalf("decodeStrictJSON expected error on unknown field")
		}

		reqTrailing := httptest.NewRequest(http.MethodPost, "/", strings.NewReader(`{"name":"a"} {"name":"b"}`))
		if err := decodeJSON(reqTrailing, &dst); err == nil {
			t.Fatalf("decodeJSON expected error on trailing data")
		}

		reqTooLarge := httptest.NewRequest(http.MethodPost, "/", strings.NewReader(`{"name":"0123456789"}`))
		err := decodeJSONWithLimit(reqTooLarge, &dst, 8)
		if _, ok := isRequestBodyTooLarge(err); !ok {
			t.Fatalf("decodeJSONWithLimit err = %v, want MaxBytesError", err)
		}
		rec := httptest.NewRecorder()
		writeDecodeErr(rec, err, "fallback")
		if rec.Code != http.StatusRequestEntityTooLarge {
			t.Fatalf("writeDecodeErr status = %d, want 413", rec.Code)
		}
	})
}
