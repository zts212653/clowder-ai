package server

import (
	"archive/zip"
	"encoding/binary"
	"encoding/xml"
	"errors"
	"io"
	"net/http"
	"os"
	"path"
	"path/filepath"
	"strconv"
	"strings"
)

const (
	maxPPTXCoverFileBytes  = 64 << 20
	maxPPTXCoverZIPEntries = 2048
	maxPPTXCoverXMLBytes   = 512 << 10
	maxPPTXCoverXMLDepth   = 64
	maxPPTXCoverXMLTokens  = 16000
	maxPPTXCoverTitleRunes = 160
	maxPPTXCoverSubRunes   = 200
)

type workVersionCover struct {
	Kind       string `json:"kind"`
	SlideCount int    `json:"slideCount,omitempty"`
	Title      string `json:"title,omitempty"`
	Subtitle   string `json:"subtitle,omitempty"`
	BG         string `json:"bg,omitempty"`
}

func (s *Server) handleGetWorkVersionCover(w http.ResponseWriter, r *http.Request) {
	worksRoot, err := s.engineWorksRoot()
	if err != nil {
		writeErr(w, http.StatusServiceUnavailable, err)
		return
	}
	_, ver, resolved, status, err := s.resolveWorkVersionSnapshot(r, worksRoot)
	if err != nil {
		writeErr(w, status, err)
		return
	}
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("Cache-Control", "private, max-age=31536000, immutable")
	if strings.ToLower(filepath.Ext(ver.FileName)) == ".pptx" {
		if cover, ok := extractPPTXCover(resolved); ok {
			writeJSON(w, http.StatusOK, cover)
			return
		}
	}
	writeJSON(w, http.StatusOK, workVersionCover{Kind: "none"})
}

func zipEntryCountWithinLimit(filePath string, size int64) bool {
	if size < 22 {
		return false
	}
	f, err := os.Open(filePath)
	if err != nil {
		return false
	}
	defer f.Close()
	tailLen := min(size, 65557)
	buf := make([]byte, tailLen)
	if _, err := f.ReadAt(buf, size-tailLen); err != nil {
		return false
	}
	for i := len(buf) - 22; i >= 0; i-- {
		if buf[i] != 0x50 || buf[i+1] != 0x4b || buf[i+2] != 0x05 || buf[i+3] != 0x06 {
			continue
		}
		commentLen := int(binary.LittleEndian.Uint16(buf[i+20 : i+22]))
		if i+22+commentLen != len(buf) {
			continue
		}
		n := int(binary.LittleEndian.Uint16(buf[i+10 : i+12]))
		// 0xffff signals ZIP64 EOCD; treat as over limit for cover summaries.
		return n > 0 && n != 0xffff && n <= maxPPTXCoverZIPEntries
	}
	return false
}

func extractPPTXCover(filePath string) (workVersionCover, bool) {
	info, err := os.Stat(filePath)
	if err != nil || info.IsDir() || info.Size() <= 0 || info.Size() > maxPPTXCoverFileBytes || !zipEntryCountWithinLimit(filePath, info.Size()) {
		return workVersionCover{}, false
	}
	zr, err := zip.OpenReader(filePath)
	if err != nil {
		return workVersionCover{}, false
	}
	defer zr.Close()
	if len(zr.File) == 0 || len(zr.File) > maxPPTXCoverZIPEntries {
		return workVersionCover{}, false
	}
	entries := make(map[string]*zip.File, len(zr.File))
	for _, f := range zr.File {
		if name, ok := cleanZipEntryPath(f.Name); ok {
			entries[name] = f
		}
	}
	presBytes, err := readZipXMLBounded(entries["ppt/presentation.xml"])
	if err != nil {
		return workVersionCover{}, false
	}
	slideCount, firstRelID, err := parsePresentationXML(presBytes)
	if err != nil || slideCount <= 0 || firstRelID == "" {
		return workVersionCover{}, false
	}
	relsBytes, err := readZipXMLBounded(entries["ppt/_rels/presentation.xml.rels"])
	if err != nil {
		return workVersionCover{}, false
	}
	slidePath, err := parseFirstSlideTarget(relsBytes, firstRelID)
	if err != nil || slidePath == "" {
		return workVersionCover{}, false
	}
	slideBytes, err := readZipXMLBounded(entries[slidePath])
	if err != nil {
		return workVersionCover{}, false
	}
	title, subtitle, bg, err := parseSlideCoverXML(slideBytes)
	if err != nil || (title == "" && subtitle == "" && bg == "") {
		return workVersionCover{}, false
	}
	return workVersionCover{Kind: "pptx", SlideCount: slideCount, Title: title, Subtitle: subtitle, BG: bg}, true
}

func cleanZipEntryPath(raw string) (string, bool) {
	if raw == "" || strings.ContainsAny(raw, "\\\x00") {
		return "", false
	}
	cleaned := path.Clean(strings.TrimPrefix(raw, "/"))
	if cleaned == "." || cleaned == "" || cleaned == ".." || strings.HasPrefix(cleaned, "../") || strings.HasPrefix(cleaned, "/") {
		return "", false
	}
	return cleaned, true
}

func readZipXMLBounded(f *zip.File) ([]byte, error) {
	if f == nil {
		return nil, os.ErrNotExist
	}
	if f.UncompressedSize64 > maxPPTXCoverXMLBytes {
		return nil, errors.New("xml entry too large")
	}
	rc, err := f.Open()
	if err != nil {
		return nil, err
	}
	defer rc.Close()
	data, err := io.ReadAll(io.LimitReader(rc, maxPPTXCoverXMLBytes+1))
	if err != nil || len(data) > maxPPTXCoverXMLBytes {
		if err != nil {
			return nil, err
		}
		return nil, errors.New("xml entry exceeded limit")
	}
	return data, nil
}

type boundedXML struct {
	dec    *xml.Decoder
	depth  int
	tokens int
}

func newBoundedXML(data []byte) *boundedXML {
	dec := xml.NewDecoder(strings.NewReader(string(data)))
	dec.Strict = true
	return &boundedXML{dec: dec}
}

func (b *boundedXML) next() (xml.Token, error) {
	tok, err := b.dec.Token()
	if err != nil {
		return nil, err
	}
	b.tokens++
	if b.tokens > maxPPTXCoverXMLTokens {
		return nil, errors.New("xml token limit exceeded")
	}
	if _, ok := tok.(xml.StartElement); ok {
		b.depth++
		if b.depth > maxPPTXCoverXMLDepth {
			return nil, errors.New("xml depth limit exceeded")
		}
	} else if _, ok := tok.(xml.EndElement); ok && b.depth > 0 {
		b.depth--
	}
	return tok, nil
}

func xmlAttr(attrs []xml.Attr, local string) string {
	for _, a := range attrs {
		if a.Name.Local == local {
			return strings.TrimSpace(a.Value)
		}
	}
	return ""
}

func parsePresentationXML(data []byte) (int, string, error) {
	bx, inList, count, firstRelID := newBoundedXML(data), false, 0, ""
	for {
		tok, err := bx.next()
		if err == io.EOF {
			return count, firstRelID, nil
		}
		if err != nil {
			return 0, "", err
		}
		switch t := tok.(type) {
		case xml.StartElement:
			if t.Name.Local == "sldIdLst" {
				inList = true
			} else if inList && t.Name.Local == "sldId" {
				count++
				for _, a := range t.Attr {
					if firstRelID == "" && a.Name.Local == "id" && (strings.HasPrefix(a.Name.Space, "http") || a.Name.Space == "r") {
						firstRelID = strings.TrimSpace(a.Value)
					}
				}
			}
		case xml.EndElement:
			if t.Name.Local == "sldIdLst" {
				inList = false
			}
		}
	}
}

func parseFirstSlideTarget(data []byte, relID string) (string, error) {
	bx := newBoundedXML(data)
	for {
		tok, err := bx.next()
		if err == io.EOF {
			return "", os.ErrNotExist
		}
		if err != nil {
			return "", err
		}
		st, ok := tok.(xml.StartElement)
		if !ok || st.Name.Local != "Relationship" || xmlAttr(st.Attr, "Id") != relID {
			continue
		}
		target, mode := xmlAttr(st.Attr, "Target"), xmlAttr(st.Attr, "TargetMode")
		if strings.EqualFold(mode, "External") || target == "" || strings.ContainsAny(target, ":\\") {
			return "", errors.New("unsafe slide target")
		}
		candidate := path.Join("ppt", target)
		if strings.HasPrefix(target, "/") {
			candidate = strings.TrimPrefix(target, "/")
		}
		cleaned, ok := cleanZipEntryPath(candidate)
		if !ok || !strings.HasPrefix(cleaned, "ppt/") || !strings.HasSuffix(strings.ToLower(cleaned), ".xml") {
			return "", errors.New("invalid slide target path")
		}
		return cleaned, nil
	}
}

type slideTextShape struct {
	text           string
	maxFontSize    int
	isTitle, isSub bool
}

func parseSlideCoverXML(data []byte) (title, subtitle, bg string, err error) {
	bx := newBoundedXML(data)
	var bgD, spD, txD, pD, tD int
	var inBgPr, inSolid bool
	var shapes []slideTextShape
	var cur slideTextShape
	var curPara strings.Builder
	var curParas []string
	for {
		tok, decErr := bx.next()
		if decErr == io.EOF {
			break
		}
		if decErr != nil {
			return "", "", "", decErr
		}
		d := bx.depth
		switch t := tok.(type) {
		case xml.StartElement:
			switch t.Name.Local {
			case "bg":
				if bg == "" && bgD == 0 {
					bgD = d
				}
			case "bgPr":
				inBgPr = inBgPr || bgD > 0
			case "solidFill":
				inSolid = inSolid || inBgPr
			case "srgbClr":
				if inSolid && bg == "" {
					if norm, ok := normalizeHexColor(xmlAttr(t.Attr, "val")); ok {
						bg = norm
					}
				}
			case "sp":
				if spD == 0 {
					spD, cur, curParas = d, slideTextShape{}, nil
				}
			case "ph":
				if spD > 0 && txD == 0 {
					pt := xmlAttr(t.Attr, "type")
					cur.isTitle = cur.isTitle || pt == "title" || pt == "ctrTitle"
					cur.isSub = cur.isSub || pt == "subTitle"
				}
			case "txBody":
				if spD > 0 && txD == 0 {
					txD = d
				}
			case "p":
				if txD > 0 && pD == 0 {
					pD = d
					curPara.Reset()
				}
			case "rPr", "defRPr", "endParaRPr":
				if txD > 0 {
					if sz, ce := strconv.Atoi(xmlAttr(t.Attr, "sz")); ce == nil && sz > cur.maxFontSize {
						cur.maxFontSize = sz
					}
				}
			case "t":
				if pD > 0 && tD == 0 {
					tD = d
				}
			}
		case xml.CharData:
			if tD > 0 && curPara.Len() < 1024 {
				curPara.Write(t)
			}
		case xml.EndElement:
			switch endD := d + 1; {
			case t.Name.Local == "t" && tD == endD:
				tD = 0
			case t.Name.Local == "p" && pD == endD:
				pD = 0
				if line := strings.Join(strings.Fields(curPara.String()), " "); line != "" {
					curParas = append(curParas, line)
				}
			case t.Name.Local == "txBody" && txD == endD:
				txD = 0
			case t.Name.Local == "sp" && spD == endD:
				spD = 0
				if merged := joinCoverParas(curParas); merged != "" {
					cur.text = merged
					shapes = append(shapes, cur)
				}
			case t.Name.Local == "solidFill":
				inSolid = false
			case t.Name.Local == "bgPr":
				inBgPr = false
			case t.Name.Local == "bg" && bgD == endD:
				bgD = 0
			}
		}
	}
	pick := func(skip int, prefer func(slideTextShape) bool) int {
		bestIdx, bestSz := -1, -1
		for i, sh := range shapes {
			if skip >= 0 && (i == skip || sh.text == shapes[skip].text) {
				continue
			}
			if prefer(sh) {
				return i
			}
			if sh.maxFontSize > bestSz {
				bestIdx, bestSz = i, sh.maxFontSize
			}
		}
		return bestIdx
	}
	if ti := pick(-1, func(sh slideTextShape) bool { return sh.isTitle }); ti >= 0 {
		title = truncateRunes(shapes[ti].text, maxPPTXCoverTitleRunes)
		if si := pick(ti, func(sh slideTextShape) bool { return sh.isSub }); si >= 0 {
			subtitle = truncateRunes(shapes[si].text, maxPPTXCoverSubRunes)
		}
	}
	return title, subtitle, bg, nil
}

func joinCoverParas(paras []string) string {
	var b strings.Builder
	for _, p := range paras {
		if p = strings.TrimSpace(p); p == "" {
			continue
		}
		if b.Len() > 0 && b.String()[b.Len()-1] < 0x80 && p[0] < 0x80 {
			b.WriteByte(' ')
		}
		b.WriteString(p)
	}
	return b.String()
}

func normalizeHexColor(raw string) (string, bool) {
	s := strings.TrimPrefix(strings.TrimSpace(raw), "#")
	if len(s) != 6 {
		return "", false
	}
	for i := 0; i < 6; i++ {
		if c := s[i]; !((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f') || (c >= 'A' && c <= 'F')) {
			return "", false
		}
	}
	return "#" + strings.ToUpper(s), true
}
