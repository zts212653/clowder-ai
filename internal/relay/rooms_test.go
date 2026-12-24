package relay

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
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
	tooBig := bytes.Repeat([]byte("x"), 1025)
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

	// P2-2: File upload requires valid X-Clowder-Body-Sha256 and leaves ZERO orphaned files or DB rows on mismatch.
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
