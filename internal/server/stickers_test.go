package server

import (
	"bytes"
	"context"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/meow-club/clowder-ai-air/internal/relay"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func TestStickersLifecycleDedupSecurityAndAttach(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	srv, st, _, _, dbPath := newAttachmentTestServer(t)
	h := srv.Handler()
	tp, err := st.CreateTopic(ctx, store.Topic{Title: "表情包测试"}, nil)
	if err != nil {
		t.Fatalf("create topic: %v", err)
	}

	// 1. Reject non-raster / SVG uploads (security boundary)
	badSVG := postMultipart(t, h, "/api/v1/stickers", nil, []multipartFile{{
		name: "evil.svg",
		data: []byte(`<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>`),
	}})
	if badSVG.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 for svg sticker, got %d: %s", badSVG.Code, badSVG.Body.String())
	}

	// 2. Upload valid PNG sticker + verify deduplication on identical bytes
	up1 := postMultipart(t, h, "/api/v1/stickers", map[string]string{"name": "LGTM举牌"}, []multipartFile{{
		name: "lgtm.png",
		data: test1x1PNG,
	}})
	if up1.Code != http.StatusCreated {
		t.Fatalf("upload sticker status=%d body=%s", up1.Code, up1.Body.String())
	}
	var upResp1 struct {
		Sticker   LocalSticker `json:"sticker"`
		Duplicate bool         `json:"duplicate"`
	}
	mustDecodeJSON(t, up1.Body.Bytes(), &upResp1)
	if upResp1.Duplicate || upResp1.Sticker.ID == "" || upResp1.Sticker.MimeType != "image/png" {
		t.Fatalf("unexpected upload resp: %+v", upResp1)
	}

	upDup := postMultipart(t, h, "/api/v1/stickers", nil, []multipartFile{{name: "dup.png", data: test1x1PNG}})
	if upDup.Code != http.StatusOK {
		t.Fatalf("dup upload status=%d body=%s", upDup.Code, upDup.Body.String())
	}
	var upRespDup struct {
		Sticker   LocalSticker `json:"sticker"`
		Duplicate bool         `json:"duplicate"`
	}
	mustDecodeJSON(t, upDup.Body.Bytes(), &upRespDup)
	if !upRespDup.Duplicate || upRespDup.Sticker.ID != upResp1.Sticker.ID {
		t.Fatalf("expected dedup hit, got %+v", upRespDup)
	}

	// 3. Serve sticker file with strict security headers
	getFile := doJSON(t, h, http.MethodGet, upResp1.Sticker.URL, nil, http.StatusOK, nil)
	if getFile.Header().Get("Content-Type") != "image/png" || getFile.Header().Get("X-Content-Type-Options") != "nosniff" {
		t.Fatalf("unexpected sticker file headers: %v", getFile.Header())
	}
	if !bytes.Equal(getFile.Body.Bytes(), test1x1PNG) {
		t.Fatalf("served sticker bytes mismatch")
	}

	// 4. Save second sticker from an existing chat image attachment (and reject arbitrary paths)
	gifBytes := []byte("GIF89a\x01\x00\x01\x00\x80\x00\x00\x00\x00\x00\xff\xff\xff!\xf9\x04\x01\x00\x00\x00\x00,\x00\x00\x00\x00\x01\x00\x01\x00\x00\x02\x02D\x01\x00;")
	upAtt := uploadMultipartFile(t, h, tp.ID, "funny.gif", gifBytes)
	if upAtt.Code != http.StatusCreated {
		t.Fatalf("upload topic gif status=%d", upAtt.Code)
	}
	var topicAtt store.Attachment
	mustDecodeJSON(t, upAtt.Body.Bytes(), &topicAtt)
	if topicAtt.IsSticker {
		t.Fatalf("plain attachment must not be marked IsSticker")
	}

	doJSON(t, h, http.MethodPost, "/api/v1/stickers/from-attachment", map[string]string{
		"url": "/etc/passwd",
	}, http.StatusBadRequest, nil)

	var fromResp struct {
		Sticker LocalSticker `json:"sticker"`
	}
	doJSON(t, h, http.MethodPost, "/api/v1/stickers/from-attachment", map[string]string{
		"url":  topicAtt.URL,
		"name": "动图表情",
	}, http.StatusCreated, &fromResp)
	if fromResp.Sticker.MimeType != "image/gif" {
		t.Fatalf("expected gif sticker, got %+v", fromResp.Sticker)
	}

	// 5. Pin original sticker back to index 0
	var pinResp struct {
		Stickers []LocalSticker `json:"stickers"`
	}
	doJSON(t, h, http.MethodPost, "/api/v1/stickers/"+upResp1.Sticker.ID+"/pin", nil, http.StatusOK, &pinResp)
	if len(pinResp.Stickers) != 2 || pinResp.Stickers[0].ID != upResp1.Sticker.ID {
		t.Fatalf("expected pinned sticker first, got %+v", pinResp.Stickers)
	}

	// 6. Attach favorite sticker to topic & verify IsSticker survives message commit
	var attached store.Attachment
	doJSON(t, h, http.MethodPost, "/api/v1/stickers/"+upResp1.Sticker.ID+"/attach", map[string]string{
		"topicId": tp.ID,
	}, http.StatusCreated, &attached)
	if !attached.IsImage || !attached.IsSticker || !strings.HasPrefix(attached.ID, stickerAttachmentIDPrefix) {
		t.Fatalf("expected IsSticker attachment, got %+v", attached)
	}
	committed, err := srv.resolveAndCommitAttachments(tp.ID, []string{attached.ID})
	if err != nil || len(committed) != 1 || !committed[0].IsSticker {
		t.Fatalf("expected committed sticker attachment, err=%v got=%+v", err, committed)
	}

	// 7. Delete sticker & confirm backing file removed
	fileOnDisk := filepath.Join(dbPath+".stickers", "files", upResp1.Sticker.SHA256+".png")
	if _, err := os.Stat(fileOnDisk); err != nil {
		t.Fatalf("expected sticker file on disk: %v", err)
	}
	doJSON(t, h, http.MethodDelete, "/api/v1/stickers/"+upResp1.Sticker.ID, nil, http.StatusOK, nil)
	if _, err := os.Stat(fileOnDisk); !os.IsNotExist(err) {
		t.Fatalf("expected deleted sticker file removed, stat err=%v", err)
	}

	// 8. Remote tunnel allowlist covers /emotes and /api/v1/stickers*
	for _, tc := range []struct {
		method, path string
		want         bool
	}{
		{"GET", "/emotes/cozy-cat/smile.webp", true},
		{"POST", "/emotes/cozy-cat/smile.webp", false},
		{"GET", "/api/v1/stickers", true},
		{"POST", "/api/v1/stickers", true},
		{"POST", "/api/v1/stickers/from-attachment", true},
		{"GET", "/api/v1/stickers/st_abc/file", true},
		{"POST", "/api/v1/stickers/st_abc/attach", true},
		{"POST", "/api/v1/stickers/st_abc/pin", true},
		{"DELETE", "/api/v1/stickers/st_abc", true},
		{"DELETE", "/api/v1/stickers/st_abc/file", false},
	} {
		if got := relay.IsAllowedRemoteRequest(tc.method, tc.path); got != tc.want {
			t.Errorf("IsAllowedRemoteRequest(%s %s) = %v, want %v", tc.method, tc.path, got, tc.want)
		}
	}
}

func TestFriendAttachmentStickerPrefixAndMIMEConsistency(t *testing.T) {
	t.Parallel()
	dir := t.TempDir()
	uid := "11111111-2222-3333-4444-555555555555"

	name, isStk := parseFriendAttachmentPrefix(filepath.Join(dir, "stk_"+uid+"__my__cat.png"))
	if name != "my__cat.png" || !isStk {
		t.Fatalf("parseFriendAttachmentPrefix(stk) = (%q, %v), want (my__cat.png, true)", name, isStk)
	}
	name, isStk = parseFriendAttachmentPrefix(filepath.Join(dir, uid+"__photo.png"))
	if name != "photo.png" || isStk {
		t.Fatalf("parseFriendAttachmentPrefix(plain) = (%q, %v), want (photo.png, false)", name, isStk)
	}

	pngPath := filepath.Join(dir, "stk_"+uid+"__cat.png")
	if err := os.WriteFile(pngPath, test1x1PNG, 0o600); err != nil {
		t.Fatal(err)
	}
	att := inspectFriendAttachment("stk_"+uid, "cat.png", pngPath, "tp_1")
	if !att.IsImage || !att.IsSticker {
		t.Fatalf("expected valid PNG sticker to keep IsSticker=true, got %+v", att)
	}

	svgPath := filepath.Join(dir, "stk_"+uid+"__evil.svg")
	if err := os.WriteFile(svgPath, []byte(`<svg xmlns="http://www.w3.org/2000/svg"></svg>`), 0o600); err != nil {
		t.Fatal(err)
	}
	bad := inspectFriendAttachment("stk_"+uid, "evil.svg", svgPath, "tp_1")
	if bad.IsImage || bad.IsSticker {
		t.Fatalf("SVG must never be marked IsImage or IsSticker, got %+v", bad)
	}
}
