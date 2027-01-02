package relay

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

func doSignedRoomReq(t *testing.T, baseURL string, id *IdentityKey, method, path string, body []byte) *http.Response {
	t.Helper()
	var bodyReader io.Reader
	bodyHash := ""
	if body != nil {
		bodyReader = bytes.NewReader(body)
		sum := sha256.Sum256(body)
		bodyHash = hex.EncodeToString(sum[:])
	}
	req, err := http.NewRequest(method, baseURL+path, bodyReader)
	if err != nil {
		t.Fatalf("new request: %v", err)
	}
	if err := SignRoomRequest(req, id, bodyHash); err != nil {
		t.Fatalf("sign request: %v", err)
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("do %s %s: %v", method, path, err)
	}
	return resp
}

func TestRelayRoomsOwnerlessLifecycleAndFiles(t *testing.T) {
	t.Parallel()

	roomsDir := t.TempDir()
	hub := NewHub("", nil, "test-rooms")
	if err := hub.EnableRooms(roomsDir, RoomStoreOptions{
		MaxFileBytes: 1024,
		MaxBlobQuota: 1500,
		FileTTL:      time.Hour,
	}); err != nil {
		t.Fatalf("enable rooms: %v", err)
	}
	defer hub.Close()

	srv := httptest.NewServer(hub.Handler())
	defer srv.Close()

	idA, err := GenerateIdentityKey()
	if err != nil {
		t.Fatal(err)
	}
	idB, err := GenerateIdentityKey()
	if err != nil {
		t.Fatal(err)
	}
	idC, err := GenerateIdentityKey()
	if err != nil {
		t.Fatal(err)
	}

	// 1. A creates a room.
	resp := doSignedRoomReq(t, srv.URL, idA, http.MethodPost, "/relay/rooms", []byte(`{}`))
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("create room status = %d", resp.StatusCode)
	}
	var created RoomSummary
	if err := json.NewDecoder(resp.Body).Decode(&created); err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if created.RoomID == "" || len(created.Members) != 1 || created.Members[0].DeviceID != idA.DeviceID() {
		t.Fatalf("unexpected created summary: %+v", created)
	}

	// 2. Non-member C is rejected with 403.
	resp = doSignedRoomReq(t, srv.URL, idC, http.MethodGet, "/relay/rooms/"+created.RoomID+"/messages", nil)
	resp.Body.Close()
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("non-member sync status = %d, want 403", resp.StatusCode)
	}

	// 3. A invites B with a sealed invite; B discovers it via /relay/rooms/mine.
	addBody, _ := json.Marshal(map[string]string{
		"deviceId":     idB.DeviceID(),
		"signPub":      B64U(idB.PublicBytes()),
		"sealedInvite": "opaque-sealed-invite-for-b",
	})
	resp = doSignedRoomReq(t, srv.URL, idA, http.MethodPost, "/relay/rooms/"+created.RoomID+"/members", addBody)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("add B status = %d", resp.StatusCode)
	}
	resp.Body.Close()

	resp = doSignedRoomReq(t, srv.URL, idB, http.MethodGet, "/relay/rooms/mine", nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("B list mine status = %d", resp.StatusCode)
	}
	var mineResp struct {
		Rooms []RoomSummary `json:"rooms"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&mineResp); err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if len(mineResp.Rooms) != 1 || mineResp.Rooms[0].SealedInvite != "opaque-sealed-invite-for-b" {
		t.Fatalf("unexpected B rooms: %+v", mineResp.Rooms)
	}

	// 4. Ownerless: B can equally invite C.
	addC, _ := json.Marshal(map[string]string{
		"deviceId": idC.DeviceID(),
		"signPub":  B64U(idC.PublicBytes()),
	})
	resp = doSignedRoomReq(t, srv.URL, idB, http.MethodPost, "/relay/rooms/"+created.RoomID+"/members", addC)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("B invite C status = %d", resp.StatusCode)
	}
	resp.Body.Close()

	// 5. Idempotent message append + incremental sync.
	msgPayload, _ := json.Marshal(map[string]any{
		"msgId": "msg-1",
		"epoch": 1,
		"ct":    B64U([]byte("encrypted-hello")),
	})
	resp = doSignedRoomReq(t, srv.URL, idA, http.MethodPost, "/relay/rooms/"+created.RoomID+"/messages", msgPayload)
	var rec1 RoomMessageRecord
	_ = json.NewDecoder(resp.Body).Decode(&rec1)
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK || rec1.Seq != 1 {
		t.Fatalf("send msg1 status=%d seq=%d", resp.StatusCode, rec1.Seq)
	}
	// Duplicate msgId returns same seq.
	resp = doSignedRoomReq(t, srv.URL, idA, http.MethodPost, "/relay/rooms/"+created.RoomID+"/messages", msgPayload)
	var recDup RoomMessageRecord
	_ = json.NewDecoder(resp.Body).Decode(&recDup)
	resp.Body.Close()
	if recDup.Seq != 1 {
		t.Fatalf("duplicate msgId got seq=%d, want 1", recDup.Seq)
	}

	// C syncs afterSeq=0.
	resp = doSignedRoomReq(t, srv.URL, idC, http.MethodGet, "/relay/rooms/"+created.RoomID+"/messages?afterSeq=0", nil)
	var syncResp struct {
		Messages []RoomMessageRecord `json:"messages"`
		Members  []RoomMemberRecord  `json:"members"`
	}
	_ = json.NewDecoder(resp.Body).Decode(&syncResp)
	resp.Body.Close()
	if len(syncResp.Messages) != 1 || len(syncResp.Members) != 3 {
		t.Fatalf("unexpected sync: msgs=%d members=%d", len(syncResp.Messages), len(syncResp.Members))
	}

	// 6. Encrypted file upload / download + size cap + LRU eviction.
	// CGF2CipherSize(1024) is clamped by MaxBlobQuota=1500, so 1501B must return 413.
	tooBig := bytes.Repeat([]byte("x"), 1501)
	resp = doSignedRoomReq(t, srv.URL, idA, http.MethodPost, "/relay/rooms/"+created.RoomID+"/files", tooBig)
	resp.Body.Close()
	if resp.StatusCode != http.StatusRequestEntityTooLarge {
		t.Fatalf("oversize upload status = %d, want 413", resp.StatusCode)
	}

	blob1 := bytes.Repeat([]byte("a"), 900)
	resp = doSignedRoomReq(t, srv.URL, idA, http.MethodPost, "/relay/rooms/"+created.RoomID+"/files", blob1)
	var f1 RoomFileMeta
	_ = json.NewDecoder(resp.Body).Decode(&f1)
	resp.Body.Close()
	if resp.StatusCode != http.StatusCreated || f1.FileID == "" {
		t.Fatalf("upload blob1 failed: status=%d meta=%+v", resp.StatusCode, f1)
	}

	// B downloads blob1 and gets exact bytes.
	resp = doSignedRoomReq(t, srv.URL, idB, http.MethodGet, "/relay/rooms/"+created.RoomID+"/files/"+f1.FileID, nil)
	got1, _ := io.ReadAll(resp.Body)
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK || !bytes.Equal(got1, blob1) {
		t.Fatalf("download blob1 mismatch: status=%d len=%d", resp.StatusCode, len(got1))
	}

	// Uploading blob2 (900B) exceeds 1500B room quota -> blob1 evicted by LRU.
	blob2 := bytes.Repeat([]byte("b"), 900)
	resp = doSignedRoomReq(t, srv.URL, idB, http.MethodPost, "/relay/rooms/"+created.RoomID+"/files", blob2)
	var f2 RoomFileMeta
	_ = json.NewDecoder(resp.Body).Decode(&f2)
	resp.Body.Close()
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("upload blob2 status = %d", resp.StatusCode)
	}
	resp = doSignedRoomReq(t, srv.URL, idB, http.MethodGet, "/relay/rooms/"+created.RoomID+"/files/"+f1.FileID, nil)
	resp.Body.Close()
	if resp.StatusCode != http.StatusNotFound {
		t.Fatalf("expected evicted blob1 to return 404, got %d", resp.StatusCode)
	}

	// 7. A, B, C all leave -> room auto-dissolves and blob directory is removed.
	for i, id := range []*IdentityKey{idA, idB, idC} {
		resp = doSignedRoomReq(t, srv.URL, id, http.MethodDelete, "/relay/rooms/"+created.RoomID+"/members/me", nil)
		var leaveRes struct {
			Dissolved bool `json:"dissolved"`
		}
		_ = json.NewDecoder(resp.Body).Decode(&leaveRes)
		resp.Body.Close()
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("member %d leave status = %d", i, resp.StatusCode)
		}
		wantDissolved := (i == 2)
		if leaveRes.Dissolved != wantDissolved {
			t.Fatalf("member %d dissolved=%v, want %v", i, leaveRes.Dissolved, wantDissolved)
		}
	}

	// After leaving, A is rejected and blob directory on disk is gone.
	resp = doSignedRoomReq(t, srv.URL, idA, http.MethodGet, "/relay/rooms/"+created.RoomID+"/messages", nil)
	resp.Body.Close()
	if resp.StatusCode != http.StatusNotFound {
		t.Fatalf("after dissolve sync status = %d, want 404", resp.StatusCode)
	}
	if _, err := os.Stat(filepath.Join(roomsDir, "blobs", created.RoomID)); !os.IsNotExist(err) {
		t.Fatalf("expected room blob dir removed on dissolve, err=%v", err)
	}
}

func TestRelayRoomsSecurityHardening(t *testing.T) {
	t.Parallel()

	roomsDir := t.TempDir()
	hub := NewHub("", nil, "test-rooms-security")
	if err := hub.EnableRooms(roomsDir); err != nil {
		t.Fatalf("enable rooms: %v", err)
	}
	defer hub.Close()

	srv := httptest.NewServer(hub.Handler())
	defer srv.Close()

	idA, err := GenerateIdentityKey()
	if err != nil {
		t.Fatal(err)
	}
	idB, err := GenerateIdentityKey()
	if err != nil {
		t.Fatal(err)
	}

	// Create room as A.
	resp := doSignedRoomReq(t, srv.URL, idA, http.MethodPost, "/relay/rooms", []byte(`{}`))
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("create room status = %d", resp.StatusCode)
	}
	var created RoomSummary
	if err := json.NewDecoder(resp.Body).Decode(&created); err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()

	// P2-1: Exact signature replay must be rejected (401) on both write and read endpoints.
	msgBytes := []byte(`{"msgId":"gm_replay_1","epoch":1,"ct":"YWJj"}`)
	msgSum := sha256.Sum256(msgBytes)
	msgHash := hex.EncodeToString(msgSum[:])
	req1, _ := http.NewRequest(http.MethodPost, srv.URL+"/relay/rooms/"+created.RoomID+"/messages", bytes.NewReader(msgBytes))
	if err := SignRoomRequest(req1, idA, msgHash); err != nil {
		t.Fatal(err)
	}
	replayHeaders := req1.Header.Clone()
	r1, err := http.DefaultClient.Do(req1)
	if err != nil {
		t.Fatal(err)
	}
	r1.Body.Close()
	if r1.StatusCode != http.StatusOK {
		t.Fatalf("first signed request status = %d, want 200", r1.StatusCode)
	}

	req2, _ := http.NewRequest(http.MethodPost, srv.URL+"/relay/rooms/"+created.RoomID+"/messages", bytes.NewReader(msgBytes))
	req2.Header = replayHeaders.Clone()
	r2, err := http.DefaultClient.Do(req2)
	if err != nil {
		t.Fatal(err)
	}
	r2.Body.Close()
	if r2.StatusCode != http.StatusUnauthorized {
		t.Fatalf("replayed signed request status = %d, want 401", r2.StatusCode)
	}

	// P2-2a: Single-member rooms cannot upload files (prevents free single-party cloud-drive abuse).
	soloPayload := []byte("solo-file")
	soloResp := doSignedRoomReq(t, srv.URL, idA, http.MethodPost, "/relay/rooms/"+created.RoomID+"/files", soloPayload)
	soloResp.Body.Close()
	if soloResp.StatusCode != http.StatusForbidden {
		t.Fatalf("single-member upload status = %d, want 403", soloResp.StatusCode)
	}

	// P2-3: RoomStore.AddMember must NOT overwrite an existing member's sealed_invite.
	addB, _ := json.Marshal(map[string]string{
		"deviceId":     idB.DeviceID(),
		"signPub":      B64U(idB.PublicBytes()),
		"sealedInvite": "initial-invite-for-b",
	})
	resp = doSignedRoomReq(t, srv.URL, idA, http.MethodPost, "/relay/rooms/"+created.RoomID+"/members", addB)
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("add B status = %d", resp.StatusCode)
	}

	// P2-2b: File upload requires valid X-Clowder-Body-Sha256 and leaves ZERO orphaned files or DB rows on mismatch.
	noHashReq, _ := http.NewRequest(http.MethodPost, srv.URL+"/relay/rooms/"+created.RoomID+"/files", bytes.NewReader([]byte("payload")))
	if err := SignRoomRequest(noHashReq, idA, ""); err != nil {
		t.Fatal(err)
	}
	rNoHash, err := http.DefaultClient.Do(noHashReq)
	if err != nil {
		t.Fatal(err)
	}
	rNoHash.Body.Close()
	if rNoHash.StatusCode != http.StatusBadRequest {
		t.Fatalf("upload without body hash status = %d, want 400", rNoHash.StatusCode)
	}

	wrongHash := hex.EncodeToString(make([]byte, 32))
	badHashReq, _ := http.NewRequest(http.MethodPost, srv.URL+"/relay/rooms/"+created.RoomID+"/files", bytes.NewReader([]byte("actual-body-bytes")))
	if err := SignRoomRequest(badHashReq, idA, wrongHash); err != nil {
		t.Fatal(err)
	}
	rBadHash, err := http.DefaultClient.Do(badHashReq)
	if err != nil {
		t.Fatal(err)
	}
	rBadHash.Body.Close()
	if rBadHash.StatusCode != http.StatusBadRequest {
		t.Fatalf("upload with mismatched hash status = %d, want 400", rBadHash.StatusCode)
	}
	// Verify zero orphaned DB rows and zero orphaned blob files on disk.
	var dbFileCount int
	if err := hub.rooms.db.QueryRow(`SELECT COUNT(*) FROM room_files WHERE room_id = ?`, created.RoomID).Scan(&dbFileCount); err != nil {
		t.Fatal(err)
	}
	if dbFileCount != 0 {
		t.Fatalf("orphaned room_files rows = %d, want 0", dbFileCount)
	}
	if entries, err := os.ReadDir(filepath.Join(roomsDir, "blobs", created.RoomID)); err == nil && len(entries) != 0 {
		t.Fatalf("orphaned blob files on disk = %d, want 0", len(entries))
	}
	// B tries to overwrite existing member A's sealed_invite (which is empty because A created the room).
	overwriteA, _ := json.Marshal(map[string]string{
		"deviceId":     idA.DeviceID(),
		"signPub":      B64U(idA.PublicBytes()),
		"sealedInvite": "OVERWRITTEN_BY_B",
	})
	resp = doSignedRoomReq(t, srv.URL, idB, http.MethodPost, "/relay/rooms/"+created.RoomID+"/members", overwriteA)
	var ovRes struct {
		Added bool `json:"added"`
	}
	_ = json.NewDecoder(resp.Body).Decode(&ovRes)
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK || ovRes.Added {
		t.Fatalf("overwrite existing member status=%d added=%v, want 200/false", resp.StatusCode, ovRes.Added)
	}
	var aInvite string
	if err := hub.rooms.db.QueryRow(`SELECT sealed_invite FROM room_members WHERE room_id = ? AND device_id = ?`, created.RoomID, idA.DeviceID()).Scan(&aInvite); err != nil {
		t.Fatal(err)
	}
	if aInvite != "" {
		t.Fatalf("member A sealed_invite was overwritten to %q, want empty", aInvite)
	}
	// B also cannot overwrite its own or another existing member's sealed_invite.
	overwriteB, _ := json.Marshal(map[string]string{
		"deviceId":     idB.DeviceID(),
		"signPub":      B64U(idB.PublicBytes()),
		"sealedInvite": "OVERWRITTEN_B",
	})
	resp = doSignedRoomReq(t, srv.URL, idA, http.MethodPost, "/relay/rooms/"+created.RoomID+"/members", overwriteB)
	resp.Body.Close()
	var bInvite string
	if err := hub.rooms.db.QueryRow(`SELECT sealed_invite FROM room_members WHERE room_id = ? AND device_id = ?`, created.RoomID, idB.DeviceID()).Scan(&bInvite); err != nil {
		t.Fatal(err)
	}
	if bInvite != "initial-invite-for-b" {
		t.Fatalf("member B sealed_invite was overwritten to %q, want initial-invite-for-b", bInvite)
	}
}

func TestRelayHardeningQuotasWatermarksAndMetadata(t *testing.T) {
	t.Parallel()

	roomsDir := t.TempDir()
	hub := NewHub("", nil, "test-hardening")
	if err := hub.EnableRooms(roomsDir, RoomStoreOptions{
		MaxFileBytes:      1024,
		MaxBlobQuota:      2048,
		MaxTotalBlobBytes: 1500, // global cap across all rooms & peer files
		MaxRoomsPerDevice: 2,
		FileTTL:           time.Hour,
		PeerFileTTL:       time.Hour,
	}); err != nil {
		t.Fatalf("enable rooms: %v", err)
	}
	defer hub.Close()
	hub.SetRoomRateLimits(RoomRateLimitOptions{
		CreatePerIPHour:  10,
		CreatePerDevHour: 10,
		MsgPerDevMin:     20,
		UploadPerIPMin:   20,
		UploadBytesPerIP: 2400, // allows two 900B uploads, blocks third even from new deviceId
	})

	srv := httptest.NewServer(hub.Handler())
	defer srv.Close()

	idA, _ := GenerateIdentityKey()
	idB, _ := GenerateIdentityKey()
	idC, _ := GenerateIdentityKey()
	_ = hub.mailbox.UpsertPeerKeyWithProto(context.Background(), idB.DeviceID(), B64U(idB.PublicBytes()), RelayProtoVersion)
	_ = hub.mailbox.UpsertPeerKeyWithProto(context.Background(), idC.DeviceID(), B64U(idC.PublicBytes()), RelayProtoVersion)

	// 1. Create two rooms as A (hits MaxRoomsPerDevice=2), third is rejected with 429.
	var r1, r2 RoomSummary
	for i, dst := range []*RoomSummary{&r1, &r2} {
		resp := doSignedRoomReq(t, srv.URL, idA, http.MethodPost, "/relay/rooms", []byte(`{}`))
		if resp.StatusCode != http.StatusCreated {
			t.Fatalf("create room %d status = %d", i+1, resp.StatusCode)
		}
		_ = json.NewDecoder(resp.Body).Decode(dst)
		resp.Body.Close()
		addB, _ := json.Marshal(map[string]string{"deviceId": idB.DeviceID(), "signPub": B64U(idB.PublicBytes())})
		rAdd := doSignedRoomReq(t, srv.URL, idA, http.MethodPost, "/relay/rooms/"+dst.RoomID+"/members", addB)
		rAdd.Body.Close()
	}
	r3 := doSignedRoomReq(t, srv.URL, idA, http.MethodPost, "/relay/rooms", []byte(`{}`))
	r3.Body.Close()
	if r3.StatusCode != http.StatusTooManyRequests {
		t.Fatalf("3rd room beyond MaxRoomsPerDevice status = %d, want 429", r3.StatusCode)
	}

	// 2. Global disk cap LRU across room1 (7d TTL) + peer_files (24h TTL) & IP daily byte quota must not evict on 429.
	// Single file exceeding MaxTotalBlobBytes(1500) must be rejected with 413.
	overCap := doSignedRoomReq(t, srv.URL, idA, http.MethodPost, "/relay/rooms/"+r1.RoomID+"/files", bytes.Repeat([]byte("z"), 1600))
	overCap.Body.Close()
	if overCap.StatusCode != http.StatusRequestEntityTooLarge {
		t.Fatalf("file > MaxTotalBlobBytes status = %d, want 413", overCap.StatusCode)
	}

	resp := doSignedRoomReq(t, srv.URL, idA, http.MethodPost, "/relay/rooms/"+r1.RoomID+"/files", bytes.Repeat([]byte("1"), 900))
	var rf1 RoomFileMeta
	_ = json.NewDecoder(resp.Body).Decode(&rf1)
	resp.Body.Close()
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("room1 upload status = %d", resp.StatusCode)
	}
	if !strings.HasSuffix(rf1.CreatedAt, ":00:00Z") {
		t.Fatalf("expected hour-coarsened file createdAt, got %q", rf1.CreatedAt)
	}

	// Upload 900B peer file -> combined 1800B > MaxTotalBlobBytes(1500B), so older room1 blob is evicted by blob_seq LRU.
	pfResp := doSignedPeerFileUpload(t, srv.URL, idA, idB.DeviceID(), bytes.Repeat([]byte("2"), 900), "")
	var pf1 PeerFileMeta
	_ = json.NewDecoder(pfResp.Body).Decode(&pf1)
	pfResp.Body.Close()
	if pfResp.StatusCode != http.StatusCreated {
		t.Fatalf("peer upload status = %d", pfResp.StatusCode)
	}
	dlEvicted := doSignedRoomReq(t, srv.URL, idB, http.MethodGet, "/relay/rooms/"+r1.RoomID+"/files/"+rf1.FileID, nil)
	dlEvicted.Body.Close()
	if dlEvicted.StatusCode != http.StatusNotFound {
		t.Fatalf("expected room1 blob evicted by global cap, got %d", dlEvicted.StatusCode)
	}

	// Third 900B upload from a brand-new identity (idC in r2) on the same IP exceeds UploadBytesPerIP (1800+900 > 2400) -> 429,
	// AND must NOT evict the previously committed peer file pf1!
	addC, _ := json.Marshal(map[string]string{"deviceId": idC.DeviceID(), "signPub": B64U(idC.PublicBytes())})
	rAddC := doSignedRoomReq(t, srv.URL, idA, http.MethodPost, "/relay/rooms/"+r2.RoomID+"/members", addC)
	rAddC.Body.Close()
	overQuota := doSignedRoomReq(t, srv.URL, idC, http.MethodPost, "/relay/rooms/"+r2.RoomID+"/files", bytes.Repeat([]byte("3"), 900))
	overQuota.Body.Close()
	if overQuota.StatusCode != http.StatusTooManyRequests {
		t.Fatalf("IP daily byte quota upload status = %d, want 429", overQuota.StatusCode)
	}
	dlKept := doSignedRoomReq(t, srv.URL, idB, http.MethodGet, "/relay/peer-files/"+pf1.FileID, nil)
	dlKept.Body.Close()
	if dlKept.StatusCode != http.StatusOK {
		t.Fatalf("rejected 429 upload must not evict previously committed pf1: got status=%d, want 200", dlKept.StatusCode)
	}

	// 3. HideSender (all v2 members) + GET read-only + explicit ACK burn + burned msgId idempotency + monotonic rooms.last_seq.
	for i := 1; i <= 2; i++ {
		body, _ := json.Marshal(map[string]any{
			"msgId":      "m-" + string(rune('0'+i)),
			"epoch":      1,
			"ct":         B64U([]byte("cipher")),
			"hideSender": true,
		})
		mr := doSignedRoomReq(t, srv.URL, idA, http.MethodPost, "/relay/rooms/"+r1.RoomID+"/messages", body)
		var rec RoomMessageRecord
		_ = json.NewDecoder(mr.Body).Decode(&rec)
		mr.Body.Close()
		if mr.StatusCode != http.StatusOK || rec.Seq != int64(i) || rec.SenderDeviceID != "" {
			t.Fatalf("hideSender msg %d got status=%d rec=%+v", i, mr.StatusCode, rec)
		}
		if !strings.HasSuffix(rec.CreatedAt, ":00:00Z") {
			t.Fatalf("expected hour-coarsened message createdAt, got %q", rec.CreatedAt)
		}
	}

	// GET /messages?afterSeq=2 is strictly read-only and must not burn messages before explicit /ack.
	syncOnly := doSignedRoomReq(t, srv.URL, idB, http.MethodGet, "/relay/rooms/"+r1.RoomID+"/messages?afterSeq=2", nil)
	syncOnly.Body.Close()
	var beforeAckCount int
	_ = hub.rooms.db.QueryRow(`SELECT COUNT(*) FROM room_messages WHERE room_id = ?`, r1.RoomID).Scan(&beforeAckCount)
	if beforeAckCount != 2 {
		t.Fatalf("GET sync must be read-only without burning messages, got count=%d", beforeAckCount)
	}

	// B acks seq=2 -> both A (auto-synced on send) and B synced seq=2 -> room_messages burned to 0 rows.
	ackBody, _ := json.Marshal(map[string]any{"seq": 2})
	ackResp := doSignedRoomReq(t, srv.URL, idB, http.MethodPost, "/relay/rooms/"+r1.RoomID+"/ack", ackBody)
	ackResp.Body.Close()
	if ackResp.StatusCode != http.StatusOK {
		t.Fatalf("ack status = %d", ackResp.StatusCode)
	}
	var remainingMsgs int
	if err := hub.rooms.db.QueryRow(`SELECT COUNT(*) FROM room_messages WHERE room_id = ?`, r1.RoomID).Scan(&remainingMsgs); err != nil {
		t.Fatal(err)
	}
	if remainingMsgs != 0 {
		t.Fatalf("expected all-synced room_messages burned to 0, got %d", remainingMsgs)
	}

	// Retrying burned msgId "m-1" must remain idempotent and return seq=1 without creating a duplicate seq=3!
	retryM1, _ := json.Marshal(map[string]any{"msgId": "m-1", "epoch": 1, "ct": B64U([]byte("cipher")), "hideSender": true})
	mrRetry := doSignedRoomReq(t, srv.URL, idA, http.MethodPost, "/relay/rooms/"+r1.RoomID+"/messages", retryM1)
	var recRetry RoomMessageRecord
	_ = json.NewDecoder(mrRetry.Body).Decode(&recRetry)
	mrRetry.Body.Close()
	if mrRetry.StatusCode != http.StatusOK || recRetry.Seq != 1 {
		t.Fatalf("burned msgId retry got status=%d seq=%d, want 200/seq=1", mrRetry.StatusCode, recRetry.Seq)
	}

	// Next distinct message MUST get seq=3 (rooms.last_seq preserved even when room_messages is empty).
	body3, _ := json.Marshal(map[string]any{"msgId": "m-3", "epoch": 1, "ct": B64U([]byte("c3")), "hideSender": true})
	mr3 := doSignedRoomReq(t, srv.URL, idA, http.MethodPost, "/relay/rooms/"+r1.RoomID+"/messages", body3)
	var rec3 RoomMessageRecord
	_ = json.NewDecoder(mr3.Body).Decode(&rec3)
	mr3.Body.Close()
	if mr3.StatusCode != http.StatusOK || rec3.Seq != 3 {
		t.Fatalf("post-burn msg got status=%d seq=%d, want 3", mr3.StatusCode, rec3.Seq)
	}

	// 4. Offline member leaving triggers pruning for remaining synced members.
	bodyR2, _ := json.Marshal(map[string]any{"msgId": "r2-m1", "epoch": 1, "ct": B64U([]byte("x")), "hideSender": true})
	r2m := doSignedRoomReq(t, srv.URL, idA, http.MethodPost, "/relay/rooms/"+r2.RoomID+"/messages", bodyR2)
	r2m.Body.Close()
	// B acks seq=1, C has synced_seq=0 -> message must stay for offline C.
	r2AckB := doSignedRoomReq(t, srv.URL, idB, http.MethodPost, "/relay/rooms/"+r2.RoomID+"/ack", []byte(`{"seq":1}`))
	r2AckB.Body.Close()
	var r2Count int
	_ = hub.rooms.db.QueryRow(`SELECT COUNT(*) FROM room_messages WHERE room_id = ?`, r2.RoomID).Scan(&r2Count)
	if r2Count != 1 {
		t.Fatalf("message should remain while member C is unsynced, got count=%d", r2Count)
	}
	// C leaves -> remaining members A & B both synced seq=1 -> message burned immediately.
	cLeave := doSignedRoomReq(t, srv.URL, idC, http.MethodDelete, "/relay/rooms/"+r2.RoomID+"/members/me", nil)
	cLeave.Body.Close()
	_ = hub.rooms.db.QueryRow(`SELECT COUNT(*) FROM room_messages WHERE room_id = ?`, r2.RoomID).Scan(&r2Count)
	if r2Count != 0 {
		t.Fatalf("expected r2 messages burned after lagging member left, got count=%d", r2Count)
	}

	// 5. Spoofed X-Forwarded-For from non-proxy remote addr cannot bypass extractClientIP.
	spoofReq := httptest.NewRequest(http.MethodPost, "/relay/rooms", nil)
	spoofReq.RemoteAddr = "198.51.100.7:44444"
	spoofReq.Header.Set("X-Forwarded-For", "1.2.3.4")
	if gotIP := extractClientIP(spoofReq); gotIP != "198.51.100.7" {
		t.Fatalf("extractClientIP trusted spoofed XFF from public peer: got %q", gotIP)
	}

	// 6. Transport disconnect reasons must never leak peer IP:port from net.OpError.
	opErr := &net.OpError{
		Op:   "read",
		Net:  "tcp",
		Addr: &net.TCPAddr{IP: net.ParseIP("192.0.2.8"), Port: 4455},
		Err:  errors.New("connection reset by peer"),
	}
	if reason := formatReadCloseReason(opErr); strings.Contains(reason, "192.0.2.8") || reason != "read_net_error" {
		t.Fatalf("formatReadCloseReason leaked IP or bad enum: %q", reason)
	}
	if reason := formatWriteCloseReason(opErr); strings.Contains(reason, "192.0.2.8") || reason != "write_net_error" {
		t.Fatalf("formatWriteCloseReason leaked IP or bad enum: %q", reason)
	}
}

func TestRoomJoinSeqBlocksPreJoinHistoryPreservingOfflineSync(t *testing.T) {
	t.Parallel()
	hub := NewHub("", nil, "test-join-seq")
	if err := hub.EnableRooms(t.TempDir()); err != nil {
		t.Fatalf("enable rooms: %v", err)
	}
	defer hub.Close()
	srv := httptest.NewServer(hub.Handler())
	defer srv.Close()
	idA, _ := GenerateIdentityKey()
	idB, _ := GenerateIdentityKey()
	idC, _ := GenerateIdentityKey()

	r := doSignedRoomReq(t, srv.URL, idA, http.MethodPost, "/relay/rooms", []byte(`{}`))
	var created RoomSummary
	_ = json.NewDecoder(r.Body).Decode(&created)
	r.Body.Close()

	addB, _ := json.Marshal(map[string]string{"deviceId": idB.DeviceID(), "signPub": B64U(idB.PublicBytes())})
	rb := doSignedRoomReq(t, srv.URL, idA, http.MethodPost, "/relay/rooms/"+created.RoomID+"/members", addB)
	rb.Body.Close()

	// A sends seq=1 while B is offline (unacked).
	m1, _ := json.Marshal(map[string]any{"msgId": "pre-1", "epoch": 1, "ct": B64U([]byte("secret-before-c"))})
	rm1 := doSignedRoomReq(t, srv.URL, idA, http.MethodPost, "/relay/rooms/"+created.RoomID+"/messages", m1)
	rm1.Body.Close()
	if rm1.StatusCode != http.StatusOK {
		t.Fatalf("send m1 status = %d", rm1.StatusCode)
	}

	// B invites C after seq=1 -> C's join boundary is seq=1.
	addC, _ := json.Marshal(map[string]string{"deviceId": idC.DeviceID(), "signPub": B64U(idC.PublicBytes())})
	rc := doSignedRoomReq(t, srv.URL, idB, http.MethodPost, "/relay/rooms/"+created.RoomID+"/members", addC)
	rc.Body.Close()
	if rc.StatusCode != http.StatusOK {
		t.Fatalf("add C status = %d", rc.StatusCode)
	}

	syncMsgs := func(id *IdentityKey) []RoomMessageRecord {
		resp := doSignedRoomReq(t, srv.URL, id, http.MethodGet, "/relay/rooms/"+created.RoomID+"/messages?afterSeq=0", nil)
		defer resp.Body.Close()
		var out struct{ Messages []RoomMessageRecord }
		_ = json.NewDecoder(resp.Body).Decode(&out)
		return out.Messages
	}

	// C cannot see pre-join seq=1, while existing offline member B still receives seq=1.
	if gotC := syncMsgs(idC); len(gotC) != 0 {
		t.Fatalf("new member C must not see pre-join messages, got %+v", gotC)
	}
	if gotB := syncMsgs(idB); len(gotB) != 1 || gotB[0].Seq != 1 {
		t.Fatalf("existing member B must still sync pre-join seq=1, got %+v", gotB)
	}

	// Once B acks seq=1, all pre-join members synced it -> seq=1 prunes immediately even before C acks.
	ackB := doSignedRoomReq(t, srv.URL, idB, http.MethodPost, "/relay/rooms/"+created.RoomID+"/ack", []byte(`{"seq":1}`))
	ackB.Body.Close()
	var left int
	_ = hub.rooms.db.QueryRow(`SELECT COUNT(*) FROM room_messages WHERE room_id = ?`, created.RoomID).Scan(&left)
	if left != 0 {
		t.Fatalf("expected seq=1 pruned after B acked, got %d remaining", left)
	}

	// Post-join seq=2 is visible to C normally.
	m2, _ := json.Marshal(map[string]any{"msgId": "post-2", "epoch": 1, "ct": B64U([]byte("hello-c"))})
	rm2 := doSignedRoomReq(t, srv.URL, idA, http.MethodPost, "/relay/rooms/"+created.RoomID+"/messages", m2)
	rm2.Body.Close()
	if gotC := syncMsgs(idC); len(gotC) != 1 || gotC[0].Seq != 2 {
		t.Fatalf("new member C should receive post-join seq=2, got %+v", gotC)
	}
}

func TestRoomListKeepsMembershipSnapshotAcrossRecreation(t *testing.T) {
	t.Parallel()
	rs, err := OpenRoomStore(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer rs.Close()

	ctx := t.Context()
	var wg sync.WaitGroup
	wg.Go(func() {
		for range 16 {
			if _, err := rs.CreateRoom(ctx, "same", "alice", "pub"); err != nil {
				t.Error(err)
				return
			}
			if _, _, _, err := rs.LeaveRoom(ctx, "same", "alice"); err != nil {
				t.Error(err)
				return
			}
		}
	})
	for range 32 {
		rooms, err := rs.ListRoomsForDevice(ctx, "alice")
		if err != nil {
			t.Error(err)
			break
		}
		for _, room := range rooms {
			if len(room.Members) != 1 || room.Members[0].DeviceID != "alice" {
				t.Errorf("room summary and membership disagree: %+v", room)
			}
		}
	}
	wg.Wait()
}

func TestRoomStoreSynchronousNormalAndProtoUpdateMonotonic(t *testing.T) {
	t.Parallel()
	rs, err := OpenRoomStore(t.TempDir())
	if err != nil {
		t.Fatalf("open room store: %v", err)
	}
	defer rs.Close()

	var syncMode int
	if err := rs.db.QueryRow(`PRAGMA synchronous`).Scan(&syncMode); err != nil {
		t.Fatalf("query synchronous pragma: %v", err)
	}
	if syncMode != 1 {
		t.Fatalf("expected PRAGMA synchronous=1 (NORMAL), got %d", syncMode)
	}

	idA, err := GenerateIdentityKey()
	if err != nil {
		t.Fatal(err)
	}
	sum, err := rs.CreateRoomWithProto(context.Background(), "", idA.DeviceID(), B64U(idA.PublicBytes()), 1)
	if err != nil {
		t.Fatalf("create room: %v", err)
	}
	rs.UpdateMemberProto(context.Background(), sum.RoomID, idA.DeviceID(), 2)
	rs.UpdateMemberProto(context.Background(), sum.RoomID, idA.DeviceID(), 2)
	var protoVer int
	if err := rs.db.QueryRow(`SELECT proto_ver FROM room_members WHERE room_id = ? AND device_id = ?`, sum.RoomID, idA.DeviceID()).Scan(&protoVer); err != nil {
		t.Fatalf("query proto_ver: %v", err)
	}
	if protoVer != 2 {
		t.Fatalf("expected proto_ver=2, got %d", protoVer)
	}
}

func TestRelayRoomOwnerKickTransferInheritAndLegacyBackfill(t *testing.T) {
	t.Parallel()

	roomsDir := t.TempDir()
	hub := NewHub("", nil, "test-owner")
	if err := hub.EnableRooms(roomsDir); err != nil {
		t.Fatalf("enable rooms: %v", err)
	}
	srv := httptest.NewServer(hub.Handler())
	defer srv.Close()

	idA, err := GenerateIdentityKey()
	if err != nil {
		t.Fatal(err)
	}
	idB, err := GenerateIdentityKey()
	if err != nil {
		t.Fatal(err)
	}
	idC, err := GenerateIdentityKey()
	if err != nil {
		t.Fatal(err)
	}

	// 1. A creates room -> A is initial owner.
	resp := doSignedRoomReq(t, srv.URL, idA, http.MethodPost, "/relay/rooms", []byte(`{}`))
	var created RoomSummary
	_ = json.NewDecoder(resp.Body).Decode(&created)
	resp.Body.Close()
	if resp.StatusCode != http.StatusCreated || created.OwnerDeviceID != idA.DeviceID() {
		t.Fatalf("create room status=%d owner=%q want=%q", resp.StatusCode, created.OwnerDeviceID, idA.DeviceID())
	}

	addMember := func(actor, target *IdentityKey) {
		body, _ := json.Marshal(map[string]string{"deviceId": target.DeviceID(), "signPub": B64U(target.PublicBytes())})
		r := doSignedRoomReq(t, srv.URL, actor, http.MethodPost, "/relay/rooms/"+created.RoomID+"/members", body)
		r.Body.Close()
		if r.StatusCode != http.StatusOK {
			t.Fatalf("add member status = %d", r.StatusCode)
		}
	}
	addMember(idA, idB)
	addMember(idA, idC)

	// Send msg and ack only A+B so zombie C blocks pruning.
	msgBody, _ := json.Marshal(map[string]any{"msgId": "m-zombie-1", "epoch": 1, "ct": B64U([]byte("hello"))})
	rm := doSignedRoomReq(t, srv.URL, idA, http.MethodPost, "/relay/rooms/"+created.RoomID+"/messages", msgBody)
	rm.Body.Close()
	for _, id := range []*IdentityKey{idA, idB} {
		ar := doSignedRoomReq(t, srv.URL, id, http.MethodPost, "/relay/rooms/"+created.RoomID+"/ack", []byte(`{"seq":1}`))
		ar.Body.Close()
	}
	var pendingBefore int
	_ = hub.rooms.db.QueryRow(`SELECT COUNT(*) FROM room_messages WHERE room_id = ?`, created.RoomID).Scan(&pendingBefore)
	if pendingBefore != 1 {
		t.Fatalf("expected 1 unpruned message blocked by zombie C, got %d", pendingBefore)
	}

	// 2. Non-owner B cannot kick C or transfer owner (403); owner A cannot kick self (400) or unknown (404).
	for _, tc := range []struct {
		name   string
		actor  *IdentityKey
		method string
		path   string
		body   []byte
		want   int
	}{
		{"non-owner kick", idB, http.MethodDelete, "/relay/rooms/" + created.RoomID + "/members/" + idC.DeviceID(), nil, http.StatusForbidden},
		{"non-owner transfer", idB, http.MethodPost, "/relay/rooms/" + created.RoomID + "/owner", []byte(`{"deviceId":"` + idB.DeviceID() + `"}`), http.StatusForbidden},
		{"owner kick self", idA, http.MethodDelete, "/relay/rooms/" + created.RoomID + "/members/" + idA.DeviceID(), nil, http.StatusBadRequest},
		{"owner kick unknown", idA, http.MethodDelete, "/relay/rooms/" + created.RoomID + "/members/deadbeef12345678", nil, http.StatusNotFound},
	} {
		r := doSignedRoomReq(t, srv.URL, tc.actor, tc.method, tc.path, tc.body)
		r.Body.Close()
		if r.StatusCode != tc.want {
			t.Fatalf("%s: status=%d want=%d", tc.name, r.StatusCode, tc.want)
		}
	}

	// 3. Owner A kicks zombie C -> succeeds, prunes blocked message immediately, C gets 403 on sync.
	kr := doSignedRoomReq(t, srv.URL, idA, http.MethodDelete, "/relay/rooms/"+created.RoomID+"/members/"+idC.DeviceID(), nil)
	var kickResp struct {
		Removed       string             `json:"removed"`
		OwnerDeviceID string             `json:"ownerDeviceId"`
		Members       []RoomMemberRecord `json:"members"`
	}
	_ = json.NewDecoder(kr.Body).Decode(&kickResp)
	kr.Body.Close()
	if kr.StatusCode != http.StatusOK || kickResp.Removed != idC.DeviceID() || len(kickResp.Members) != 2 {
		t.Fatalf("kick C failed: status=%d resp=%+v", kr.StatusCode, kickResp)
	}
	var pendingAfter int
	_ = hub.rooms.db.QueryRow(`SELECT COUNT(*) FROM room_messages WHERE room_id = ?`, created.RoomID).Scan(&pendingAfter)
	if pendingAfter != 0 {
		t.Fatalf("expected blocked message pruned immediately after kicking zombie C, got %d", pendingAfter)
	}
	cSync := doSignedRoomReq(t, srv.URL, idC, http.MethodGet, "/relay/rooms/"+created.RoomID+"/messages?afterSeq=0", nil)
	cSync.Body.Close()
	if cSync.StatusCode != http.StatusForbidden {
		t.Fatalf("kicked member C sync status=%d want=403", cSync.StatusCode)
	}

	// 4. Re-add C, A transfers ownership to B -> A loses kick rights, B leaves -> ownership inherits to earliest remaining (A).
	addMember(idA, idC)
	trBody, _ := json.Marshal(map[string]string{"deviceId": idB.DeviceID()})
	tr := doSignedRoomReq(t, srv.URL, idA, http.MethodPost, "/relay/rooms/"+created.RoomID+"/owner", trBody)
	tr.Body.Close()
	if tr.StatusCode != http.StatusOK {
		t.Fatalf("transfer owner status=%d", tr.StatusCode)
	}
	aKickAfterTransfer := doSignedRoomReq(t, srv.URL, idA, http.MethodDelete, "/relay/rooms/"+created.RoomID+"/members/"+idC.DeviceID(), nil)
	aKickAfterTransfer.Body.Close()
	if aKickAfterTransfer.StatusCode != http.StatusForbidden {
		t.Fatalf("former owner A kick status=%d want=403", aKickAfterTransfer.StatusCode)
	}
	lvB := doSignedRoomReq(t, srv.URL, idB, http.MethodDelete, "/relay/rooms/"+created.RoomID+"/members/me", nil)
	var lvResp struct {
		OwnerDeviceID string `json:"ownerDeviceId"`
	}
	_ = json.NewDecoder(lvB.Body).Decode(&lvResp)
	lvB.Body.Close()
	if lvB.StatusCode != http.StatusOK || lvResp.OwnerDeviceID != idA.DeviceID() {
		t.Fatalf("owner leave inherit failed: status=%d newOwner=%q want=%q", lvB.StatusCode, lvResp.OwnerDeviceID, idA.DeviceID())
	}

	// 5. Legacy room migration backfill: clear owner_device_id directly and reopen RoomStore -> backfills earliest rowid (A).
	if _, err := hub.rooms.db.Exec(`UPDATE rooms SET owner_device_id = '' WHERE room_id = ?`, created.RoomID); err != nil {
		t.Fatalf("clear owner for legacy test: %v", err)
	}
	hub.Close()

	rsReopened, err := OpenRoomStore(roomsDir)
	if err != nil {
		t.Fatalf("reopen room store: %v", err)
	}
	defer rsReopened.Close()
	rooms, err := rsReopened.ListRoomsForDevice(context.Background(), idA.DeviceID())
	if err != nil || len(rooms) != 1 || rooms[0].OwnerDeviceID != idA.DeviceID() {
		t.Fatalf("legacy backfill failed: err=%v rooms=%+v wantOwner=%q", err, rooms, idA.DeviceID())
	}
}
