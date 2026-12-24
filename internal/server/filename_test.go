package server

import (
	"bytes"
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"testing"

	"github.com/meow-club/clowder-ai-air/internal/store"
	_ "modernc.org/sqlite"
)

func TestSanitizeCrossPlatformFileNameParity(t *testing.T) {
	t.Parallel()

	cases := []struct {
		raw        string
		wantAttach string
		wantWork   string
	}{
		{raw: "a<b>.txt", wantAttach: "a_b_.txt", wantWork: "a_b_.txt"},
		{raw: "evil.html:stream", wantAttach: "evil.html_stream", wantWork: "evil.html_stream"},
		{raw: `a:b|c?d*e"f.txt`, wantAttach: "a_b_c_d_e_f.txt", wantWork: "a_b_c_d_e_f.txt"},
		{raw: "log 12:30:00.txt", wantAttach: "log 12_30_00.txt", wantWork: "log 12_30_00.txt"},
		{raw: "CON.txt", wantAttach: "_CON.txt", wantWork: "_CON.txt"},
		{raw: "con.tar.gz", wantAttach: "_con.tar.gz", wantWork: "_con.tar.gz"},
		{raw: "NUL", wantAttach: "_NUL", wantWork: "_NUL"},
		{raw: "PRN.md", wantAttach: "_PRN.md", wantWork: "_PRN.md"},
		{raw: "AUX", wantAttach: "_AUX", wantWork: "_AUX"},
		{raw: "CONIN$.txt", wantAttach: "_CONIN$.txt", wantWork: "_CONIN$.txt"},
		{raw: "CONOUT$", wantAttach: "_CONOUT$", wantWork: "_CONOUT$"},
		{raw: "COM1.log", wantAttach: "_COM1.log", wantWork: "_COM1.log"},
		{raw: "lpt9", wantAttach: "_lpt9", wantWork: "_lpt9"},
		{raw: "CON .txt", wantAttach: "_CON .txt", wantWork: "_CON .txt"},
		{raw: "foo. ", wantAttach: "foo", wantWork: "foo"},
		{raw: "foo...   ", wantAttach: "foo", wantWork: "foo"},
		{raw: ".hidden.txt", wantAttach: "hidden.txt", wantWork: "hidden.txt"},
		{raw: "...", wantAttach: "attachment", wantWork: "work.bin"},
		{raw: " . . ", wantAttach: "attachment", wantWork: "work.bin"},
		{raw: "", wantAttach: "attachment", wantWork: "work.bin"},
		{raw: "/", wantAttach: "attachment", wantWork: "work.bin"},
		{raw: `\`, wantAttach: "attachment", wantWork: "work.bin"},
		{raw: "\x00\r\n", wantAttach: "attachment", wantWork: "work.bin"},
		{raw: `C:\Users\alice\a<b>.txt`, wantAttach: "a_b_.txt", wantWork: "a_b_.txt"},
		{raw: "../../CON.txt", wantAttach: "_CON.txt", wantWork: "_CON.txt"},
		{raw: "C:evil.txt", wantAttach: "C_evil.txt", wantWork: "C_evil.txt"},
		{raw: "foo\x00bar\n.txt", wantAttach: "foobar.txt", wantWork: "foobar.txt"},
		{raw: "截图-首页.png", wantAttach: "截图-首页.png", wantWork: "截图-首页.png"},
		{raw: "board (1).html", wantAttach: "board (1).html", wantWork: "board (1).html"},
		{raw: "archive.tar.gz", wantAttach: "archive.tar.gz", wantWork: "archive.tar.gz"},
	}

	for _, tc := range cases {
		gotAttach := sanitizeAttachmentName(tc.raw)
		if gotAttach != tc.wantAttach {
			t.Errorf("sanitizeAttachmentName(%q) = %q, want %q", tc.raw, gotAttach, tc.wantAttach)
		}
		if err := validateWorkDownloadFileName(gotAttach); err != nil {
			t.Errorf("sanitizeAttachmentName(%q) -> %q failed validation: %v", tc.raw, gotAttach, err)
		}

		gotWork := sanitizeWorkFileName(tc.raw)
		if gotWork != tc.wantWork {
			t.Errorf("sanitizeWorkFileName(%q) = %q, want %q", tc.raw, gotWork, tc.wantWork)
		}
		if err := validateWorkDownloadFileName(gotWork); err != nil {
			t.Errorf("sanitizeWorkFileName(%q) -> %q failed validation: %v", tc.raw, gotWork, err)
		}
	}

	// Long filenames and truncation edge cases must never produce trailing dots/spaces or reserved names.
	longInputs := []string{
		strings.Repeat("a", 115) + " . . .txt",
		strings.Repeat("猫", 200) + ".md",
		"CON." + strings.Repeat("a", 200),
		strings.Repeat("x", 119) + "   " + strings.Repeat("y", 50),
	}
	for _, raw := range longInputs {
		for _, out := range []string{sanitizeAttachmentName(raw), sanitizeWorkFileName(raw)} {
			if err := validateWorkDownloadFileName(out); err != nil {
				t.Errorf("sanitized long name %q -> %q failed validation: %v", raw, out, err)
			}
		}
	}
}

func TestAttachmentUploadCrossPlatformNamesAndRoundTrip(t *testing.T) {
	t.Parallel()
	srv, st, _, _, _ := newAttachmentTestServer(t)
	h := srv.Handler()
	tp, err := st.CreateTopic(context.Background(), store.Topic{Title: "cross-platform"}, nil)
	if err != nil {
		t.Fatalf("create topic: %v", err)
	}

	cases := []struct {
		rawName string
		payload []byte
	}{
		{rawName: "a<b>.txt", payload: []byte("angle-brackets-body")},
		{rawName: "evil.html:stream", payload: []byte("test")},
		{rawName: "CON.txt", payload: []byte("reserved-con-ext")},
		{rawName: "NUL", payload: []byte("reserved-nul-bare")},
		{rawName: "foo. ", payload: []byte("trailing-dot-space")},
		{rawName: `C:\Users\alice\report:v1?.txt`, payload: []byte("windows-path-chars")},
	}

	for _, tc := range cases {
		t.Run(tc.rawName, func(t *testing.T) {
			rec := uploadMultipartFile(t, h, tp.ID, tc.rawName, tc.payload)
			if rec.Code != http.StatusCreated {
				t.Fatalf("upload %q status=%d body=%s", tc.rawName, rec.Code, rec.Body.String())
			}
			var att store.Attachment
			if err := json.Unmarshal(rec.Body.Bytes(), &att); err != nil {
				t.Fatalf("decode attachment: %v", err)
			}
			if err := validateWorkDownloadFileName(att.Name); err != nil {
				t.Fatalf("uploaded attachment name %q failed validation: %v", att.Name, err)
			}
			if strings.ContainsAny(att.Name, `<>:"|?*/\`) {
				t.Fatalf("uploaded attachment name %q still contains unsafe chars", att.Name)
			}
			if att.Size != int64(len(tc.payload)) {
				t.Fatalf("attachment size=%d want %d (name=%q)", att.Size, len(tc.payload), att.Name)
			}
			if filepath.Base(att.Path) != att.ID+"__"+att.Name {
				t.Fatalf("disk basename %q does not match metadata name %q", filepath.Base(att.Path), att.Name)
			}

			getRec := httptest.NewRecorder()
			h.ServeHTTP(getRec, httptest.NewRequest(http.MethodGet, att.URL, nil))
			if getRec.Code != http.StatusOK {
				t.Fatalf("GET %s status=%d body=%s", att.URL, getRec.Code, getRec.Body.String())
			}
			if !bytes.Equal(getRec.Body.Bytes(), tc.payload) {
				t.Fatalf("downloaded bytes=%q want %q", getRec.Body.Bytes(), tc.payload)
			}
		})
	}
}

func TestWorkPublishCrossPlatformNamesDownloadAndRoundTrip(t *testing.T) {
	t.Parallel()
	env := newWorkDownloadTestEnv(t)

	cases := []struct {
		slug    string
		rawName string
		payload []byte
	}{
		{slug: "bad-angle", rawName: "a<b>.txt", payload: []byte("work-angle")},
		{slug: "bad-ads", rawName: "evil.html:stream", payload: []byte("work-ads-data")},
		{slug: "bad-con", rawName: "CON.txt", payload: []byte("work-con")},
		{slug: "bad-nul", rawName: "NUL", payload: []byte("work-nul")},
		{slug: "bad-trail", rawName: "foo. ", payload: []byte("work-trail")},
	}

	for _, tc := range cases {
		t.Run(tc.rawName, func(t *testing.T) {
			work, ver := publishWorkForDownloadTest(t, env.ts.URL, tc.slug, tc.rawName, tc.payload)
			if err := validateWorkDownloadFileName(ver.FileName); err != nil {
				t.Fatalf("published work filename %q failed validation: %v", ver.FileName, err)
			}
			if ver.SizeBytes != int64(len(tc.payload)) {
				t.Fatalf("version size=%d want %d", ver.SizeBytes, len(tc.payload))
			}

			rawResp, err := http.Get(env.ts.URL + "/api/v1/works/" + work.ID + "/versions/1/raw")
			if err != nil {
				t.Fatalf("GET raw: %v", err)
			}
			rawBody, _ := io.ReadAll(rawResp.Body)
			_ = rawResp.Body.Close()
			if rawResp.StatusCode != http.StatusOK || !bytes.Equal(rawBody, tc.payload) {
				t.Fatalf("raw status=%d body=%q want %q", rawResp.StatusCode, rawBody, tc.payload)
			}

			dlRec := doLocalRequest(t, env.handler, http.MethodPost,
				"/api/v1/works/"+work.ID+"/versions/1/download", "", nil)
			savedPath, _ := decodeWorkDownloadResponse(t, dlRec)
			gotBytes, err := os.ReadFile(savedPath)
			if err != nil {
				t.Fatalf("read downloaded work file: %v", err)
			}
			if !bytes.Equal(gotBytes, tc.payload) {
				t.Fatalf("downloaded work bytes=%q want %q", gotBytes, tc.payload)
			}
		})
	}
}

func assertJSONErrorNoPathLeak(t *testing.T, label string, raw []byte, forbidden ...string) {
	t.Helper()
	var errBody struct {
		Error string `json:"error"`
	}
	if err := json.Unmarshal(raw, &errBody); err != nil {
		t.Fatalf("%s: decode JSON error body: %v raw=%s", label, err, string(raw))
	}
	rawStr := string(raw)
	for _, p := range forbidden {
		if strings.Contains(errBody.Error, p) || strings.Contains(rawStr, p) {
			t.Fatalf("%s leaked host path %q: %s", label, p, rawStr)
		}
	}
}

func TestUploadAndPublishErrorsDoNotLeakHostPaths(t *testing.T) {
	t.Parallel()

	// 1. Attachment upload directory creation failure must not echo host paths.
	srv, _, eng, _, dbPath := newAttachmentTestServer(t)
	h := srv.Handler()
	stagingDir, err := eng.StagingAttachmentsDir()
	if err != nil {
		t.Fatalf("staging dir: %v", err)
	}
	if err := os.MkdirAll(filepath.Dir(stagingDir), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(stagingDir, []byte("blocker"), 0o600); err != nil {
		t.Fatal(err)
	}
	rec := uploadMultipartFile(t, h, "", "plain.txt", []byte("hello"))
	if rec.Code != http.StatusInternalServerError {
		t.Fatalf("expected 500 when staging dir blocked, got %d body=%s", rec.Code, rec.Body.String())
	}
	hostRoot := filepath.Dir(dbPath)
	assertJSONErrorNoPathLeak(t, "attachment upload error", rec.Body.Bytes(), hostRoot, stagingDir)

	// 2. Direct writeUploadedAttachmentFile failure must not echo targetDir path.
	blockerFile := filepath.Join(t.TempDir(), "not-a-dir")
	if err := os.WriteFile(blockerFile, []byte("x"), 0o600); err != nil {
		t.Fatal(err)
	}
	_, _, _, status, writeErr := writeUploadedAttachmentFile(blockerFile, "plain.txt", "text/plain", strings.NewReader("data"))
	if writeErr == nil || status != http.StatusInternalServerError {
		t.Fatalf("expected 500 write error, got status=%d err=%v", status, writeErr)
	}
	if strings.Contains(writeErr.Error(), blockerFile) {
		t.Fatalf("writeUploadedAttachmentFile leaked host path: %v", writeErr)
	}

	// 3. Invalid filename OS error maps to 400 without path echo.
	badNameStatus, badNameErr := sanitizeStorageWriteError(&os.PathError{
		Op: "open", Path: filepath.Join(hostRoot, "secret"), Err: syscall.EINVAL,
	}, "fallback")
	if badNameStatus != http.StatusBadRequest || badNameErr == nil || strings.Contains(badNameErr.Error(), hostRoot) {
		t.Fatalf("expected sanitized 400, got status=%d err=%v", badNameStatus, badNameErr)
	}

	// 4. Work publish stage failure must not echo worksRoot path.
	worksRoot, err := eng.WorksRootDir()
	if err != nil {
		t.Fatalf("works root: %v", err)
	}
	if err := os.WriteFile(worksRoot, []byte("blocker"), 0o600); err != nil {
		t.Fatal(err)
	}
	ts := httptest.NewServer(h)
	defer ts.Close()
	resp := uploadMultipartWork(t, ts.URL, map[string]string{"slug": "blocked-root", "silent": "1"}, "plain.txt", []byte("hi"))
	body, _ := io.ReadAll(resp.Body)
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusInternalServerError {
		t.Fatalf("expected 500 when worksRoot blocked, got %d body=%s", resp.StatusCode, string(body))
	}
	assertJSONErrorNoPathLeak(t, "work publish error", body, hostRoot, worksRoot)
}

func TestWorkPublishFailureCleansUpEmptyDirsAndPreservesHistory(t *testing.T) {
	t.Parallel()
	srv, _, eng, _, dbPath := newAttachmentTestServer(t)
	worksRoot, err := eng.WorksRootDir()
	if err != nil {
		t.Fatalf("works root: %v", err)
	}
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	// 1. Rename failure on brand-new work (v1): returns sanitized error and leaves no empty wk_<id>/v1/ or temp files.
	srv.osHooks.workSnapshotRename = func(oldPath, newPath string) error {
		return &os.LinkError{Op: "rename", Old: oldPath, New: newPath, Err: syscall.EINVAL}
	}
	resp := uploadMultipartWork(t, ts.URL, map[string]string{"slug": "fail-v1", "silent": "1"}, "report.txt", []byte("v1"))
	body, _ := io.ReadAll(resp.Body)
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusBadRequest {
		t.Fatalf("expected 400 on EINVAL rename failure, got %d body=%s", resp.StatusCode, string(body))
	}
	assertJSONErrorNoPathLeak(t, "rename error", body, worksRoot, filepath.Dir(dbPath))
	entries, err := os.ReadDir(worksRoot)
	if err != nil {
		t.Fatalf("readdir worksRoot: %v", err)
	}
	if len(entries) != 0 {
		t.Fatalf("expected worksRoot empty after failed v1 publish, found %v", entries)
	}

	// 2. Publish healthy v1, then inject rename failure on v2: empty v2/ is cleaned up while v1/ stays intact.
	srv.osHooks.workSnapshotRename = nil
	work, _ := publishWorkForDownloadTest(t, ts.URL, "keep-history", "report.txt", []byte("v1-good"))
	v1File := filepath.Join(worksRoot, work.ID, "v1", "report.txt")
	if got, err := os.ReadFile(v1File); err != nil || string(got) != "v1-good" {
		t.Fatalf("expected v1 file intact: %q err=%v", string(got), err)
	}

	srv.osHooks.workSnapshotRename = func(oldPath, newPath string) error {
		return &os.LinkError{Op: "rename", Old: oldPath, New: newPath, Err: errors.New("simulated io failure")}
	}
	respV2 := uploadMultipartWork(t, ts.URL, map[string]string{"slug": "keep-history", "silent": "1"}, "report-v2.txt", []byte("v2-bad"))
	bodyV2, _ := io.ReadAll(respV2.Body)
	_ = respV2.Body.Close()
	if respV2.StatusCode != http.StatusInternalServerError {
		t.Fatalf("expected 500 on v2 io failure, got %d body=%s", respV2.StatusCode, string(bodyV2))
	}
	assertJSONErrorNoPathLeak(t, "v2 rename error", bodyV2, worksRoot)
	if _, err := os.Stat(filepath.Join(worksRoot, work.ID, "v2")); !os.IsNotExist(err) {
		t.Fatalf("expected failed v2 dir removed, stat err=%v", err)
	}
	if got, err := os.ReadFile(v1File); err != nil || string(got) != "v1-good" {
		t.Fatalf("expected v1 history preserved after v2 failure: %q err=%v", string(got), err)
	}

	// 3. DB insert failure after snapshot file move: cleans up moved file + empty dirs for both new work and v2.
	srv.osHooks.workSnapshotRename = nil
	rawDB, err := sql.Open("sqlite", dbPath)
	if err != nil {
		t.Fatalf("open raw sqlite: %v", err)
	}
	defer rawDB.Close()
	if _, err := rawDB.Exec(`CREATE TRIGGER fail_work_version_insert BEFORE INSERT ON work_versions BEGIN SELECT RAISE(ABORT, 'injected db failure'); END;`); err != nil {
		t.Fatalf("create trigger: %v", err)
	}

	respDBNew := uploadMultipartWork(t, ts.URL, map[string]string{"slug": "db-fail-new", "silent": "1"}, "new.txt", []byte("new-data"))
	_ = respDBNew.Body.Close()
	if respDBNew.StatusCode != http.StatusInternalServerError {
		t.Fatalf("expected 500 on db failure for new work, got %d", respDBNew.StatusCode)
	}
	rootEntries, err := os.ReadDir(worksRoot)
	if err != nil {
		t.Fatalf("readdir worksRoot: %v", err)
	}
	if len(rootEntries) != 1 || rootEntries[0].Name() != work.ID {
		t.Fatalf("expected only %s in worksRoot after db-failed new publish, got %v", work.ID, rootEntries)
	}

	respDBV2 := uploadMultipartWork(t, ts.URL, map[string]string{"slug": "keep-history", "silent": "1"}, "v2.txt", []byte("v2-data"))
	_ = respDBV2.Body.Close()
	if respDBV2.StatusCode != http.StatusInternalServerError {
		t.Fatalf("expected 500 on db failure for v2, got %d", respDBV2.StatusCode)
	}
	if _, err := os.Stat(filepath.Join(worksRoot, work.ID, "v2")); !os.IsNotExist(err) {
		t.Fatalf("expected db-failed v2 dir removed, stat err=%v", err)
	}
	if got, err := os.ReadFile(v1File); err != nil || string(got) != "v1-good" {
		t.Fatalf("expected v1 history preserved after db-failed v2: %q err=%v", string(got), err)
	}
}
