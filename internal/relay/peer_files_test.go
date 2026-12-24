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

	// 2. Both recipient B and uploader A can download the blob.
	for _, who := range []*IdentityKey{idB, idA} {
		dl := doSignedRoomReq(t, srv.URL, who, http.MethodGet, "/relay/peer-files/"+meta1.FileID, nil)
		got, _ := io.ReadAll(dl.Body)
		dl.Body.Close()
		if dl.StatusCode != http.StatusOK || !bytes.Equal(got, blob1) {
			t.Fatalf("download by %s failed: status=%d len=%d", who.DeviceID(), dl.StatusCode, len(got))
		}
		if gotHash := dl.Header.Get("X-Clowder-File-Sha256"); gotHash != meta1.SHA256 {
			t.Fatalf("unexpected sha256 header: got %q want %q", gotHash, meta1.SHA256)
		}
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

	// 6. Oversized file (> MaxFileBytes = 1024) is rejected with 413.
	tooBig := bytes.Repeat([]byte("X"), 1025)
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
