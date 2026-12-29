package server

import (
	"context"
	"net/http"
	"os"
	"testing"

	"github.com/meow-club/clowder-ai-air/internal/relay"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func TestAttachmentDraftReceipt(t *testing.T) {
	t.Parallel()
	srv, st, eng, _, _ := newAttachmentTestServer(t)
	h := srv.Handler()
	topic := func() string {
		tp, err := st.CreateTopic(context.Background(), store.Topic{Title: "draft"}, nil)
		if err != nil {
			t.Fatal(err)
		}
		return tp.ID
	}
	a, b := topic(), topic()
	paired := func(client string) func(*http.Request) {
		return func(r *http.Request) {
			*r = *r.WithContext(relay.WithRemoteClientID(relay.WithRemoteTunnel(r.Context()), client))
		}
	}
	const key = "capture-1234"
	lookup := func(topic string) string {
		return "/api/v1/topics/" + topic + "/attachments/" + key + "?draftReceipt=1"
	}
	p := paired("one")
	doJSON(t, h, "GET", lookup(a), nil, 204, nil, p)
	upload := func(name, data, nonce string, as func(*http.Request), status int) store.Attachment {
		rec := postMultipart(t, h, "/api/v1/attachments", map[string]string{"topicId": a},
			[]multipartFile{{name: name, data: []byte(data)}}, as, withHeader("X-Clowder-Draft-Upload", nonce))
		if rec.Code != status {
			t.Fatalf("upload status %d: %s", rec.Code, rec.Body)
		}
		var att store.Attachment
		if status == 201 {
			mustDecodeJSON(t, rec.Body.Bytes(), &att)
		}
		return att
	}
	upload("v.mp4", "video", key, withRemoteTunnel, 400)
	upload("v.mp4", "video", "../bad-id", p, 400)
	first := upload("v.mp4", "video", key, p, 201)
	upload("other.mp4", "different", key, p, 409)
	upload("v.mp4", "replaced", key, p, 409)
	doJSON(t, h, "GET", lookup(b), nil, 204, nil, p)
	doJSON(t, h, "GET", lookup(a), nil, 204, nil, paired("two"))
	doJSON(t, h, "GET", lookup(a), nil, 400, nil, withLocal)
	var receipt draftUploadReceipt
	getJSON(t, h, lookup(a), &receipt, p)
	att := receipt.Attachment
	if receipt.DraftUploadID != key || att.ID == "" || att.ID != first.ID || att.Path != "" || first.Path != "" || att.Size != 5 {
		t.Fatalf("receipt %+v, first %+v", receipt, first)
	}
	if body := getJSON(t, h, att.URL, nil, p).Body.String(); body != "video" {
		t.Fatalf("overwritten: %q", body)
	}
	dir, _ := eng.TopicAttachmentsDir(a)
	if files, err := os.ReadDir(dir); err != nil || len(files) != 1 {
		t.Fatalf("unexpected files: %v %v", files, err)
	}
	second := upload("v.mp4", "other", "capture-1235", p, 201)
	var next draftUploadReceipt
	getJSON(t, h, lookup(a), &receipt, p)
	getJSON(t, h, "/api/v1/topics/"+a+"/attachments/capture-1235?draftReceipt=1", &next, p)
	if second.ID == first.ID || next.DraftUploadID != "capture-1235" || next.Attachment.ID != second.ID ||
		receipt.DraftUploadID != key || receipt.Attachment.ID != first.ID {
		t.Fatal("two deliberate captures must stay separate")
	}
	delReq(t, h, "/api/v1/attachments/"+first.ID+"?topicId="+a, 204, p)
	doJSON(t, h, "GET", lookup(a), nil, 204, nil, p)
}

func TestAttachmentConcurrentDraftUpload(t *testing.T) {
	t.Parallel()
	srv, st, eng, _, _ := newAttachmentTestServer(t)
	h := srv.Handler()
	topic, err := st.CreateTopic(context.Background(), store.Topic{Title: "retry"}, nil)
	if err != nil {
		t.Fatal(err)
	}
	start := make(chan struct{})
	status := make(chan int, 2)
	for _, name := range []string{"first.mov", "retry.mov"} {
		go func() {
			<-start
			rec := postMultipart(t, h, "/api/v1/attachments", map[string]string{"topicId": topic.ID},
				[]multipartFile{{name: name, data: []byte("clip")}}, withRemoteTunnel,
				withHeader("X-Clowder-Draft-Upload", "same-123456"), func(r *http.Request) {
					*r = *r.WithContext(relay.WithRemoteClientID(r.Context(), "device"))
				})
			status <- rec.Code
		}()
	}
	close(start)
	first, second := <-status, <-status
	dir, _ := eng.TopicAttachmentsDir(topic.ID)
	files, err := os.ReadDir(dir)
	if (first != 201 || second != 409) && (second != 201 || first != 409) || err != nil || len(files) != 1 {
		t.Fatalf("status %d/%d files=%v err=%v", first, second, files, err)
	}
}
