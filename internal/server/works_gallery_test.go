package server

import (
	"archive/zip"
	"bytes"
	"context"
	"encoding/json"
	"io"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/meow-club/clowder-ai-air/internal/store"
)

// pngBytes is a minimal valid PNG signature + IHDR-ish payload accepted by the gallery
// signature check; members never get decoded by the server.
func pngBytes(tag string) []byte {
	return append([]byte("\x89PNG\r\n\x1a\n"), []byte(tag)...)
}

func gifBytes(tag string) []byte {
	return append([]byte("GIF89a"), []byte(tag)...)
}

func webpBytes(tag string) []byte {
	b := append([]byte("RIFF"), 0, 0, 0, 0)
	b = append(b, []byte("WEBP")...)
	return append(b, []byte(tag)...)
}

func jpgBytes(tag string) []byte {
	return append([]byte{0xFF, 0xD8, 0xFF}, []byte(tag)...)
}

type galleryUploadFile struct {
	name    string
	content []byte
}

func uploadMultipartGallery(t *testing.T, tsURL string, query string, fields map[string]string, files []galleryUploadFile) *http.Response {
	t.Helper()
	var body bytes.Buffer
	mw := multipart.NewWriter(&body)
	for k, v := range fields {
		if err := mw.WriteField(k, v); err != nil {
			t.Fatal(err)
		}
	}
	for _, f := range files {
		part, err := mw.CreateFormFile("file", f.name)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := part.Write(f.content); err != nil {
			t.Fatal(err)
		}
	}
	if err := mw.Close(); err != nil {
		t.Fatal(err)
	}
	url := tsURL + "/api/v1/works"
	if query != "" {
		url += "?" + query
	}
	req, err := http.NewRequest(http.MethodPost, url, &body)
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Content-Type", mw.FormDataContentType())
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	return resp
}

func galleryThree() []galleryUploadFile {
	return []galleryUploadFile{
		{name: "cover.png", content: pngBytes("cover-1")},
		{name: "anim.gif", content: gifBytes("anim-2")},
		{name: "photo.webp", content: webpBytes("photo-3")},
	}
}

func TestWorksGalleryPublishListRawItemsAndZip(t *testing.T) {
	t.Parallel()
	srv, st, eng, _, _ := newAttachmentTestServer(t)
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	worksRoot, err := eng.WorksRootDir()
	if err != nil {
		t.Fatal(err)
	}

	resp := uploadMultipartGallery(t, ts.URL, "gallery=1", map[string]string{
		"slug":   "xianxian-emoji",
		"title":  "布偶猫宪宪表情包",
		"note":   "19 张整理",
		"silent": "1",
	}, galleryThree())
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusCreated {
		b, _ := io.ReadAll(resp.Body)
		t.Fatalf("gallery publish status=%d body=%s", resp.StatusCode, string(b))
	}
	var pub workPublication
	if err := json.NewDecoder(resp.Body).Decode(&pub); err != nil {
		t.Fatal(err)
	}
	if pub.Work.Kind != store.WorkKindImage {
		t.Fatalf("gallery kind=%q want image", pub.Work.Kind)
	}
	if pub.Work.Latest == nil || pub.Work.Latest.ItemCount != 3 || len(pub.Work.Latest.Items) != 3 {
		t.Fatalf("latest gallery projection mismatch: %+v", pub.Work.Latest)
	}
	if pub.Version.ItemCount != 3 || len(pub.Version.Items) != 3 {
		t.Fatalf("published version gallery projection mismatch: %+v", pub.Version)
	}
	// The cover (first member) is mirrored as the version's file/MIME; size is the whole gallery.
	wantSize := int64(len(pngBytes("cover-1")) + len(gifBytes("anim-2")) + len(webpBytes("photo-3")))
	if pub.Version.FileName != "cover.png" || pub.Version.MimeType != "image/png" || pub.Version.SizeBytes != wantSize {
		t.Fatalf("beta metadata mismatch: name=%q mime=%q size=%d want size=%d", pub.Version.FileName, pub.Version.MimeType, pub.Version.SizeBytes, wantSize)
	}
	gotItems := pub.Work.Latest.Items
	if gotItems[0].Name != "cover.png" || gotItems[1].Name != "anim.gif" || gotItems[2].Name != "photo.webp" ||
		gotItems[1].Mime != "image/gif" || gotItems[2].Mime != "image/webp" {
		t.Fatalf("gallery member order/metadata mismatch: %+v", gotItems)
	}

	// ListWorks returns only the projected itemCount (never the items array).
	listResp, err := http.Get(ts.URL + "/api/v1/works?kind=image")
	if err != nil {
		t.Fatal(err)
	}
	defer listResp.Body.Close()
	var listPayload struct {
		Works []store.Work `json:"works"`
	}
	if err := json.NewDecoder(listResp.Body).Decode(&listPayload); err != nil {
		t.Fatal(err)
	}
	if len(listPayload.Works) != 1 || listPayload.Works[0].Latest == nil || listPayload.Works[0].Latest.ItemCount != 3 {
		t.Fatalf("list itemCount mismatch: %+v", listPayload.Works)
	}
	if len(listPayload.Works[0].Latest.Items) != 0 {
		t.Fatalf("list projection leaked gallery items: %+v", listPayload.Works[0].Latest.Items)
	}

	// GetWork returns the full ordered items.
	detailResp, err := http.Get(ts.URL + "/api/v1/works/" + pub.Work.ID)
	if err != nil {
		t.Fatal(err)
	}
	defer detailResp.Body.Close()
	var detail store.Work
	if err := json.NewDecoder(detailResp.Body).Decode(&detail); err != nil {
		t.Fatal(err)
	}
	if detail.Latest == nil || len(detail.Latest.Items) != 3 || detail.Latest.ItemCount != 3 {
		t.Fatalf("detail items mismatch: %+v", detail.Latest)
	}

	rawURL := pub.Work.Latest.RawURL

	// Default /raw returns the cover (first member) with the image sandbox CSP.
	coverResp, err := http.Get(ts.URL + rawURL)
	if err != nil {
		t.Fatal(err)
	}
	defer coverResp.Body.Close()
	coverBody, _ := io.ReadAll(coverResp.Body)
	if coverResp.StatusCode != http.StatusOK || !bytes.Equal(coverBody, pngBytes("cover-1")) {
		t.Fatalf("default raw mismatch: status=%d body=%q", coverResp.StatusCode, coverBody)
	}
	if got := coverResp.Header.Get("Content-Type"); got != "image/png" {
		t.Fatalf("cover content-type=%q", got)
	}
	if got := coverResp.Header.Get("Content-Security-Policy"); got != attachmentImageSandboxCSP {
		t.Fatalf("cover CSP=%q want %q", got, attachmentImageSandboxCSP)
	}
	if got := coverResp.Header.Get("X-Content-Type-Options"); got != "nosniff" {
		t.Fatalf("cover nosniff=%q", got)
	}

	// /raw?item=N returns the exact N-th member (1-based) with its own MIME/CSP.
	item2Resp, err := http.Get(ts.URL + rawURL + "?item=2")
	if err != nil {
		t.Fatal(err)
	}
	defer item2Resp.Body.Close()
	item2Body, _ := io.ReadAll(item2Resp.Body)
	if item2Resp.StatusCode != http.StatusOK || !bytes.Equal(item2Body, gifBytes("anim-2")) {
		t.Fatalf("item=2 mismatch: status=%d body=%q", item2Resp.StatusCode, item2Body)
	}
	if got := item2Resp.Header.Get("Content-Type"); got != "image/gif" {
		t.Fatalf("item=2 content-type=%q", got)
	}
	if got := item2Resp.Header.Get("Content-Security-Policy"); got != attachmentImageSandboxCSP {
		t.Fatalf("item=2 CSP=%q", got)
	}

	item3DL, err := http.Get(ts.URL + rawURL + "?item=3&download=1")
	if err != nil {
		t.Fatal(err)
	}
	defer item3DL.Body.Close()
	item3Body, _ := io.ReadAll(item3DL.Body)
	if item3DL.StatusCode != http.StatusOK || !bytes.Equal(item3Body, webpBytes("photo-3")) {
		t.Fatalf("item=3&download=1 mismatch: status=%d body=%q", item3DL.StatusCode, item3Body)
	}
	if disp := item3DL.Header.Get("Content-Disposition"); !strings.HasPrefix(disp, "attachment") || !strings.Contains(disp, "photo.webp") {
		t.Fatalf("item=3 download Content-Disposition=%q", disp)
	}
	if got := item3DL.Header.Get("Content-Security-Policy"); got != attachmentSandboxCSP {
		t.Fatalf("download CSP=%q want %q", got, attachmentSandboxCSP)
	}

	// Bad indexes and traversal attempts are rejected without widening file access.
	for _, tc := range []struct {
		query string
		want  int
	}{
		{"?item=0", http.StatusBadRequest},
		{"?item=4", http.StatusBadRequest},
		{"?item=-1", http.StatusBadRequest},
		{"?item=..%2F..%2Fclowder.db", http.StatusBadRequest},
		{"?item=1&bundle=zip", http.StatusBadRequest},
	} {
		r, err := http.Get(ts.URL + rawURL + tc.query)
		if err != nil {
			t.Fatal(err)
		}
		_, _ = io.Copy(io.Discard, r.Body)
		r.Body.Close()
		if r.StatusCode != tc.want {
			t.Fatalf("%s status=%d want %d", tc.query, r.StatusCode, tc.want)
		}
	}

	// bundle=zip streams all members in publish order with the original bytes.
	zipResp, err := http.Get(ts.URL + rawURL + "?download=1&bundle=zip")
	if err != nil {
		t.Fatal(err)
	}
	defer zipResp.Body.Close()
	if zipResp.StatusCode != http.StatusOK {
		b, _ := io.ReadAll(zipResp.Body)
		t.Fatalf("zip status=%d body=%s", zipResp.StatusCode, string(b))
	}
	if got := zipResp.Header.Get("Content-Type"); got != "application/zip" {
		t.Fatalf("zip content-type=%q", got)
	}
	if got := zipResp.Header.Get("Content-Security-Policy"); got != attachmentSandboxCSP {
		t.Fatalf("zip CSP=%q", got)
	}
	if disp := zipResp.Header.Get("Content-Disposition"); !strings.HasPrefix(disp, "attachment") || !strings.Contains(disp, ".zip") {
		t.Fatalf("zip Content-Disposition=%q", disp)
	}
	zipData, err := io.ReadAll(zipResp.Body)
	if err != nil {
		t.Fatal(err)
	}
	zr, err := zip.NewReader(bytes.NewReader(zipData), int64(len(zipData)))
	if err != nil {
		t.Fatalf("zip parse: %v", err)
	}
	if len(zr.File) != 3 {
		t.Fatalf("zip entries=%d want 3", len(zr.File))
	}
	wantNames := []string{"001-cover.png", "002-anim.gif", "003-photo.webp"}
	wantBodies := [][]byte{pngBytes("cover-1"), gifBytes("anim-2"), webpBytes("photo-3")}
	for i, f := range zr.File {
		if f.Name != wantNames[i] {
			t.Fatalf("zip entry[%d]=%q want %q", i, f.Name, wantNames[i])
		}
		if f.Method != zip.Store {
			t.Fatalf("zip entry[%d] method=%d want Store", i, f.Method)
		}
		rc, err := f.Open()
		if err != nil {
			t.Fatal(err)
		}
		body, err := io.ReadAll(rc)
		_ = rc.Close()
		if err != nil || !bytes.Equal(body, wantBodies[i]) {
			t.Fatalf("zip entry[%d] bytes mismatch: err=%v body=%q", i, err, body)
		}
	}

	// No leftover temp uploads and exactly the ordered snapshot files on disk.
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

	// A work card attached to a topic message carries itemCount.
	_ = st
}

func TestWorksGalleryPublishRejectsBadMembersAndLimits(t *testing.T) {
	t.Parallel()
	srv, _, eng, _, _ := newAttachmentTestServer(t)
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()
	worksRoot, _ := eng.WorksRootDir()

	assertNoUploadLeftovers := func() {
		t.Helper()
		entries, err := os.ReadDir(worksRoot)
		if err != nil {
			if os.IsNotExist(err) {
				return
			}
			t.Fatal(err)
		}
		for _, e := range entries {
			if strings.HasPrefix(e.Name(), ".upload-") || strings.HasPrefix(e.Name(), "wk_") {
				t.Fatalf("failed gallery publish left artifact %s behind", e.Name())
			}
		}
	}

	// 1. Fewer than 2 members is rejected.
	resp := uploadMultipartGallery(t, ts.URL, "gallery=1", map[string]string{"slug": "too-few"}, []galleryUploadFile{{name: "a.png", content: pngBytes("a")}})
	resp.Body.Close()
	if resp.StatusCode != http.StatusBadRequest {
		t.Fatalf("single-member gallery status=%d want 400", resp.StatusCode)
	}

	// 2. More than 100 members is rejected (101 members built cheaply).
	many := make([]galleryUploadFile, 0, maxWorkGalleryItems+1)
	for i := 0; i < maxWorkGalleryItems+1; i++ {
		many = append(many, galleryUploadFile{name: "a.png", content: pngBytes("a")})
	}
	resp = uploadMultipartGallery(t, ts.URL, "gallery=1", map[string]string{"slug": "too-many"}, many)
	resp.Body.Close()
	if resp.StatusCode != http.StatusBadRequest {
		t.Fatalf("101-member gallery status=%d want 400", resp.StatusCode)
	}

	// 3. SVG and non-bitmap types never enter galleries.
	for _, tc := range []galleryUploadFile{
		{name: "evil.svg", content: []byte(`<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"/>`)},
		{name: "page.html", content: []byte("<!doctype html><html><script>alert(1)</script></html>")},
		{name: "doc.pdf", content: []byte("%PDF-1.4")},
	} {
		files := append([]galleryUploadFile{tc}, galleryUploadFile{name: "ok.png", content: pngBytes("ok")})
		resp := uploadMultipartGallery(t, ts.URL, "gallery=1", map[string]string{"slug": "bad-type"}, files)
		resp.Body.Close()
		if resp.StatusCode != http.StatusBadRequest {
			t.Fatalf("gallery member %s status=%d want 400", tc.name, resp.StatusCode)
		}
	}

	// 4. Extension must match real file header (faked .png with JPEG bytes).
	resp = uploadMultipartGallery(t, ts.URL, "gallery=1", map[string]string{"slug": "fake-png"}, []galleryUploadFile{
		{name: "fake.png", content: jpgBytes("actually-jpeg")},
		{name: "ok.png", content: pngBytes("ok")},
	})
	resp.Body.Close()
	if resp.StatusCode != http.StatusBadRequest {
		t.Fatalf("faked png status=%d want 400", resp.StatusCode)
	}

	// 5. A failing member in the middle aborts the whole gallery with zero leftovers.
	resp = uploadMultipartGallery(t, ts.URL, "gallery=1", map[string]string{"slug": "mid-fail"}, []galleryUploadFile{
		{name: "ok.png", content: pngBytes("ok")},
		{name: "bad.gif", content: []byte("not-a-gif-at-all")},
	})
	resp.Body.Close()
	if resp.StatusCode != http.StatusBadRequest {
		t.Fatalf("mid-gallery bad header status=%d want 400", resp.StatusCode)
	}

	// 6. Per-member >32 MiB is rejected with 413 and no leftovers.
	big := append(pngBytes("big"), bytes.Repeat([]byte{0xAB}, maxWorkFileBytes+1)...)
	resp = uploadMultipartGallery(t, ts.URL, "gallery=1", map[string]string{"slug": "too-big"}, []galleryUploadFile{
		{name: "big.png", content: big},
		{name: "ok.png", content: pngBytes("ok")},
	})
	resp.Body.Close()
	if resp.StatusCode != http.StatusRequestEntityTooLarge {
		t.Fatalf("oversize member status=%d want 413", resp.StatusCode)
	}

	// 7. Total gallery >64 MiB (two 32 MiB members + a little more) is rejected with 413.
	half := append(pngBytes("half"), bytes.Repeat([]byte{0xCD}, maxWorkFileBytes-len(pngBytes("half")))...)
	resp = uploadMultipartGallery(t, ts.URL, "gallery=1", map[string]string{"slug": "too-heavy"}, []galleryUploadFile{
		{name: "p1.png", content: half},
		{name: "p2.png", content: half},
		{name: "p3.png", content: pngBytes("extra")},
	})
	resp.Body.Close()
	if resp.StatusCode != http.StatusRequestEntityTooLarge {
		t.Fatalf("oversize gallery total status=%d want 413", resp.StatusCode)
	}

	assertNoUploadLeftovers()
}

func TestWorksGalleryUploadFailureRollsBackSnapshotDir(t *testing.T) {
	t.Parallel()
	srv, st, eng, _, _ := newAttachmentTestServer(t)
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()
	worksRoot, _ := eng.WorksRootDir()

	// Fail the 2nd rename so the 1st member is already moved into the new version dir.
	renameCalls := 0
	srv.osHooks.workSnapshotRename = func(oldPath, newPath string) error {
		renameCalls++
		if renameCalls == 2 {
			return os.ErrPermission
		}
		return os.Rename(oldPath, newPath)
	}
	defer func() { srv.osHooks.workSnapshotRename = nil }()

	resp := uploadMultipartGallery(t, ts.URL, "gallery=1", map[string]string{"slug": "rollback-me", "title": "回滚测试"}, galleryThree())
	resp.Body.Close()
	if resp.StatusCode == http.StatusCreated {
		t.Fatalf("expected rename failure to fail publish")
	}

	// DB must have no work row; disk must have no work dir and no temp uploads.
	if _, err := st.GetWork(context.Background(), "rollback-me"); err == nil {
		t.Fatalf("failed gallery publish must not commit a work record")
	}
	entries, _ := os.ReadDir(worksRoot)
	for _, e := range entries {
		t.Fatalf("failed gallery publish left artifact %s in works root", e.Name())
	}

	// A subsequent clean publish with the same slug succeeds.
	srv.osHooks.workSnapshotRename = nil
	resp2 := uploadMultipartGallery(t, ts.URL, "gallery=1", map[string]string{"slug": "rollback-me", "title": "回滚测试"}, galleryThree())
	defer resp2.Body.Close()
	if resp2.StatusCode != http.StatusCreated {
		b, _ := io.ReadAll(resp2.Body)
		t.Fatalf("clean publish after rollback status=%d body=%s", resp2.StatusCode, string(b))
	}
}

func TestWorksGalleryVersionConversionAndPerVersionSecurity(t *testing.T) {
	t.Parallel()
	srv, _, _, _, _ := newAttachmentTestServer(t)
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	// v1: single image file (legacy single-file semantics).
	single := uploadMultipartWork(t, ts.URL, map[string]string{"slug": "convert-me", "title": "单图"}, "one.png", pngBytes("single-v1"))
	defer single.Body.Close()
	if single.StatusCode != http.StatusCreated {
		b, _ := io.ReadAll(single.Body)
		t.Fatalf("v1 single status=%d body=%s", single.StatusCode, string(b))
	}
	var pub1 workPublication
	if err := json.NewDecoder(single.Body).Decode(&pub1); err != nil {
		t.Fatal(err)
	}
	if pub1.Version.ItemCount != 0 || len(pub1.Version.Items) != 0 {
		t.Fatalf("single-file version must not carry gallery items: %+v", pub1.Version)
	}

	// v2: same slug becomes a 3-image gallery.
	resp2 := uploadMultipartGallery(t, ts.URL, "gallery=1", map[string]string{"slug": "convert-me", "title": "单图转图集", "silent": "1"}, galleryThree())
	defer resp2.Body.Close()
	if resp2.StatusCode != http.StatusCreated {
		b, _ := io.ReadAll(resp2.Body)
		t.Fatalf("v2 gallery status=%d body=%s", resp2.StatusCode, string(b))
	}
	var pub2 workPublication
	if err := json.NewDecoder(resp2.Body).Decode(&pub2); err != nil {
		t.Fatal(err)
	}
	if pub2.Work.ID != pub1.Work.ID || pub2.Work.LatestVersion != 2 || len(pub2.Work.Versions) != 2 {
		t.Fatalf("expected same work v2 with 2 versions: %+v", pub2.Work)
	}
	// Per-version projections: v2 latest carries items, v1 stays single-file.
	byVer := map[int]store.WorkVersion{}
	for _, v := range pub2.Work.Versions {
		byVer[v.Version] = v
	}
	if byVer[2].ItemCount != 3 || len(byVer[2].Items) != 3 {
		t.Fatalf("v2 gallery projection mismatch: %+v", byVer[2])
	}
	if byVer[1].ItemCount != 0 || len(byVer[1].Items) != 0 {
		t.Fatalf("v1 must keep single-file projection: %+v", byVer[1])
	}

	// v1 raw still serves the single file; ?item=1 maps to the same single file; item=2 rejected.
	v1Raw := byVer[1].RawURL
	r, err := http.Get(ts.URL + v1Raw)
	if err != nil {
		t.Fatal(err)
	}
	b, _ := io.ReadAll(r.Body)
	r.Body.Close()
	if r.StatusCode != http.StatusOK || !bytes.Equal(b, pngBytes("single-v1")) {
		t.Fatalf("v1 default raw mismatch: status=%d body=%q", r.StatusCode, b)
	}
	r, err = http.Get(ts.URL + v1Raw + "?item=1")
	if err != nil {
		t.Fatal(err)
	}
	b, _ = io.ReadAll(r.Body)
	r.Body.Close()
	if r.StatusCode != http.StatusOK || !bytes.Equal(b, pngBytes("single-v1")) {
		t.Fatalf("v1 item=1 mismatch: status=%d", r.StatusCode)
	}
	r, err = http.Get(ts.URL + v1Raw + "?item=2")
	if err != nil {
		t.Fatal(err)
	}
	b, _ = io.ReadAll(r.Body)
	r.Body.Close()
	if r.StatusCode != http.StatusBadRequest {
		t.Fatalf("v1 item=2 status=%d want 400", r.StatusCode)
	}
	// v1 single image keeps its image sandbox CSP.
	r, err = http.Get(ts.URL + v1Raw)
	if err != nil {
		t.Fatal(err)
	}
	r.Body.Close()
	if got := r.Header.Get("Content-Security-Policy"); got != attachmentImageSandboxCSP {
		t.Fatalf("v1 single image CSP=%q", got)
	}

	// v3: back to a single file; v2 gallery remains reachable.
	resp3 := uploadMultipartWork(t, ts.URL, map[string]string{"slug": "convert-me", "title": "回到单图", "silent": "1"}, "last.png", pngBytes("single-v3"))
	defer resp3.Body.Close()
	if resp3.StatusCode != http.StatusCreated {
		b, _ := io.ReadAll(resp3.Body)
		t.Fatalf("v3 single status=%d body=%s", resp3.StatusCode, string(b))
	}
	var pub3 workPublication
	if err := json.NewDecoder(resp3.Body).Decode(&pub3); err != nil {
		t.Fatal(err)
	}
	if pub3.Work.LatestVersion != 3 || pub3.Work.Latest.ItemCount != 0 || len(pub3.Work.Versions) != 3 {
		t.Fatalf("v3 projection mismatch: latest=%+v versions=%d", pub3.Work.Latest, len(pub3.Work.Versions))
	}
	// v2 gallery is still fully readable after v3.
	r, err = http.Get(ts.URL + byVer[2].RawURL + "?item=2")
	if err != nil {
		t.Fatal(err)
	}
	b, _ = io.ReadAll(r.Body)
	r.Body.Close()
	if r.StatusCode != http.StatusOK || !bytes.Equal(b, gifBytes("anim-2")) {
		t.Fatalf("v2 gallery item=2 after v3 mismatch: status=%d body=%q", r.StatusCode, b)
	}
}

func TestWorksGalleryAttachItemCountToMessageWorkRef(t *testing.T) {
	t.Parallel()
	srv, st, _, _, _ := newAttachmentTestServer(t)
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()
	ctx := context.Background()
	topic, err := st.CreateTopic(ctx, store.Topic{Title: "图集卡片"}, nil)
	if err != nil {
		t.Fatal(err)
	}

	resp := uploadMultipartGallery(t, ts.URL, "gallery=1", map[string]string{
		"slug": "card-gallery", "title": "卡片图集", "topicId": topic.ID,
	}, galleryThree())
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusCreated {
		b, _ := io.ReadAll(resp.Body)
		t.Fatalf("gallery publish status=%d body=%s", resp.StatusCode, string(b))
	}

	msgs, err := st.ListMessages(ctx, topic.ID, 0)
	if err != nil || len(msgs) != 1 || len(msgs[0].WorkRefs) != 1 {
		t.Fatalf("expected one work-card message, got %+v err=%v", msgs, err)
	}
	if got := msgs[0].WorkRefs[0].ItemCount; got != 3 {
		t.Fatalf("message WorkCardRef.itemCount=%d want 3", got)
	}
}

// TestWorksGalleryZipRejectsTruncatedAndMissingMembers proves the ZIP endpoint never
// returns HTTP 200 for a damaged snapshot: a truncated member is rejected before any
// ZIP byte is written, and a missing member returns a JSON error rather than a ZIP.
func TestWorksGalleryZipRejectsTruncatedAndMissingMembers(t *testing.T) {
	t.Parallel()
	srv, _, eng, _, _ := newAttachmentTestServer(t)
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()
	worksRoot, err := eng.WorksRootDir()
	if err != nil {
		t.Fatal(err)
	}

	resp := uploadMultipartGallery(t, ts.URL, "gallery=1", map[string]string{"slug": "zip-integrity", "silent": "1"}, galleryThree())
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusCreated {
		b, _ := io.ReadAll(resp.Body)
		t.Fatalf("gallery publish status=%d body=%s", resp.StatusCode, string(b))
	}
	var pub workPublication
	if err := json.NewDecoder(resp.Body).Decode(&pub); err != nil {
		t.Fatal(err)
	}
	zipURL := ts.URL + pub.Work.Latest.RawURL + "?download=1&bundle=zip"

	// 1. Truncate the 2nd member to 0 bytes -> non-200 JSON, no ZIP structure.
	member2 := filepath.Join(worksRoot, pub.Work.ID, "v1", "002-anim.gif")
	if err := os.Truncate(member2, 0); err != nil {
		t.Fatal(err)
	}
	truncResp, err := http.Get(zipURL)
	if err != nil {
		t.Fatal(err)
	}
	body, _ := io.ReadAll(truncResp.Body)
	truncResp.Body.Close()
	if truncResp.StatusCode == http.StatusOK {
		t.Fatalf("truncated member zip status=200 body=%d bytes, want non-200", len(body))
	}
	if _, zipErr := zip.NewReader(bytes.NewReader(body), int64(len(body))); zipErr == nil {
		t.Fatalf("truncated member response parsed as a valid ZIP")
	}
	if ct := truncResp.Header.Get("Content-Type"); !strings.HasPrefix(ct, "application/json") {
		t.Fatalf("truncated member content-type=%q want application/json error", ct)
	}

	// 2. Restore valid content then delete the 3rd member -> 404 JSON, never a 200 ZIP.
	if err := os.WriteFile(member2, gifBytes("anim-2"), 0o600); err != nil {
		t.Fatal(err)
	}
	member3 := filepath.Join(worksRoot, pub.Work.ID, "v1", "003-photo.webp")
	if err := os.Remove(member3); err != nil {
		t.Fatal(err)
	}
	missingResp, err := http.Get(zipURL)
	if err != nil {
		t.Fatal(err)
	}
	body, _ = io.ReadAll(missingResp.Body)
	missingResp.Body.Close()
	if missingResp.StatusCode != http.StatusNotFound {
		t.Fatalf("missing member zip status=%d want 404", missingResp.StatusCode)
	}
	if ct := missingResp.Header.Get("Content-Type"); !strings.HasPrefix(ct, "application/json") {
		t.Fatalf("missing member content-type=%q want application/json error", ct)
	}
}

// TestWorksGalleryPreexistingVersionDirSurvivesFailedPublish proves a failed gallery
// publish never deletes pre-existing snapshot files (SE P1 regression).
func TestWorksGalleryPreexistingVersionDirSurvivesFailedPublish(t *testing.T) {
	t.Parallel()
	srv, st, eng, _, _ := newAttachmentTestServer(t)
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()
	worksRoot, err := eng.WorksRootDir()
	if err != nil {
		t.Fatal(err)
	}
	ctx := context.Background()
	topic, err := st.CreateTopic(ctx, store.Topic{Title: "既有版本"}, nil)
	if err != nil {
		t.Fatal(err)
	}
	first := uploadMultipartGallery(t, ts.URL, "gallery=1", map[string]string{
		"slug": "preexisting-v2", "title": "首版", "topicId": topic.ID, "silent": "1",
	}, galleryThree())
	defer first.Body.Close()
	if first.StatusCode != http.StatusCreated {
		b, _ := io.ReadAll(first.Body)
		t.Fatalf("v1 publish status=%d body=%s", first.StatusCode, string(b))
	}
	var pub1 workPublication
	if err := json.NewDecoder(first.Body).Decode(&pub1); err != nil {
		t.Fatal(err)
	}
	existing := filepath.Join(worksRoot, pub1.Work.ID, "v2", "existing.png")
	if err := os.MkdirAll(filepath.Dir(existing), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(existing, []byte("existing-v2-sentinel"), 0o600); err != nil {
		t.Fatal(err)
	}

	// Force rename failure while publishing v2.
	srv.osHooks.workSnapshotRename = func(oldPath, newPath string) error { return os.ErrPermission }
	defer func() { srv.osHooks.workSnapshotRename = nil }()

	failed := uploadMultipartGallery(t, ts.URL, "gallery=1", map[string]string{
		"slug": "preexisting-v2", "title": "第二版", "topicId": topic.ID, "silent": "1",
	}, galleryThree())
	failed.Body.Close()
	if failed.StatusCode == http.StatusCreated {
		t.Fatalf("expected failed publish on rename error, got 201")
	}
	got, err := os.ReadFile(existing)
	if err != nil || string(got) != "existing-v2-sentinel" {
		t.Fatalf("preexisting v2 snapshot file damaged: err=%v body=%q", err, got)
	}
	entries, err := os.ReadDir(worksRoot)
	if err != nil {
		t.Fatal(err)
	}
	for _, e := range entries {
		if strings.HasPrefix(e.Name(), ".gallery-") || strings.HasPrefix(e.Name(), ".upload-") {
			t.Fatalf("failed publish left temp artifact %s", e.Name())
		}
	}
}

// TestWorksGalleryCancelAfterRenameRollsBackSnapshot proves that cancelling the
// request after the snapshot directory has been renamed into place (but before the
// SQLite transaction commits) removes the orphaned version dir, so the same gallery
// can be republished cleanly (SE P1 regression):
//   - v2 cancelled after rename: DB stays at v1, v2 is emptied, retry succeeds 201;
//   - v1 cancelled after rename: the freshly created work dir is removed, no empty
//     work dir is left behind.
func TestWorksGalleryCancelAfterRenameRollsBackSnapshot(t *testing.T) {
	t.Parallel()
	srv, st, eng, _, _ := newAttachmentTestServer(t)
	worksRoot, err := eng.WorksRootDir()
	if err != nil {
		t.Fatal(err)
	}
	publish := func(ctx context.Context, slug string) (workPublication, error) {
		pub, _, err := srv.publishWorkGallery(ctx, workPublishInput{
			Root:   worksRoot,
			Slug:   slug,
			Silent: true,
			Files: []workUploadFile{
				{FileName: "a.png", File: bytes.NewReader(pngBytes("a"))},
				{FileName: "b.gif", File: bytes.NewReader(gifBytes("b"))},
			},
		})
		return pub, err
	}

	// v1 cancelled right after rename: no work dir must survive and DB must have no row.
	v1Ctx, v1Cancel := context.WithCancel(context.Background())
	defer v1Cancel()
	srv.osHooks.workSnapshotRename = func(oldPath, newPath string) error {
		renameErr := os.Rename(oldPath, newPath)
		if renameErr == nil && filepath.Base(newPath) == "v1" {
			v1Cancel()
		}
		return renameErr
	}
	if _, err := publish(v1Ctx, "cancel-after-rename-v1"); err == nil {
		t.Fatal("expected v1 publish to fail when cancelled after rename")
	}
	srv.osHooks.workSnapshotRename = nil

	if _, err := st.GetWork(context.Background(), "cancel-after-rename-v1"); err == nil {
		t.Fatal("cancelled v1 publish must not commit a work record")
	}
	rootEntries, err := os.ReadDir(worksRoot)
	if err != nil {
		t.Fatal(err)
	}
	for _, e := range rootEntries {
		if strings.HasPrefix(e.Name(), "wk_") {
			t.Fatalf("cancelled v1 publish left work dir %s behind", e.Name())
		}
		if strings.HasPrefix(e.Name(), ".gallery-") || strings.HasPrefix(e.Name(), ".upload-") {
			t.Fatalf("cancelled v1 publish left temp artifact %s", e.Name())
		}
	}

	// v2 cancelled right after rename: DB stays at v1, v2 is emptied, retry returns 201.
	first, err := publish(context.Background(), "cancel-after-rename-v2")
	if err != nil {
		t.Fatal(err)
	}
	v2Ctx, v2Cancel := context.WithCancel(context.Background())
	defer v2Cancel()
	srv.osHooks.workSnapshotRename = func(oldPath, newPath string) error {
		renameErr := os.Rename(oldPath, newPath)
		if renameErr == nil && filepath.Base(newPath) == "v2" {
			v2Cancel()
		}
		return renameErr
	}
	if _, err := publish(v2Ctx, "cancel-after-rename-v2"); err == nil {
		t.Fatal("expected v2 publish to fail when cancelled after rename")
	}
	srv.osHooks.workSnapshotRename = nil

	stored, err := st.GetWork(context.Background(), first.Work.ID)
	if err != nil {
		t.Fatal(err)
	}
	if stored.LatestVersion != 1 {
		t.Fatalf("DB version after cancelled v2=%d want 1", stored.LatestVersion)
	}
	v2Dir := filepath.Join(worksRoot, first.Work.ID, "v2")
	if _, statErr := os.Stat(v2Dir); !os.IsNotExist(statErr) {
		entries, _ := os.ReadDir(v2Dir)
		t.Fatalf("cancelled v2 left snapshot dir %s (entries=%d)", v2Dir, len(entries))
	}
	retry, err := publish(context.Background(), "cancel-after-rename-v2")
	if err != nil {
		t.Fatalf("retry publish after cancelled v2 failed: %v", err)
	}
	if retry.Work.LatestVersion != 2 {
		t.Fatalf("retry version=%d want 2", retry.Work.LatestVersion)
	}
}
