package relay

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func doSignedPeerFileUpload(t *testing.T, baseURL string, id *IdentityKey, recipientID string, body []byte, overrideHash string) *http.Response {
	t.Helper()
	bodyHash := overrideHash
	if bodyHash == "" {
		sum := sha256.Sum256(body)
		bodyHash = hex.EncodeToString(sum[:])
	}
	req, err := http.NewRequest(http.MethodPost, baseURL+"/relay/peer-files", bytes.NewReader(body))
	if err != nil {
		t.Fatalf("new upload request: %v", err)
	}
	if recipientID != "" {
		req.Header.Set(HeaderPeerFileRecipient, recipientID)
	}
	if err := SignRoomRequest(req, id, bodyHash); err != nil {
		t.Fatalf("sign upload request: %v", err)
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("do upload: %v", err)
	}
	return resp
}

func TestRelayPeerFilesLifecycleAccessControlAndQuotas(t *testing.T) {
	t.Parallel()

	roomsDir := t.TempDir()
	hub := NewHub("", nil, "test-peer-files")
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

	// Unregistered recipient must be rejected (403) to block arbitrary-ID cloud-drive abuse.
	unregResp := doSignedPeerFileUpload(t, srv.URL, idA, idB.DeviceID(), []byte("unreg"), "")
	unregResp.Body.Close()
	if unregResp.StatusCode != http.StatusForbidden {
		t.Fatalf("unregistered recipient status = %d, want 403", unregResp.StatusCode)
	}

	// Register B in peer_directory (as happens on daemon WS connect).
	if err := hub.mailbox.UpsertPeerKey(context.Background(), idB.DeviceID(), B64U(idB.PublicBytes()), "HostB"); err != nil {
		t.Fatal(err)
	}
	if err := hub.mailbox.UpsertPeerKey(context.Background(), idA.DeviceID(), B64U(idA.PublicBytes()), "HostA"); err != nil {
		t.Fatal(err)
	}

	// Self-upload (uploader == recipient) must be rejected (403).
	selfResp := doSignedPeerFileUpload(t, srv.URL, idA, idA.DeviceID(), []byte("self"), "")
	selfResp.Body.Close()
	if selfResp.StatusCode != http.StatusForbidden {
		t.Fatalf("self upload status = %d, want 403", selfResp.StatusCode)
	}

	// Changing the recipient after signing must invalidate the upload.
	req, _ := http.NewRequest(http.MethodPost, srv.URL+"/relay/peer-files", bytes.NewReader([]byte("file")))
	req.Header.Set(HeaderPeerFileRecipient, idB.DeviceID())
	sum := sha256.Sum256([]byte("file"))
	if err := SignRoomRequest(req, idA, hex.EncodeToString(sum[:])); err != nil {
		t.Fatal(err)
	}
	req.Header.Set(HeaderPeerFileRecipient, idC.DeviceID())
	changed, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	changed.Body.Close()
	if changed.StatusCode != http.StatusUnauthorized {
		t.Fatalf("recipient mismatch: %d", changed.StatusCode)
	}

	// 1. A uploads an encrypted blob addressed to B.
	blob1 := bytes.Repeat([]byte("A"), 900)
	resp := doSignedPeerFileUpload(t, srv.URL, idA, idB.DeviceID(), blob1, "")
	if resp.StatusCode != http.StatusCreated {
		raw, _ := io.ReadAll(resp.Body)
		resp.Body.Close()
		t.Fatalf("upload blob1 status = %d, body = %s", resp.StatusCode, string(raw))
	}
	var meta1 PeerFileMeta
	if err := json.NewDecoder(resp.Body).Decode(&meta1); err != nil {
		resp.Body.Close()
		t.Fatal(err)
	}
	resp.Body.Close()
	if !strings.HasPrefix(meta1.FileID, "pf_") || meta1.UploaderDeviceID != idA.DeviceID() || meta1.RecipientDeviceID != idB.DeviceID() || meta1.SizeBytes != 900 {
		t.Fatalf("unexpected meta1: %+v", meta1)
	}

	// 2. Only designated recipient B can download; uploader A is rejected (403) to prevent self-drive abuse.
	dl := doSignedRoomReq(t, srv.URL, idB, http.MethodGet, "/relay/peer-files/"+meta1.FileID, nil)
	got, _ := io.ReadAll(dl.Body)
	dl.Body.Close()
	if dl.StatusCode != http.StatusOK || !bytes.Equal(got, blob1) {
		t.Fatalf("download by recipient failed: status=%d len=%d", dl.StatusCode, len(got))
	}
	if gotHash := dl.Header.Get("X-Clowder-File-Sha256"); gotHash != meta1.SHA256 {
		t.Fatalf("unexpected sha256 header: got %q want %q", gotHash, meta1.SHA256)
	}
	dlA := doSignedRoomReq(t, srv.URL, idA, http.MethodGet, "/relay/peer-files/"+meta1.FileID, nil)
	dlA.Body.Close()
	if dlA.StatusCode != http.StatusForbidden {
		t.Fatalf("uploader self-download status = %d, want 403", dlA.StatusCode)
	}

	// 3. Unauthorized third-party C is rejected with 403 Forbidden.
	dlC := doSignedRoomReq(t, srv.URL, idC, http.MethodGet, "/relay/peer-files/"+meta1.FileID, nil)
	dlC.Body.Close()
	if dlC.StatusCode != http.StatusForbidden {
		t.Fatalf("third-party download status = %d, want 403", dlC.StatusCode)
	}

	// 4. Digest tampering is rejected with 400.
	wrongHash := strings.Repeat("0", 64)
	badDigestResp := doSignedPeerFileUpload(t, srv.URL, idA, idB.DeviceID(), []byte("tampered"), wrongHash)
	badDigestResp.Body.Close()
	if badDigestResp.StatusCode != http.StatusBadRequest {
		t.Fatalf("digest mismatch status = %d, want 400", badDigestResp.StatusCode)
	}

	// 5. Missing/invalid recipient header is rejected with 400.
	badRecip := doSignedPeerFileUpload(t, srv.URL, idA, "not-hex", []byte("hello"), "")
	badRecip.Body.Close()
	if badRecip.StatusCode != http.StatusBadRequest {
		t.Fatalf("invalid recipient status = %d, want 400", badRecip.StatusCode)
	}

	// 6. Oversized file (> clamped MaxBlobQuota = 1500) is rejected with 413.
	tooBig := bytes.Repeat([]byte("X"), 1501)
	bigResp := doSignedPeerFileUpload(t, srv.URL, idA, idB.DeviceID(), tooBig, "")
	bigResp.Body.Close()
	if bigResp.StatusCode != http.StatusRequestEntityTooLarge {
		t.Fatalf("oversized upload status = %d, want 413", bigResp.StatusCode)
	}

	// 7. Replaying the exact signed upload request headers is rejected with 401.
	replayBody := []byte("replay-once")
	replaySum := sha256.Sum256(replayBody)
	replayHash := hex.EncodeToString(replaySum[:])
	req1, _ := http.NewRequest(http.MethodPost, srv.URL+"/relay/peer-files", bytes.NewReader(replayBody))
	req1.Header.Set(HeaderPeerFileRecipient, idB.DeviceID())
	if err := SignRoomRequest(req1, idA, replayHash); err != nil {
		t.Fatal(err)
	}
	savedHeaders := req1.Header.Clone()
	r1, err := http.DefaultClient.Do(req1)
	if err != nil {
		t.Fatal(err)
	}
	r1.Body.Close()
	if r1.StatusCode != http.StatusCreated {
		t.Fatalf("first signed upload status = %d, want 201", r1.StatusCode)
	}
	req2, _ := http.NewRequest(http.MethodPost, srv.URL+"/relay/peer-files", bytes.NewReader(replayBody))
	req2.Header = savedHeaders
	r2, err := http.DefaultClient.Do(req2)
	if err != nil {
		t.Fatal(err)
	}
	r2.Body.Close()
	if r2.StatusCode != http.StatusUnauthorized {
		t.Fatalf("replayed upload status = %d, want 401", r2.StatusCode)
	}

	// 8. LRU quota eviction: uploading another 900 bytes for A exceeds 1500-byte quota and evicts blob1.
	blob2 := bytes.Repeat([]byte("B"), 900)
	resp2 := doSignedPeerFileUpload(t, srv.URL, idA, idB.DeviceID(), blob2, "")
	if resp2.StatusCode != http.StatusCreated {
		t.Fatalf("upload blob2 status = %d", resp2.StatusCode)
	}
	var meta2 PeerFileMeta
	if err := json.NewDecoder(resp2.Body).Decode(&meta2); err != nil {
		resp2.Body.Close()
		t.Fatal(err)
	}
	resp2.Body.Close()

	// blob1 should now be evicted (404), while blob2 remains downloadable (200).
	dlEvicted := doSignedRoomReq(t, srv.URL, idB, http.MethodGet, "/relay/peer-files/"+meta1.FileID, nil)
	dlEvicted.Body.Close()
	if dlEvicted.StatusCode != http.StatusNotFound {
		t.Fatalf("evicted blob1 status = %d, want 404", dlEvicted.StatusCode)
	}
	dlBlob2 := doSignedRoomReq(t, srv.URL, idB, http.MethodGet, "/relay/peer-files/"+meta2.FileID, nil)
	got2, _ := io.ReadAll(dlBlob2.Body)
	dlBlob2.Body.Close()
	if dlBlob2.StatusCode != http.StatusOK || !bytes.Equal(got2, blob2) {
		t.Fatalf("blob2 download failed: status=%d len=%d", dlBlob2.StatusCode, len(got2))
	}

	// 9. Burn-after-download: only recipient B can DELETE; uploader A and third-party C get 403.
	for _, who := range []*IdentityKey{idA, idC} {
		delBad := doSignedRoomReq(t, srv.URL, who, http.MethodDelete, "/relay/peer-files/"+meta2.FileID, nil)
		delBad.Body.Close()
		if delBad.StatusCode != http.StatusForbidden {
			t.Fatalf("unauthorized delete by %s status = %d, want 403", who.DeviceID(), delBad.StatusCode)
		}
	}
	delOK := doSignedRoomReq(t, srv.URL, idB, http.MethodDelete, "/relay/peer-files/"+meta2.FileID, nil)
	delOK.Body.Close()
	if delOK.StatusCode != http.StatusOK {
		t.Fatalf("recipient delete status = %d, want 200", delOK.StatusCode)
	}
	dlGone := doSignedRoomReq(t, srv.URL, idB, http.MethodGet, "/relay/peer-files/"+meta2.FileID, nil)
	dlGone.Body.Close()
	if dlGone.StatusCode != http.StatusNotFound {
		t.Fatalf("burned blob2 status = %d, want 404", dlGone.StatusCode)
	}
	if _, err := os.Stat(filepath.Join(roomsDir, "blobs", peerFilesBlobSubdir, meta2.FileID+".enc")); !os.IsNotExist(err) {
		t.Fatalf("expected burned blob removed from disk, err=%v", err)
	}
}

func TestRelayPeerFilesTTLExpiry(t *testing.T) {
	t.Parallel()

	roomsDir := t.TempDir()
	hub := NewHub("", nil, "test-peer-files-ttl")
	if err := hub.EnableRooms(roomsDir, RoomStoreOptions{
		MaxFileBytes: 4096,
		MaxBlobQuota: 8192,
		FileTTL:      time.Second,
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
	if err := hub.mailbox.UpsertPeerKey(context.Background(), idB.DeviceID(), B64U(idB.PublicBytes()), ""); err != nil {
		t.Fatal(err)
	}

	resp := doSignedPeerFileUpload(t, srv.URL, idA, idB.DeviceID(), []byte("ephemeral"), "")
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("upload status = %d", resp.StatusCode)
	}
	var meta PeerFileMeta
	if err := json.NewDecoder(resp.Body).Decode(&meta); err != nil {
		resp.Body.Close()
		t.Fatal(err)
	}
	resp.Body.Close()

	// Force-expire the row directly in rooms.db to avoid sleeping in unit tests.
	hub.mu.RLock()
	rs := hub.rooms
	hub.mu.RUnlock()
	past := time.Now().UTC().Add(-time.Minute).Format(time.RFC3339)
	if _, err := rs.db.Exec(`UPDATE peer_files SET expires_at = ? WHERE file_id = ?`, past, meta.FileID); err != nil {
		t.Fatalf("expire row: %v", err)
	}

	dl := doSignedRoomReq(t, srv.URL, idB, http.MethodGet, "/relay/peer-files/"+meta.FileID, nil)
	dl.Body.Close()
	if dl.StatusCode != http.StatusNotFound {
		t.Fatalf("expired peer file status = %d, want 404", dl.StatusCode)
	}

	rs.expirePeerFiles()
	if _, err := os.Stat(filepath.Join(rs.blobDir, peerFilesBlobSubdir, meta.FileID+".enc")); !os.IsNotExist(err) {
		t.Fatalf("expired blob not removed: %v", err)
	}
}

func TestRelayCustomUnlimitedFileLimit(t *testing.T) {
	t.Parallel()
	hub := NewHub("", nil, "test-custom-limit")
	if err := hub.EnableRooms(t.TempDir(), RoomStoreOptions{
		MaxFileBytes: -1,
	}); err != nil {
		t.Fatalf("enable rooms: %v", err)
	}
	hub.SetRoomRateLimits(RoomRateLimitOptions{UploadBytesPerIP: -1})
	defer hub.Close()

	srv := httptest.NewServer(hub.Handler())
	defer srv.Close()

	// Health endpoint advertises maxFileBytes = -1 so clients lift the default 20 MiB cap.
	resp, err := http.Get(srv.URL + "/api/v1/health")
	if err != nil {
		t.Fatal(err)
	}
	var health struct {
		MaxFileBytes int64 `json:"maxFileBytes"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&health); err != nil {
		resp.Body.Close()
		t.Fatal(err)
	}
	resp.Body.Close()
	if health.MaxFileBytes != -1 {
		t.Fatalf("health maxFileBytes = %d, want -1", health.MaxFileBytes)
	}

	// Protocol doc renders "unlimited".
	docResp, err := http.Get(srv.URL + "/relay/protocol")
	if err != nil {
		t.Fatal(err)
	}
	docBytes, _ := io.ReadAll(docResp.Body)
	docResp.Body.Close()
	if !bytes.Contains(docBytes, []byte("unlimited")) {
		t.Fatalf("protocol doc missing unlimited label")
	}

	// Uploading a >20 MiB encrypted blob succeeds on an unlimited self-hosted relay.
	idA, _ := GenerateIdentityKey()
	idB, _ := GenerateIdentityKey()
	if err := hub.mailbox.UpsertPeerKey(context.Background(), idB.DeviceID(), B64U(idB.PublicBytes()), ""); err != nil {
		t.Fatal(err)
	}
	over20 := make([]byte, DefaultMaxRoomFileBytes+1<<20)
	up := doSignedPeerFileUpload(t, srv.URL, idA, idB.DeviceID(), over20, "")
	up.Body.Close()
	if up.StatusCode != http.StatusCreated {
		t.Fatalf("unlimited relay >20 MiB upload status = %d, want 201", up.StatusCode)
	}

	// Sub-20 MiB custom plaintext limit (8 MiB) must allow CGF2 padded ciphertext buckets
	// (e.g. 4 MiB plaintext pads to 8 MiB + 4B; 8 MiB plaintext pads to 16 MiB + 4B) and reject above it.
	subHub := NewHub("", nil, "test-sub-limit")
	if err := subHub.EnableRooms(t.TempDir(), RoomStoreOptions{
		MaxFileBytes: 8 << 20,
	}); err != nil {
		t.Fatalf("enable sub-limit rooms: %v", err)
	}
	subHub.SetRoomRateLimits(RoomRateLimitOptions{UploadBytesPerIP: -1})
	defer subHub.Close()
	if err := subHub.mailbox.UpsertPeerKey(context.Background(), idB.DeviceID(), B64U(idB.PublicBytes()), ""); err != nil {
		t.Fatal(err)
	}
	subSrv := httptest.NewServer(subHub.Handler())
	defer subSrv.Close()

	cipher4MiB := make([]byte, CGF2CipherSize(4<<20)) // 8 MiB + 4 bytes (bucket 128)
	if r := doSignedPeerFileUpload(t, subSrv.URL, idA, idB.DeviceID(), cipher4MiB, ""); r.StatusCode != http.StatusCreated {
		r.Body.Close()
		t.Fatalf("4 MiB CGF2 (%d B) on 8 MiB relay status = %d, want 201", len(cipher4MiB), r.StatusCode)
	} else {
		r.Body.Close()
	}
	cipher8MiB := make([]byte, CGF2CipherSize(8<<20)) // 16 MiB + 4 bytes (bucket 256)
	if r := doSignedPeerFileUpload(t, subSrv.URL, idA, idB.DeviceID(), cipher8MiB, ""); r.StatusCode != http.StatusCreated {
		r.Body.Close()
		t.Fatalf("8 MiB CGF2 (%d B) on 8 MiB relay status = %d, want 201", len(cipher8MiB), r.StatusCode)
	} else {
		r.Body.Close()
	}
	over8MiB := make([]byte, CGF2CipherSize(8<<20)+1)
	if r := doSignedPeerFileUpload(t, subSrv.URL, idA, idB.DeviceID(), over8MiB, ""); r.StatusCode != http.StatusRequestEntityTooLarge {
		r.Body.Close()
		t.Fatalf("above 8 MiB CGF2 ceiling status = %d, want 413", r.StatusCode)
	} else {
		r.Body.Close()
	}
}
