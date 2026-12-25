package server

import (
	"archive/zip"
	"bytes"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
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

func TestExtractPPTXCover_StructureAndPlaceholderPriority(t *testing.T) {
	t.Parallel()
	for _, tc := range []struct {
		name                   string
		files                  map[string]string
		wantTitle, wantSub, bg string
		wantSlides             int
	}{
		{
			name: "rels_order_ignores_thumbnail_and_app_xml",
			files: map[string]string{
				"docProps/thumbnail.jpeg":         "FAKE_WHITE_JPEG",
				"docProps/app.xml":                `<Properties><Slides>0</Slides></Properties>`,
				"ppt/presentation.xml":            `<p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><p:sldIdLst><p:sldId id="256" r:id="rId7"/><p:sldId id="257" r:id="rId9"/><p:sldId id="258" r:id="rId10"/></p:sldIdLst></p:presentation>`,
				"ppt/_rels/presentation.xml.rels": `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId7" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide2.xml"/><Relationship Id="rId9" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide1.xml"/></Relationships>`,
				"ppt/slides/slide1.xml":           `<p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"><p:cSld><p:spTree><p:sp><p:txBody><a:p><a:r><a:rPr sz="4000"/><a:t>Wrong Slide</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>`,
				"ppt/slides/slide2.xml":           `<p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"><p:cSld><p:bg><p:bgPr><a:solidFill><a:srgbClr val="fbf8f3"/></a:solidFill></p:bgPr></p:bg><p:spTree><p:sp><p:txBody><a:p><a:r><a:rPr sz="800"/><a:t>01 / 03</a:t></a:r></a:p></p:txBody></p:sp><p:sp><p:txBody><a:p><a:r><a:rPr sz="3100"/><a:t>我们删了近六十万行代码，</a:t></a:r></a:p><a:p><a:r><a:rPr sz="3100"/><a:t>为什么最后还是决定重写？</a:t></a:r></a:p></p:txBody></p:sp><p:sp><p:txBody><a:p><a:r><a:rPr sz="1200"/><a:t>周五直播复盘与架构取舍</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>`,
			},
			wantTitle: "我们删了近六十万行代码，为什么最后还是决定重写？", wantSub: "周五直播复盘与架构取舍", bg: "#FBF8F3", wantSlides: 3,
		},
		{
			name: "prefers_title_placeholder",
			files: map[string]string{
				"ppt/presentation.xml":            `<p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><p:sldIdLst><p:sldId id="1" r:id="rId1"/></p:sldIdLst></p:presentation>`,
				"ppt/_rels/presentation.xml.rels": `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Target="/ppt/slides/slide1.xml"/></Relationships>`,
				"ppt/slides/slide1.xml":           `<p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"><p:cSld><p:spTree><p:sp><p:txBody><a:p><a:r><a:rPr sz="4800"/><a:t>BIG DECORATION</a:t></a:r></a:p></p:txBody></p:sp><p:sp><p:nvSpPr><p:nvPr><p:ph type="ctrTitle"/></p:nvPr></p:nvSpPr><p:txBody><a:p><a:r><a:rPr sz="2400"/><a:t>Placeholder Title</a:t></a:r></a:p></p:txBody></p:sp><p:sp><p:nvSpPr><p:nvPr><p:ph type="subTitle"/></p:nvPr></p:nvSpPr><p:txBody><a:p><a:r><a:rPr sz="1400"/><a:t>Placeholder Sub</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>`,
			},
			wantTitle: "Placeholder Title", wantSub: "Placeholder Sub", wantSlides: 1,
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			cover, ok := extractPPTXCover(writeTempPPTX(t, tc.files))
			if !ok || cover.Kind != "pptx" || cover.SlideCount != tc.wantSlides || cover.Title != tc.wantTitle || cover.Subtitle != tc.wantSub || (tc.bg != "" && cover.BG != tc.bg) {
				t.Fatalf("unexpected cover ok=%v got=%+v", ok, cover)
			}
		})
	}
}

func TestExtractPPTXCover_RejectsMalformedAndUnsafePackages(t *testing.T) {
	t.Parallel()
	corrupt := filepath.Join(t.TempDir(), "corrupt.pptx")
	if err := os.WriteFile(corrupt, []byte("not a zip"), 0o600); err != nil {
		t.Fatal(err)
	}
	many := make(map[string]string, maxPPTXCoverZIPEntries+1)
	for i := 0; i <= maxPPTXCoverZIPEntries; i++ {
		many["d/"+strconv.Itoa(i)] = ""
	}
	presXML := `<p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><p:sldIdLst><p:sldId id="1" r:id="rId1"/></p:sldIdLst></p:presentation>`
	for _, tc := range []struct {
		name string
		path string
	}{
		{"corrupt", corrupt},
		{"traversal", writeTempPPTX(t, map[string]string{"ppt/presentation.xml": presXML, "ppt/_rels/presentation.xml.rels": `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Target="../../etc/passwd.xml"/></Relationships>`})},
		{"external", writeTempPPTX(t, map[string]string{"ppt/presentation.xml": presXML, "ppt/_rels/presentation.xml.rels": `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" TargetMode="External" Target="https://evil.example/slide.xml"/></Relationships>`})},
		{"oversized_xml", writeTempPPTX(t, map[string]string{"ppt/presentation.xml": strings.Repeat("a", maxPPTXCoverXMLBytes+10)})},
		{"too_many_entries", writeTempPPTX(t, many)},
	} {
		if _, ok := extractPPTXCover(tc.path); ok {
			t.Fatalf("%s should fail", tc.name)
		}
	}

	// Valid PPTX whose ZIP comment contains an embedded EOCD signature bytes sequence must pass.
	var commentBuf bytes.Buffer
	zw := zip.NewWriter(&commentBuf)
	for name, body := range map[string]string{
		"ppt/presentation.xml":            presXML,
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
	if cover, ok := extractPPTXCover(commentPath); !ok || cover.Title != "Commented Deck" || cover.SlideCount != 1 {
		t.Fatalf("commented pptx failed: ok=%v cover=%+v", ok, cover)
	}
}

func TestHandleGetWorkVersionCover_HTTP(t *testing.T) {
	t.Parallel()
	srv, _, eng, dbPath := newTestServer(t)
	eng.SetCLIEnv("http://127.0.0.1:3030", "clowder", dbPath)
	h := srv.Handler()

	pptxBytes := buildTestZIP(t, map[string]string{
		"ppt/presentation.xml":            `<p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><p:sldIdLst><p:sldId id="1" r:id="rId1"/></p:sldIdLst></p:presentation>`,
		"ppt/_rels/presentation.xml.rels": `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Target="slides/slide1.xml"/></Relationships>`,
		"ppt/slides/slide1.xml":           `<p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"><p:cSld><p:bg><p:bgPr><a:solidFill><a:srgbClr val="172E49"/></a:solidFill></p:bgPr></p:bg><p:spTree><p:sp><p:txBody><a:p><a:r><a:rPr sz="3200"/><a:t>Demo Deck</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>`,
	})

	pub1 := publishWorkHTTP(t, h, map[string]string{"slug": "demo-deck", "title": "Demo Deck"}, "demo.pptx", pptxBytes)
	var cover workVersionCover
	rec1 := getJSON(t, h, "/api/v1/works/"+pub1.Work.ID+"/versions/1/cover", &cover)
	if rec1.Header().Get("Cache-Control") != "private, max-age=31536000, immutable" || rec1.Header().Get("X-Content-Type-Options") != "nosniff" {
		t.Fatalf("unexpected headers: %+v", rec1.Header())
	}
	if cover.Kind != "pptx" || cover.SlideCount != 1 || cover.Title != "Demo Deck" || cover.BG != "#172E49" {
		t.Fatalf("unexpected cover response: %+v", cover)
	}

	pub2 := publishWorkHTTP(t, h, map[string]string{"slug": "demo-zip", "title": "Demo Zip"}, "archive.zip", []byte("zipdata"))
	var cover2 workVersionCover
	getJSON(t, h, "/api/v1/works/"+pub2.Work.ID+"/versions/1/cover", &cover2)
	if cover2.Kind != "none" {
		t.Fatalf("expected kind=none for zip, got %+v", cover2)
	}
}
