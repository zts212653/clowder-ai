package server

import (
	"archive/zip"
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"

	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func buildTestZIP(t *testing.T, files map[string]string) []byte {
	t.Helper()
	var buf bytes.Buffer
	zw := zip.NewWriter(&buf)
	for name, content := range files {
		w, err := zw.Create(name)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := w.Write([]byte(content)); err != nil {
			t.Fatal(err)
		}
	}
	if err := zw.Close(); err != nil {
		t.Fatal(err)
	}
	return buf.Bytes()
}

func writeTempPPTX(t *testing.T, files map[string]string) string {
	t.Helper()
	p := filepath.Join(t.TempDir(), "sample.pptx")
	if err := os.WriteFile(p, buildTestZIP(t, files), 0o600); err != nil {
		t.Fatal(err)
	}
	return p
}

func TestExtractPPTXCover_RealStructureAndIgnoresThumbnailAndAppXML(t *testing.T) {
	t.Parallel()
	p := writeTempPPTX(t, map[string]string{
		"docProps/thumbnail.jpeg": "FAKE_WHITE_JPEG",
		"docProps/app.xml":        `<Properties><Slides>0</Slides></Properties>`,
		"ppt/presentation.xml": `<?xml version="1.0" encoding="UTF-8"?>
<p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <p:sldIdLst>
    <p:sldId id="256" r:id="rId7"/>
    <p:sldId id="257" r:id="rId9"/>
    <p:sldId id="258" r:id="rId10"/>
  </p:sldIdLst>
</p:presentation>`,
		"ppt/_rels/presentation.xml.rels": `<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId7" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide2.xml"/>
  <Relationship Id="rId9" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide1.xml"/>
</Relationships>`,
		"ppt/slides/slide1.xml": `<p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"><p:cSld><p:spTree><p:sp><p:txBody><a:p><a:r><a:rPr sz="4000"/><a:t>Wrong Slide</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>`,
		"ppt/slides/slide2.xml": `<?xml version="1.0" encoding="UTF-8"?>
<p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">
  <p:cSld>
    <p:bg><p:bgPr><a:solidFill><a:srgbClr val="fbf8f3"/></a:solidFill></p:bgPr></p:bg>
    <p:spTree>
      <p:sp>
        <p:txBody><a:p><a:r><a:rPr sz="800"/><a:t>01 / 03</a:t></a:r></a:p></p:txBody>
      </p:sp>
      <p:sp>
        <p:txBody>
          <a:p><a:r><a:rPr sz="3100"/><a:t>我们删了近六十万行代码，</a:t></a:r></a:p>
          <a:p><a:r><a:rPr sz="3100"/><a:t>为什么最后还是决定重写？</a:t></a:r></a:p>
        </p:txBody>
      </p:sp>
      <p:sp>
        <p:txBody><a:p><a:r><a:rPr sz="1200"/><a:t>周五直播复盘与架构取舍</a:t></a:r></a:p></p:txBody>
      </p:sp>
    </p:spTree>
  </p:cSld>
</p:sld>`,
	})

	cover, ok := extractPPTXCover(p)
	if !ok {
		t.Fatal("expected valid pptx cover")
	}
	if cover.Kind != "pptx" || cover.SlideCount != 3 {
		t.Fatalf("unexpected kind/slideCount: %+v", cover)
	}
	if cover.Title != "我们删了近六十万行代码，为什么最后还是决定重写？" {
		t.Fatalf("unexpected title: %q", cover.Title)
	}
	if cover.Subtitle != "周五直播复盘与架构取舍" {
		t.Fatalf("unexpected subtitle: %q", cover.Subtitle)
	}
	if cover.BG != "#FBF8F3" {
		t.Fatalf("unexpected bg: %q", cover.BG)
	}
}

func TestExtractPPTXCover_PrefersTitlePlaceholder(t *testing.T) {
	t.Parallel()
	p := writeTempPPTX(t, map[string]string{
		"ppt/presentation.xml":            `<p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><p:sldIdLst><p:sldId id="1" r:id="rId1"/></p:sldIdLst></p:presentation>`,
		"ppt/_rels/presentation.xml.rels": `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Target="/ppt/slides/slide1.xml"/></Relationships>`,
		"ppt/slides/slide1.xml": `<p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">
  <p:cSld><p:spTree>
    <p:sp><p:txBody><a:p><a:r><a:rPr sz="4800"/><a:t>BIG DECORATION</a:t></a:r></a:p></p:txBody></p:sp>
    <p:sp><p:nvSpPr><p:nvPr><p:ph type="ctrTitle"/></p:nvPr></p:nvSpPr><p:txBody><a:p><a:r><a:rPr sz="2400"/><a:t>Placeholder Title</a:t></a:r></a:p></p:txBody></p:sp>
    <p:sp><p:nvSpPr><p:nvPr><p:ph type="subTitle"/></p:nvPr></p:nvSpPr><p:txBody><a:p><a:r><a:rPr sz="1400"/><a:t>Placeholder Sub</a:t></a:r></a:p></p:txBody></p:sp>
  </p:spTree></p:cSld>
</p:sld>`,
	})

	cover, ok := extractPPTXCover(p)
	if !ok {
		t.Fatal("expected valid pptx cover")
	}
	if cover.Title != "Placeholder Title" || cover.Subtitle != "Placeholder Sub" {
		t.Fatalf("unexpected placeholder extraction: %+v", cover)
	}
}

func TestExtractPPTXCover_RejectsMalformedAndUnsafePackages(t *testing.T) {
	t.Parallel()
	// 1. Corrupt zip
	corrupt := filepath.Join(t.TempDir(), "corrupt.pptx")
	if err := os.WriteFile(corrupt, []byte("not a zip"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, ok := extractPPTXCover(corrupt); ok {
		t.Fatal("corrupt zip should fail")
	}

	// 2. Path traversal target
	traversal := writeTempPPTX(t, map[string]string{
		"ppt/presentation.xml":            `<p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><p:sldIdLst><p:sldId id="1" r:id="rId1"/></p:sldIdLst></p:presentation>`,
		"ppt/_rels/presentation.xml.rels": `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Target="../../etc/passwd.xml"/></Relationships>`,
	})
	if _, ok := extractPPTXCover(traversal); ok {
		t.Fatal("traversal target should fail")
	}

	// 3. External relationship target
	external := writeTempPPTX(t, map[string]string{
		"ppt/presentation.xml":            `<p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><p:sldIdLst><p:sldId id="1" r:id="rId1"/></p:sldIdLst></p:presentation>`,
		"ppt/_rels/presentation.xml.rels": `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" TargetMode="External" Target="https://evil.example/slide.xml"/></Relationships>`,
	})
	if _, ok := extractPPTXCover(external); ok {
		t.Fatal("external target should fail")
	}

	// 4. Oversized XML entry
	big := writeTempPPTX(t, map[string]string{
		"ppt/presentation.xml": strings.Repeat("a", maxPPTXCoverXMLBytes+10),
	})
	if _, ok := extractPPTXCover(big); ok {
		t.Fatal("oversized xml entry should fail")
	}

	// 5. Too many ZIP entries rejected by EOCD pre-check before zip.OpenReader
	many := make(map[string]string, maxPPTXCoverZIPEntries+1)
	for i := 0; i <= maxPPTXCoverZIPEntries; i++ {
		many["d/"+strconv.Itoa(i)] = ""
	}
	manyPath := writeTempPPTX(t, many)
	if _, ok := extractPPTXCover(manyPath); ok {
		t.Fatal("zip exceeding entry limit should fail")
	}

	// 6. Valid PPTX whose ZIP comment contains an embedded EOCD signature bytes sequence
	var commentBuf bytes.Buffer
	zw := zip.NewWriter(&commentBuf)
	for name, body := range map[string]string{
		"ppt/presentation.xml":            `<p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><p:sldIdLst><p:sldId id="1" r:id="rId1"/></p:sldIdLst></p:presentation>`,
		"ppt/_rels/presentation.xml.rels": `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Target="slides/slide1.xml"/></Relationships>`,
		"ppt/slides/slide1.xml":           `<p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"><p:cSld><p:spTree><p:sp><p:txBody><a:p><a:r><a:rPr sz="2800"/><a:t>Commented Deck</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>`,
	} {
		w, err := zw.Create(name)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := w.Write([]byte(body)); err != nil {
			t.Fatal(err)
		}
	}
	if err := zw.SetComment("note PK\x05\x06 end"); err != nil {
		t.Fatal(err)
	}
	if err := zw.Close(); err != nil {
		t.Fatal(err)
	}
	commentPath := filepath.Join(t.TempDir(), "commented.pptx")
	if err := os.WriteFile(commentPath, commentBuf.Bytes(), 0o600); err != nil {
		t.Fatal(err)
	}
	cover, ok := extractPPTXCover(commentPath)
	if !ok || cover.Title != "Commented Deck" || cover.SlideCount != 1 {
		t.Fatalf("valid pptx with EOCD signature in comment should pass, got ok=%v cover=%+v", ok, cover)
	}
}

func TestHandleGetWorkVersionCover_HTTP(t *testing.T) {
	t.Parallel()
	tmp := t.TempDir()
	dbPath := filepath.Join(tmp, "clowder.db")
	st, err := store.Open(dbPath)
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()

	reg := runtime.NewDefaultRegistry()
	eng := engine.New(st, reg)
	srv := New(st, eng, reg)
	defer srv.Close()

	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()
	eng.SetCLIEnv(ts.URL, "clowder", dbPath)

	pptxBytes := buildTestZIP(t, map[string]string{
		"ppt/presentation.xml":            `<p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><p:sldIdLst><p:sldId id="1" r:id="rId1"/></p:sldIdLst></p:presentation>`,
		"ppt/_rels/presentation.xml.rels": `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Target="slides/slide1.xml"/></Relationships>`,
		"ppt/slides/slide1.xml":           `<p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"><p:cSld><p:bg><p:bgPr><a:solidFill><a:srgbClr val="172E49"/></a:solidFill></p:bgPr></p:bg><p:spTree><p:sp><p:txBody><a:p><a:r><a:rPr sz="3200"/><a:t>Demo Deck</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>`,
	})

	resp1 := uploadMultipartWork(t, ts.URL, map[string]string{
		"slug":  "demo-deck",
		"title": "Demo Deck",
	}, "demo.pptx", pptxBytes)
	defer resp1.Body.Close()
	if resp1.StatusCode != http.StatusCreated {
		t.Fatalf("upload pptx status=%d", resp1.StatusCode)
	}
	var pub1 struct {
		Work store.Work `json:"work"`
	}
	if err := json.NewDecoder(resp1.Body).Decode(&pub1); err != nil {
		t.Fatal(err)
	}

	cResp, err := http.Get(ts.URL + "/api/v1/works/" + pub1.Work.ID + "/versions/1/cover")
	if err != nil {
		t.Fatal(err)
	}
	defer cResp.Body.Close()
	if cResp.StatusCode != http.StatusOK {
		t.Fatalf("cover status=%d", cResp.StatusCode)
	}
	if got := cResp.Header.Get("Cache-Control"); got != "private, max-age=31536000, immutable" {
		t.Fatalf("unexpected Cache-Control: %q", got)
	}
	if got := cResp.Header.Get("X-Content-Type-Options"); got != "nosniff" {
		t.Fatalf("unexpected X-Content-Type-Options: %q", got)
	}
	var cover workVersionCover
	if err := json.NewDecoder(cResp.Body).Decode(&cover); err != nil {
		t.Fatal(err)
	}
	if cover.Kind != "pptx" || cover.SlideCount != 1 || cover.Title != "Demo Deck" || cover.BG != "#172E49" {
		t.Fatalf("unexpected cover response: %+v", cover)
	}

	// Non-PPTX returns kind: "none" cleanly.
	resp2 := uploadMultipartWork(t, ts.URL, map[string]string{
		"slug":  "demo-zip",
		"title": "Demo Zip",
	}, "archive.zip", []byte("zipdata"))
	defer resp2.Body.Close()
	var pub2 struct {
		Work store.Work `json:"work"`
	}
	if err := json.NewDecoder(resp2.Body).Decode(&pub2); err != nil {
		t.Fatal(err)
	}
	cResp2, err := http.Get(ts.URL + "/api/v1/works/" + pub2.Work.ID + "/versions/1/cover")
	if err != nil {
		t.Fatal(err)
	}
	defer cResp2.Body.Close()
	var cover2 workVersionCover
	if err := json.NewDecoder(cResp2.Body).Decode(&cover2); err != nil {
		t.Fatal(err)
	}
	if cover2.Kind != "none" {
		t.Fatalf("expected kind=none for zip, got %+v", cover2)
	}
	_ = context.Background()
}
