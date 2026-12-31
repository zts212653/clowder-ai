package server

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func TestPluginExternalTopicKeyAndUntrustedBridgeMessage(t *testing.T) {
	t.Parallel()
	srv, st, _, _ := newTestServer(t)

	// 1. Non-plugin externalKey is rejected.
	badReq := httptest.NewRequest(http.MethodPost, "http://127.0.0.1:3030/api/v1/topics", bytes.NewBufferString(`{"title":"bad","externalKey":"clowder:group:spoof"}`))
	badReq.RemoteAddr = "127.0.0.1:12345"
	badRec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(badRec, badReq)
	if badRec.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 for reserved externalKey, got %d: %s", badRec.Code, badRec.Body.String())
	}

	// 2. Non-loopback externalKey is rejected.
	remoteReq := httptest.NewRequest(http.MethodPost, "http://127.0.0.1:3030/api/v1/topics", bytes.NewBufferString(`{"title":"remote","externalKey":"plugin:demo:group:g1"}`))
	remoteReq.RemoteAddr = "192.168.1.50:12345"
	remoteRec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(remoteRec, remoteReq)
	if remoteRec.Code != http.StatusForbidden {
		t.Fatalf("expected 403 for non-loopback externalKey, got %d: %s", remoteRec.Code, remoteRec.Body.String())
	}

	// 3. Loopback plugin: externalKey creates and idempotently returns the same topic.
	createOnce := func() (int, store.Topic) {
		req := httptest.NewRequest(http.MethodPost, "http://127.0.0.1:3030/api/v1/topics", bytes.NewBufferString(`{"title":"Team Group","externalKey":"plugin:demo:group:g1"}`))
		req.RemoteAddr = "127.0.0.1:12345"
		rec := httptest.NewRecorder()
		srv.Handler().ServeHTTP(rec, req)
		var tp store.Topic
		_ = json.Unmarshal(rec.Body.Bytes(), &tp)
		return rec.Code, tp
	}
	code1, tp1 := createOnce()
	if code1 != http.StatusCreated || tp1.ID == "" || tp1.ExternalKey != "plugin:demo:group:g1" {
		t.Fatalf("unexpected first create: code=%d tp=%+v", code1, tp1)
	}
	if !store.IsExternalContextTopicKey(tp1.ExternalKey) || store.IsExternalPeerTopicKey(tp1.ExternalKey) {
		t.Fatalf("plugin external key should isolate private context without hiding from workspace sidebar")
	}
	code2, tp2 := createOnce()
	if code2 != http.StatusOK || tp2.ID != tp1.ID {
		t.Fatalf("expected idempotent 200 with same topic ID, got code=%d id=%s want=%s", code2, tp2.ID, tp1.ID)
	}

	// 4. Non-loopback externalEvent message is rejected.
	remoteMsg := httptest.NewRequest(http.MethodPost, "http://127.0.0.1:3030/api/v1/topics/"+tp1.ID+"/messages", bytes.NewBufferString(`{"senderName":"Bob","content":"hi","externalEvent":{"sourceId":"demo","sourceName":"Group"}}`))
	remoteMsg.RemoteAddr = "192.168.1.50:12345"
	remoteMsgRec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(remoteMsgRec, remoteMsg)
	if remoteMsgRec.Code != http.StatusForbidden {
		t.Fatalf("expected 403 for non-loopback externalEvent, got %d: %s", remoteMsgRec.Code, remoteMsgRec.Body.String())
	}

	// 5. Loopback externalEvent persists as SenderEvent, sanitizes reserved internal eventType/sourceId, and does not advance last_read_seq.
	for _, tc := range []struct {
		evType   string
		sourceID string
		wantType string
		wantSrc  string
	}{
		{"group_message", "demo", "external:group_message", "demo"},
		{"device_message", "device:my-mac", "external:device_message", "external:device:my-mac"},
		{"friend_message", "friend:peer1", "external:friend_message", "external:friend:peer1"},
		{"friend_direct", "demo", "external:friend_direct", "demo"},
		{"subtopic_return", "demo", "external:subtopic_return", "demo"},
	} {
		payload := `{"senderName":"Bob","content":"please check","externalEvent":{"sourceId":"` + tc.sourceID + `","sourceName":"Demo Group","eventType":"` + tc.evType + `"}}`
		extMsg := httptest.NewRequest(http.MethodPost, "http://127.0.0.1:3030/api/v1/topics/"+tp1.ID+"/messages", bytes.NewBufferString(payload))
		extMsg.RemoteAddr = "127.0.0.1:12345"
		extRec := httptest.NewRecorder()
		srv.Handler().ServeHTTP(extRec, extMsg)
		if extRec.Code != http.StatusCreated {
			t.Fatalf("eventType=%s: expected 201, got %d: %s", tc.evType, extRec.Code, extRec.Body.String())
		}
		var postRes engine.PostResult
		if err := json.Unmarshal(extRec.Body.Bytes(), &postRes); err != nil {
			t.Fatalf("unmarshal PostResult: %v", err)
		}
		if postRes.Message.SenderType != store.SenderEvent || postRes.Message.EventMeta == nil {
			t.Fatalf("expected SenderEvent with EventMeta, got %+v", postRes.Message)
		}
		if engine.IsReservedInternalEventType(postRes.Message.EventMeta.EventType) || postRes.Message.EventMeta.EventType != tc.wantType {
			t.Fatalf("reserved eventType %q leaked: got %q want %q", tc.evType, postRes.Message.EventMeta.EventType, tc.wantType)
		}
		if postRes.Message.EventMeta.SourceID != tc.wantSrc {
			t.Fatalf("sourceId %q not sanitized: got %q want %q", tc.sourceID, postRes.Message.EventMeta.SourceID, tc.wantSrc)
		}
	}
	updatedTopic, err := st.GetTopic(context.Background(), tp1.ID)
	if err != nil {
		t.Fatalf("GetTopic: %v", err)
	}
	if updatedTopic.LastReadSeq != 0 {
		t.Fatalf("expected externalEvent not to advance LastReadSeq, got %d", updatedTopic.LastReadSeq)
	}

	// 6. externalEvent cannot bypass into internal system topics (friend/group/device/companion).
	for _, key := range []string{
		store.GroupTopicExternalKey("g-peer"),
		store.DeviceTopicExternalKey("dev-owned"),
		store.CompanionTopicExternalKey,
	} {
		sysTp, err := st.CreateTopic(context.Background(), store.Topic{Title: "Sys " + key, ExternalKey: key}, nil)
		if err != nil {
			t.Fatalf("CreateTopic %s: %v", key, err)
		}
		spoof := httptest.NewRequest(http.MethodPost, "http://127.0.0.1:3030/api/v1/topics/"+sysTp.ID+"/messages", bytes.NewBufferString(`{"senderName":"Bob","content":"hi","externalEvent":{"sourceId":"demo","eventType":"group_message"}}`))
		spoof.RemoteAddr = "127.0.0.1:12345"
		spoofRec := httptest.NewRecorder()
		srv.Handler().ServeHTTP(spoofRec, spoof)
		if spoofRec.Code != http.StatusBadRequest {
			t.Fatalf("expected 400 when posting externalEvent to %s, got %d: %s", key, spoofRec.Code, spoofRec.Body.String())
		}
	}
}
