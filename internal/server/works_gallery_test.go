package server

import (
	"archive/zip"
	"bytes"
	"context"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/meow-club/clowder-ai-air/internal/store"
)

func pngBytes(tag string) []byte { return append([]byte("\x89PNG\r\n\x1a\n"), []byte(tag)...) }
func gifBytes(tag string) []byte { return append([]byte("GIF89a"), []byte(tag)...) }
func jpgBytes(tag string) []byte { return append([]byte{0xFF, 0xD8, 0xFF}, []byte(tag)...) }
func webpBytes(tag string) []byte {
	return append([]byte("RIFF\x00\x00\x00\x00WEBP"), []byte(tag)...)
}

func galleryThree() []multipartFile {
	return []multipartFile{
		{name: "cover.png", data: pngBytes("cover-1")},
		{name: "anim.gif", data: gifBytes("anim-2")},
		{name: "photo.webp", data: webpBytes("photo-3")},
	}
}

func postGallery(t testing.TB, h http.Handler, fields map[string]string, files []multipartFile) *httptest.ResponseRecorder {
	t.Helper()
	return postMultipart(t, h, "/api/v1/works?gallery=1", fields, files)
}

func TestWorksGalleryPublishListRawItemsAndZip(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	srv, st, eng, dbPath := newTestServer(t)
	eng.SetCLIEnv("http://127.0.0.1:3030", "clowder", dbPath)
	h := srv.Handler()
	worksRoot, err := eng.WorksRootDir()
	if err != nil {
		t.Fatal(err)
	}
	topic, err := st.CreateTopic(ctx, store.Topic{Title: "图集卡片"}, nil)
	if err != nil {
		t.Fatal(err)
	}

	rec := postGallery(t, h, map[string]string{
		"slug": "xianxian-emoji", "title": "布偶猫宪宪表情包", "note": "19 张整理", "topicId": topic.ID,
	}, galleryThree())
	if rec.Code != http.StatusCreated {
		t.Fatalf("gallery publish status=%d body=%s", rec.Code, rec.Body.String())
	}
	var pub workPublication
	mustDecodeJSON(t, rec.Body.Bytes(), &pub)
	wantSize := int64(len(pngBytes("cover-1")) + len(gifBytes("anim-2")) + len(webpBytes("photo-3")))
	if pub.Work.Kind != store.WorkKindImage || pub.Work.Latest == nil || pub.Work.Latest.ItemCount != 3 || len(pub.Work.Latest.Items) != 3 ||
		pub.Version.ItemCount != 3 || len(pub.Version.Items) != 3 ||
		pub.Version.FileName != "cover.png" || pub.Version.MimeType != "image/png" || pub.Version.SizeBytes != wantSize {
		t.Fatalf("gallery metadata mismatch: %+v", pub)
	}
	gotItems := pub.Work.Latest.Items
	if gotItems[0].Name != "cover.png" || gotItems[1].Name != "anim.gif" || gotItems[2].Name != "photo.webp" ||
		gotItems[1].Mime != "image/gif" || gotItems[2].Mime != "image/webp" {
		t.Fatalf("gallery member order/metadata mismatch: %+v", gotItems)
	}
	// Attached topic message work card carries itemCount=3.
	if msgs, err := st.ListMessages(ctx, topic.ID, 0); err != nil || len(msgs) != 1 || len(msgs[0].WorkRefs) != 1 || msgs[0].WorkRefs[0].ItemCount != 3 {
		t.Fatalf("expected message WorkCardRef.itemCount=3, got %+v err=%v", msgs, err)
	}

	// ListWorks projects itemCount without items array; GetWork returns full ordered items.
	var listPayload struct {
		Works []store.Work `json:"works"`
	}
	getJSON(t, h, "/api/v1/works?kind=image", &listPayload)
	if len(listPayload.Works) != 1 || listPayload.Works[0].Latest == nil || listPayload.Works[0].Latest.ItemCount != 3 || len(listPayload.Works[0].Latest.Items) != 0 {
		t.Fatalf("list projection mismatch: %+v", listPayload.Works)
	}
	var detail store.Work
	getJSON(t, h, "/api/v1/works/"+pub.Work.ID, &detail)
	if detail.Latest == nil || len(detail.Latest.Items) != 3 || detail.Latest.ItemCount != 3 {
		t.Fatalf("detail items mismatch: %+v", detail.Latest)
	}

	rawURL := pub.Work.Latest.RawURL
	// Default /raw serves cover; ?item=2 serves gif; ?item=3&download=1 serves attachment with strict CSP.
	coverRec := doJSON(t, h, http.MethodGet, rawURL, nil, http.StatusOK, nil)
	if !bytes.Equal(coverRec.Body.Bytes(), pngBytes("cover-1")) ||
		coverRec.Header().Get("Content-Type") != "image/png" ||
		coverRec.Header().Get("Content-Security-Policy") != attachmentImageSandboxCSP ||
		coverRec.Header().Get("X-Content-Type-Options") != "nosniff" {
		t.Fatalf("cover raw mismatch: hdr=%+v", coverRec.Header())
	}
	item2Rec := doJSON(t, h, http.MethodGet, rawURL+"?item=2", nil, http.StatusOK, nil)
	if !bytes.Equal(item2Rec.Body.Bytes(), gifBytes("anim-2")) ||
		item2Rec.Header().Get("Content-Type") != "image/gif" ||
		item2Rec.Header().Get("Content-Security-Policy") != attachmentImageSandboxCSP {
		t.Fatalf("item=2 raw mismatch: hdr=%+v", item2Rec.Header())
	}
	item3Rec := doJSON(t, h, http.MethodGet, rawURL+"?item=3&download=1", nil, http.StatusOK, nil)
	if !bytes.Equal(item3Rec.Body.Bytes(), webpBytes("photo-3")) ||
		!strings.HasPrefix(item3Rec.Header().Get("Content-Disposition"), "attachment") ||
		!strings.Contains(item3Rec.Header().Get("Content-Disposition"), "photo.webp") ||
		item3Rec.Header().Get("Content-Security-Policy") != attachmentSandboxCSP {
		t.Fatalf("item=3 download mismatch: hdr=%+v", item3Rec.Header())
	}

	// Bad indexes and traversal attempts return 400.
	for _, q := range []string{"?item=0", "?item=4", "?item=-1", "?item=..%2F..%2Fclowder.db", "?item=1&bundle=zip"} {
		doJSON(t, h, http.MethodGet, rawURL+q, nil, http.StatusBadRequest, nil)
	}

	// bundle=zip streams all members in publish order with Store method.
	zipRec := doJSON(t, h, http.MethodGet, rawURL+"?download=1&bundle=zip", nil, http.StatusOK, nil)
	if zipRec.Header().Get("Content-Type") != "application/zip" ||
		zipRec.Header().Get("Content-Security-Policy") != attachmentSandboxCSP ||
		!strings.HasPrefix(zipRec.Header().Get("Content-Disposition"), "attachment") ||
		!strings.Contains(zipRec.Header().Get("Content-Disposition"), ".zip") {
		t.Fatalf("zip headers mismatch: %+v", zipRec.Header())
	}
	zr, err := zip.NewReader(bytes.NewReader(zipRec.Body.Bytes()), int64(zipRec.Body.Len()))
	if err != nil || len(zr.File) != 3 {
		t.Fatalf("zip parse: err=%v entries=%d", err, len(zr.File))
	}
	wantNames := []string{"001-cover.png", "002-anim.gif", "003-photo.webp"}
	wantBodies := [][]byte{pngBytes("cover-1"), gifBytes("anim-2"), webpBytes("photo-3")}
	for i, f := range zr.File {
		if f.Name != wantNames[i] || f.Method != zip.Store {
			t.Fatalf("zip entry[%d]=%q method=%d", i, f.Name, f.Method)
		}
		rc, err := f.Open()
		if err != nil {
			t.Fatal(err)
		}
		body, err := io.ReadAll(rc)
		_ = rc.Close()
		if err != nil || !bytes.Equal(body, wantBodies[i]) {
			t.Fatalf("zip entry[%d] bytes mismatch: err=%v", i, err)
		}
	}

	entries, err := os.ReadDir(worksRoot)
	if err != nil {
		t.Fatal(err)
	}
	for _, e := range entries {
		if strings.HasPrefix(e.Name(), ".upload-") {
			t.Fatalf("staging temp file left behind: %s", e.Name())
		}
	}
	verDir := filepath.Join(worksRoot, pub.Work.ID, "v1")
	for _, name := range wantNames {
		if _, err := os.Stat(filepath.Join(verDir, name)); err != nil {
			t.Fatalf("expected snapshot file %s: %v", name, err)
		}
	}
}

func TestWorksGalleryPublishRejectsBadMembersAndLimits(t *testing.T) {
	t.Parallel()
	srv, _, eng, dbPath := newTestServer(t)
	eng.SetCLIEnv("http://127.0.0.1:3030", "clowder", dbPath)
	h := srv.Handler()
	worksRoot, _ := eng.WorksRootDir()

	many := make([]multipartFile, maxWorkGalleryItems+1)
	for i := range many {
		many[i] = multipartFile{name: "a.png", data: pngBytes("a")}
	}
	big := append(pngBytes("big"), bytes.Repeat([]byte{0xAB}, maxWorkFileBytes+1)...)
	half := append(pngBytes("half"), bytes.Repeat([]byte{0xCD}, maxWorkFileBytes-len(pngBytes("half")))...)

	for _, tc := range []struct {
		name  string
		files []multipartFile
		want  int
	}{
		{"too_few", []multipartFile{{name: "a.png", data: pngBytes("a")}}, http.StatusBadRequest},
		{"too_many", many, http.StatusBadRequest},
		{"svg", []multipartFile{{name: "evil.svg", data: []byte(`<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"/>`)}, {name: "ok.png", data: pngBytes("ok")}}, http.StatusBadRequest},
		{"html", []multipartFile{{name: "page.html", data: []byte("<!doctype html><html><script>alert(1)</script></html>")}, {name: "ok.png", data: pngBytes("ok")}}, http.StatusBadRequest},
		{"pdf", []multipartFile{{name: "doc.pdf", data: []byte("%PDF-1.4")}, {name: "ok.png", data: pngBytes("ok")}}, http.StatusBadRequest},
		{"fake_png", []multipartFile{{name: "fake.png", data: jpgBytes("actually-jpeg")}, {name: "ok.png", data: pngBytes("ok")}}, http.StatusBadRequest},
		{"mid_bad_gif", []multipartFile{{name: "ok.png", data: pngBytes("ok")}, {name: "bad.gif", data: []byte("not-a-gif")}}, http.StatusBadRequest},
		{"oversize_member", []multipartFile{{name: "big.png", data: big}, {name: "ok.png", data: pngBytes("ok")}}, http.StatusRequestEntityTooLarge},
		{"oversize_total", []multipartFile{{name: "p1.png", data: half}, {name: "p2.png", data: half}, {name: "p3.png", data: pngBytes("extra")}}, http.StatusRequestEntityTooLarge},
	} {
		if rec := postGallery(t, h, map[string]string{"slug": tc.name}, tc.files); rec.Code != tc.want {
			t.Fatalf("%s: status=%d want %d body=%s", tc.name, rec.Code, tc.want, rec.Body.String())
		}
	}

	entries, err := os.ReadDir(worksRoot)
	if err != nil && !os.IsNotExist(err) {
		t.Fatalf("read worksRoot: %v", err)
	}
	for _, e := range entries {
		if strings.HasPrefix(e.Name(), ".upload-") || strings.HasPrefix(e.Name(), "wk_") {
			t.Fatalf("failed gallery publish left artifact %s", e.Name())
		}
	}
}

func TestWorksGalleryVersionConversionAndPerVersionSecurity(t *testing.T) {
	t.Parallel()
	srv, _, eng, dbPath := newTestServer(t)
	eng.SetCLIEnv("http://127.0.0.1:3030", "clowder", dbPath)
	h := srv.Handler()

	// v1: single image
	pub1 := publishWorkHTTP(t, h, map[string]string{"slug": "convert-me", "title": "单图"}, "one.png", pngBytes("single-v1"))
	if pub1.Version.ItemCount != 0 || len(pub1.Version.Items) != 0 {
		t.Fatalf("single-file version must not carry gallery items: %+v", pub1.Version)
	}

	// v2: 3-image gallery
	rec2 := postGallery(t, h, map[string]string{"slug": "convert-me", "title": "单图转图集", "silent": "1"}, galleryThree())
	if rec2.Code != http.StatusCreated {
		t.Fatalf("v2 gallery status=%d body=%s", rec2.Code, rec2.Body.String())
	}
	var pub2 workPublication
	mustDecodeJSON(t, rec2.Body.Bytes(), &pub2)
	byVer := map[int]store.WorkVersion{}
	for _, v := range pub2.Work.Versions {
		byVer[v.Version] = v
	}
	if pub2.Work.ID != pub1.Work.ID || pub2.Work.LatestVersion != 2 || byVer[2].ItemCount != 3 || byVer[1].ItemCount != 0 {
		t.Fatalf("unexpected v2 conversion: %+v", pub2.Work)
	}

	v1Raw := byVer[1].RawURL
	r := doJSON(t, h, http.MethodGet, v1Raw, nil, http.StatusOK, nil)
	if !bytes.Equal(r.Body.Bytes(), pngBytes("single-v1")) || r.Header().Get("Content-Security-Policy") != attachmentImageSandboxCSP {
		t.Fatalf("v1 raw/CSP mismatch: csp=%q", r.Header().Get("Content-Security-Policy"))
	}
	if r1 := doJSON(t, h, http.MethodGet, v1Raw+"?item=1", nil, http.StatusOK, nil); !bytes.Equal(r1.Body.Bytes(), pngBytes("single-v1")) {
		t.Fatalf("v1 item=1 mismatch")
	}
	doJSON(t, h, http.MethodGet, v1Raw+"?item=2", nil, http.StatusBadRequest, nil)

	// v3: back to single file; v2 gallery stays reachable.
	pub3 := publishWorkHTTP(t, h, map[string]string{"slug": "convert-me", "title": "回到单图", "silent": "1"}, "last.png", pngBytes("single-v3"))
	if pub3.Work.LatestVersion != 3 || pub3.Work.Latest.ItemCount != 0 || len(pub3.Work.Versions) != 3 {
		t.Fatalf("v3 projection mismatch: %+v", pub3.Work)
	}
	if r2 := doJSON(t, h, http.MethodGet, byVer[2].RawURL+"?item=2", nil, http.StatusOK, nil); !bytes.Equal(r2.Body.Bytes(), gifBytes("anim-2")) {
		t.Fatalf("v2 gallery item=2 after v3 mismatch")
	}
}

func TestWorksGalleryZipRejectsTruncatedAndMissingMembers(t *testing.T) {
	t.Parallel()
	srv, _, eng, dbPath := newTestServer(t)
	eng.SetCLIEnv("http://127.0.0.1:3030", "clowder", dbPath)
	h := srv.Handler()
	worksRoot, err := eng.WorksRootDir()
	if err != nil {
		t.Fatal(err)
	}

	rec := postGallery(t, h, map[string]string{"slug": "zip-integrity", "silent": "1"}, galleryThree())
	if rec.Code != http.StatusCreated {
		t.Fatalf("publish status=%d body=%s", rec.Code, rec.Body.String())
	}
	var pub workPublication
	mustDecodeJSON(t, rec.Body.Bytes(), &pub)
	zipURL := pub.Work.Latest.RawURL + "?download=1&bundle=zip"

	// 1. Truncated member -> non-200 JSON, never a valid ZIP.
	member2 := filepath.Join(worksRoot, pub.Work.ID, "v1", "002-anim.gif")
	if err := os.Truncate(member2, 0); err != nil {
		t.Fatal(err)
	}
	truncRec := doReq(t, h, http.MethodGet, zipURL, nil)
	if truncRec.Code == http.StatusOK || !strings.HasPrefix(truncRec.Header().Get("Content-Type"), "application/json") {
		t.Fatalf("truncated member zip: status=%d ct=%q", truncRec.Code, truncRec.Header().Get("Content-Type"))
	}
	if _, zipErr := zip.NewReader(bytes.NewReader(truncRec.Body.Bytes()), int64(truncRec.Body.Len())); zipErr == nil {
		t.Fatal("truncated member parsed as valid ZIP")
	}

	// 2. Missing member -> 404 JSON.
	if err := os.WriteFile(member2, gifBytes("anim-2"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Remove(filepath.Join(worksRoot, pub.Work.ID, "v1", "003-photo.webp")); err != nil {
		t.Fatal(err)
	}
	missRec := doJSON(t, h, http.MethodGet, zipURL, nil, http.StatusNotFound, nil)
	if !strings.HasPrefix(missRec.Header().Get("Content-Type"), "application/json") {
		t.Fatalf("missing member ct=%q want json", missRec.Header().Get("Content-Type"))
	}
}

func TestWorksGalleryRollbackAndRecovery(t *testing.T) {
	t.Parallel()
	ctx := context.Background()

	t.Run("mid_rename_failure_rolls_back_and_retries_cleanly", func(t *testing.T) {
		t.Parallel()
		srv, st, eng, dbPath := newTestServer(t)
		eng.SetCLIEnv("http://127.0.0.1:3030", "clowder", dbPath)
		h := srv.Handler()
		worksRoot, _ := eng.WorksRootDir()

		renameCalls := 0
		srv.osHooks.workSnapshotRename = func(oldPath, newPath string) error {
			renameCalls++
			if renameCalls == 2 {
				return os.ErrPermission
			}
			return os.Rename(oldPath, newPath)
		}
		if rec := postGallery(t, h, map[string]string{"slug": "rollback-me", "title": "回滚测试"}, galleryThree()); rec.Code == http.StatusCreated {
			t.Fatal("expected rename failure to fail publish")
		}
		if _, err := st.GetWork(ctx, "rollback-me"); err == nil {
			t.Fatal("failed gallery publish committed work record")
		}
		entries, err := os.ReadDir(worksRoot)
		if err != nil && !os.IsNotExist(err) {
			t.Fatalf("read worksRoot: %v", err)
		}
		if len(entries) != 0 {
			t.Fatalf("failed gallery publish left artifacts: %v", entries)
		}
		srv.osHooks.workSnapshotRename = nil
		if rec := postGallery(t, h, map[string]string{"slug": "rollback-me", "title": "回滚测试"}, galleryThree()); rec.Code != http.StatusCreated {
			t.Fatalf("clean retry failed: %d %s", rec.Code, rec.Body.String())
		}
	})

	t.Run("preexisting_version_dir_survives_failed_publish", func(t *testing.T) {
		t.Parallel()
		srv, st, eng, dbPath := newTestServer(t)
		eng.SetCLIEnv("http://127.0.0.1:3030", "clowder", dbPath)
		h := srv.Handler()
		worksRoot, _ := eng.WorksRootDir()
		topic, err := st.CreateTopic(ctx, store.Topic{Title: "既有版本"}, nil)
		if err != nil {
			t.Fatal(err)
		}

		first := postGallery(t, h, map[string]string{"slug": "preexisting-v2", "title": "首版", "topicId": topic.ID, "silent": "1"}, galleryThree())
		if first.Code != http.StatusCreated {
			t.Fatalf("v1 publish status=%d", first.Code)
		}
		var pub1 workPublication
		mustDecodeJSON(t, first.Body.Bytes(), &pub1)
		existing := filepath.Join(worksRoot, pub1.Work.ID, "v2", "existing.png")
		if err := os.MkdirAll(filepath.Dir(existing), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(existing, []byte("existing-v2-sentinel"), 0o600); err != nil {
			t.Fatal(err)
		}

		srv.osHooks.workSnapshotRename = func(oldPath, newPath string) error { return os.ErrPermission }
		if failed := postGallery(t, h, map[string]string{"slug": "preexisting-v2", "title": "第二版", "topicId": topic.ID, "silent": "1"}, galleryThree()); failed.Code == http.StatusCreated {
			t.Fatal("expected failed publish on rename error")
		}
		if got, err := os.ReadFile(existing); err != nil || string(got) != "existing-v2-sentinel" {
			t.Fatalf("preexisting v2 file damaged: err=%v body=%q", err, got)
		}
		entries, err := os.ReadDir(worksRoot)
		if err != nil {
			t.Fatalf("read worksRoot: %v", err)
		}
		for _, e := range entries {
			if strings.HasPrefix(e.Name(), ".gallery-") || strings.HasPrefix(e.Name(), ".upload-") {
				t.Fatalf("failed publish left temp artifact %s", e.Name())
			}
		}
	})

	t.Run("cancel_after_rename_rolls_back_v1_and_v2", func(t *testing.T) {
		t.Parallel()
		srv, st, eng, dbPath := newTestServer(t)
		eng.SetCLIEnv("http://127.0.0.1:3030", "clowder", dbPath)
		worksRoot, _ := eng.WorksRootDir()

		publish := func(pCtx context.Context, slug string) (workPublication, error) {
			pub, _, err := srv.publishWorkGallery(pCtx, workPublishInput{
				Root: worksRoot, Slug: slug, Silent: true,
				Files: []workUploadFile{
					{FileName: "a.png", File: bytes.NewReader(pngBytes("a"))},
					{FileName: "b.gif", File: bytes.NewReader(gifBytes("b"))},
				},
			})
			return pub, err
		}

		// v1 cancelled right after rename -> no DB row, no work dir, no temp artifacts.
		v1Ctx, v1Cancel := context.WithCancel(ctx)
		defer v1Cancel()
		srv.osHooks.workSnapshotRename = func(oldPath, newPath string) error {
			err := os.Rename(oldPath, newPath)
			if err == nil && filepath.Base(newPath) == "v1" {
				v1Cancel()
			}
			return err
		}
		if _, err := publish(v1Ctx, "cancel-after-rename-v1"); err == nil {
			t.Fatal("expected v1 publish to fail on cancel")
		}
		srv.osHooks.workSnapshotRename = nil
		if _, err := st.GetWork(ctx, "cancel-after-rename-v1"); err == nil {
			t.Fatal("cancelled v1 committed work record")
		}
		entries, err := os.ReadDir(worksRoot)
		if err != nil && !os.IsNotExist(err) {
			t.Fatalf("read worksRoot: %v", err)
		}
		if len(entries) != 0 {
			t.Fatalf("cancelled v1 left artifacts: %v", entries)
		}

		// v2 cancelled right after rename -> DB stays at v1, v2 dir removed, retry succeeds.
		first, err := publish(ctx, "cancel-after-rename-v2")
		if err != nil {
			t.Fatal(err)
		}
		v2Ctx, v2Cancel := context.WithCancel(ctx)
		defer v2Cancel()
		srv.osHooks.workSnapshotRename = func(oldPath, newPath string) error {
			err := os.Rename(oldPath, newPath)
			if err == nil && filepath.Base(newPath) == "v2" {
				v2Cancel()
			}
			return err
		}
		if _, err := publish(v2Ctx, "cancel-after-rename-v2"); err == nil {
			t.Fatal("expected v2 publish to fail on cancel")
		}
		srv.osHooks.workSnapshotRename = nil

		if stored, err := st.GetWork(ctx, first.Work.ID); err != nil || stored.LatestVersion != 1 {
			t.Fatalf("expected DB version=1, got %+v err=%v", stored, err)
		}
		if _, statErr := os.Stat(filepath.Join(worksRoot, first.Work.ID, "v2")); !os.IsNotExist(statErr) {
			t.Fatalf("cancelled v2 left snapshot dir behind: err=%v", statErr)
		}
		if retry, err := publish(ctx, "cancel-after-rename-v2"); err != nil || retry.Work.LatestVersion != 2 {
			t.Fatalf("retry after cancelled v2 failed: %+v err=%v", retry, err)
		}
	})
}
