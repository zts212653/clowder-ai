package friends

import (
	"bytes"
	"context"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"testing/synctest"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/relay"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func connectFriendsPair(t *testing.T, fmA, fmB *Manager, rmA, rmB *relay.Manager) {
	t.Helper()
	ctx := context.Background()
	waitConnected(t, rmA)
	waitConnected(t, rmB)
	cardB, err := fmB.GetCard(ctx)
	if err != nil {
		t.Fatalf("card B: %v", err)
	}
	if _, err := fmA.AddByInput(ctx, cardB.FriendID, "", "hi"); err != nil {
		t.Fatalf("add B: %v", err)
	}
	if _, _, err := fmB.AcceptRequest(ctx, rmA.Identity().DeviceID(), ""); err != nil {
		t.Fatalf("accept A: %v", err)
	}
}

func buildRawLANBundle(packet []byte, segments [][]byte, trailing []byte) []byte {
	var buf bytes.Buffer
	var pktHdr [4]byte
	binary.BigEndian.PutUint32(pktHdr[:], uint32(len(packet)))
	buf.Write(pktHdr[:])
	buf.Write(packet)
	for _, seg := range segments {
		var segHdr [8]byte
		binary.BigEndian.PutUint64(segHdr[:], uint64(len(seg)))
		buf.Write(segHdr[:])
		buf.Write(seg)
	}
	if len(trailing) > 0 {
		buf.Write(trailing)
	}
	return buf.Bytes()
}

func postRawLANBundle(t *testing.T, addr string, body []byte) (int, []byte) {
	t.Helper()
	resp, err := http.Post("http://"+addr+lanBundlePath, "application/octet-stream", bytes.NewReader(body))
	if err != nil {
		t.Fatalf("POST %s: %v", lanBundlePath, err)
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(resp.Body)
	return resp.StatusCode, raw
}

func TestFriendSendFilesLANDirectAndRelayFallback(t *testing.T) {
	t.Parallel()
	ctx := context.Background()

	hub := relay.NewHub("", nil, "test-1.0")
	if err := hub.EnableRooms(t.TempDir()); err != nil {
		t.Fatalf("enable rooms: %v", err)
	}
	defer hub.Close()
	var peerKeyLookups atomic.Int32
	hubSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasPrefix(r.URL.Path, "/relay/peers/") && strings.HasSuffix(r.URL.Path, "/key") {
			peerKeyLookups.Add(1)
		}
		hub.Handler().ServeHTTP(w, r)
	}))
	defer hubSrv.Close()

	cats := []store.Agent{{ID: "banban", Name: "斑斑", DisplayName: "斑斑", Available: true}}
	rmA, fmA := setupTestHost(t, hubSrv.URL, "政东", true, cats)
	rmB, fmB := setupTestHost(t, hubSrv.URL, "泽丰", true, cats)
	connectFriendsPair(t, fmA, fmB, rmA, rmB)

	// Point A directly at B's active loopback LAN listener.
	snapB := fmB.Snapshot(ctx)
	if !snapB.LANListening || snapB.EffectivePort <= 0 {
		t.Fatalf("expected B LAN listener active: %+v", snapB)
	}
	bAddr := fmt.Sprintf("127.0.0.1:%d", snapB.EffectivePort)
	manualLAN := []string{bAddr}
	if _, err := fmA.UpdateFriendFields(ctx, rmB.Identity().DeviceID(), nil, &manualLAN, nil, nil, nil); err != nil {
		t.Fatalf("set manual LAN: %v", err)
	}

	srcDir := t.TempDir()
	txtBytes := []byte("hello friend lan bundle file\nline 2\n")
	txtPath := filepath.Join(srcDir, "notes.txt")
	if err := os.WriteFile(txtPath, txtBytes, 0o600); err != nil {
		t.Fatal(err)
	}
	// Multi-chunk (> 64 KiB) binary file to verify chunked AEAD streaming.
	binBytes := bytes.Repeat([]byte{0xde, 0xad, 0xbe, 0xef, 0x42}, 20000)
	binPath := filepath.Join(srcDir, "payload.bin")
	if err := os.WriteFile(binPath, binBytes, 0o600); err != nil {
		t.Fatal(err)
	}

	var mu sync.Mutex
	var gotMsgs []IncomingMessage
	recvDir := t.TempDir()
	fmB.SetIncomingHandler(func(ctx context.Context, msg IncomingMessage) (IncomingResult, error) {
		mu.Lock()
		gotMsgs = append(gotMsgs, msg)
		seq := len(gotMsgs)
		mu.Unlock()
		var written []string
		for i, ref := range msg.Files {
			dest := filepath.Join(recvDir, fmt.Sprintf("%d_%s_%d_%s", seq, ref.Transport, i, ref.Name))
			if _, err := fmB.MaterializeIncomingFile(ctx, msg.Friend.DeviceID, ref, dest); err != nil {
				for _, p := range written {
					_ = os.Remove(p)
				}
				return IncomingResult{}, err
			}
			written = append(written, dest)
		}
		return IncomingResult{LocalTopicID: "topic-b", LocalAgentID: msg.TargetCatID, TargetCat: msg.TargetCatName}, nil
	})

	// 1) Single-request LAN streaming bundle push (text + 2 files).
	peerKeyLookups.Store(0)
	resLAN, err := fmA.SendMessage(ctx, SendRequest{
		FriendDeviceID: rmB.Identity().DeviceID(),
		LocalTopicID:   "topic-a",
		Text:           "看下这两个文件",
		FilePaths:      []string{txtPath, binPath},
	})
	if err != nil {
		t.Fatalf("SendMessage LAN: %v", err)
	}
	if got := peerKeyLookups.Load(); got != 0 {
		t.Fatalf("successful LAN file send must not query relay peer directory, got %d lookups", got)
	}
	if !resLAN.Delivered || resLAN.Via != ViaLAN || len(resLAN.Files) != 2 {
		t.Fatalf("expected LAN delivery with 2 files, got %+v", resLAN)
	}
	if resLAN.Files[0].Transport != PeerFileTransportLAN || resLAN.Files[1].Transport != PeerFileTransportLAN {
		t.Fatalf("expected LAN transport on refs, got %+v", resLAN.Files)
	}
	gotTxt, err := os.ReadFile(filepath.Join(recvDir, "1_lan_0_notes.txt"))
	if err != nil || !bytes.Equal(gotTxt, txtBytes) {
		t.Fatalf("LAN decrypted notes.txt mismatch: err=%v len=%d", err, len(gotTxt))
	}
	gotBin, err := os.ReadFile(filepath.Join(recvDir, "1_lan_1_payload.bin"))
	if err != nil || !bytes.Equal(gotBin, binBytes) {
		t.Fatalf("LAN decrypted payload.bin mismatch: err=%v len=%d", err, len(gotBin))
	}

	// 2) File-only send (empty text) over LAN bundle.
	resFileOnly, err := fmA.SendMessage(ctx, SendRequest{
		FriendDeviceID: rmB.Identity().DeviceID(),
		LocalTopicID:   "topic-a",
		Text:           "",
		FilePaths:      []string{txtPath},
	})
	if err != nil || !resFileOnly.Delivered || resFileOnly.Via != ViaLAN || len(resFileOnly.Files) != 1 {
		t.Fatalf("file-only LAN send failed: res=%+v err=%v", resFileOnly, err)
	}

	// 3) Duplicate ReqID over LAN bundle returns cached Ack without re-materializing or invoking handler twice.
	var encDup bytes.Buffer
	encRes, err := EncryptFileStream(bytes.NewReader(txtBytes), &encDup)
	if err != nil {
		t.Fatal(err)
	}
	dupPayload, _ := json.Marshal(messagePayload{
		ReqID:    "fm_dedup_bundle_1",
		ThreadID: "ft_dedup_1",
		Hop:      1,
		Text:     "dedup",
		Files: []PeerFileRef{{
			FileID:     "lan_0",
			Transport:  PeerFileTransportLAN,
			Name:       "dup.txt",
			Size:       encRes.PlainSize,
			SHA256:     encRes.PlainSHA256,
			FileKeyB64: encRes.FileKeyB64,
			NonceB64:   encRes.NonceB64,
		}},
	})
	dupPacket, err := SealPacket(rmA.Identity(), rmB.Identity().DeviceID(), rmB.Identity().PublicBytes(), KindFileMessage, dupPayload)
	if err != nil {
		t.Fatal(err)
	}
	dupBody := buildRawLANBundle(dupPacket, [][]byte{encDup.Bytes()}, nil)
	beforeDup := len(gotMsgs)
	st1, ack1 := postRawLANBundle(t, bAddr, dupBody)
	st2, ack2 := postRawLANBundle(t, bAddr, dupBody)
	if st1 != http.StatusOK || st2 != http.StatusOK || !bytes.Equal(ack1, ack2) {
		t.Fatalf("dedup bundle failed: st1=%d st2=%d sameAck=%v", st1, st2, bytes.Equal(ack1, ack2))
	}
	if len(gotMsgs) != beforeDup+1 {
		t.Fatalf("expected duplicate ReqID to invoke handler once, got %d new calls", len(gotMsgs)-beforeDup)
	}

	// Reusing a successful request ID must not bypass the endpoint or transport checks.
	if _, _, err := sendLANPacket(ctx, bAddr, dupPacket); err == nil {
		t.Error("cached LAN packet accepted without bundle")
	}
	var mixed messagePayload
	if err := json.Unmarshal(dupPayload, &mixed); err != nil {
		t.Fatal(err)
	}
	other := mixed.Files[0]
	other.Transport = PeerFileTransportRelay
	mixed.Files = append(mixed.Files, other)
	raw, _ := json.Marshal(mixed)
	bad, err := SealPacket(rmA.Identity(), rmB.Identity().DeviceID(), rmB.Identity().PublicBytes(), KindFileMessage, raw)
	if err != nil {
		t.Fatal(err)
	}
	if st, _ := postRawLANBundle(t, bAddr, buildRawLANBundle(bad, [][]byte{encDup.Bytes()}, nil)); st != http.StatusForbidden {
		t.Errorf("mixed bundle with cached ID: got %d, want 403", st)
	}

	// 4) LAN 404 (older peer without /friends/v1/bundle) -> automatic fallback to Relay encrypted bucket.
	oldPeerSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set(lanHeaderMarker, "1")
		http.NotFound(w, r)
	}))
	defer oldPeerSrv.Close()
	staleLAN := []string{oldPeerSrv.Listener.Addr().String()}
	if _, err := fmA.UpdateFriendFields(ctx, rmB.Identity().DeviceID(), nil, &staleLAN, nil, nil, nil); err != nil {
		t.Fatalf("set stale LAN: %v", err)
	}
	resRelay, err := fmA.SendMessage(ctx, SendRequest{
		FriendDeviceID: rmB.Identity().DeviceID(),
		LocalTopicID:   "topic-a",
		Text:           "LAN 不可用，自动走中继",
		FilePaths:      []string{binPath},
	})
	if err != nil {
		t.Fatalf("SendMessage relay fallback: %v", err)
	}
	if !resRelay.Delivered || resRelay.Via != ViaRelay || len(resRelay.Files) != 1 || resRelay.Files[0].Transport != PeerFileTransportRelay {
		t.Fatalf("expected relay fallback delivery, got %+v", resRelay)
	}
	gotRelayBin, err := os.ReadFile(filepath.Join(recvDir, fmt.Sprintf("%d_relay_0_payload.bin", len(gotMsgs))))
	if err != nil || !bytes.Equal(gotRelayBin, binBytes) {
		t.Fatalf("relay decrypted payload.bin mismatch: err=%v len=%d", err, len(gotRelayBin))
	}

	// After successful receipt and decryption, the relay blob is immediately burned.
	if _, err := fmB.MaterializeIncomingFile(ctx, rmA.Identity().DeviceID(), gotMsgs[len(gotMsgs)-1].Files[0], filepath.Join(recvDir, "redownload")); !errors.Is(err, ErrFriendFileNotFound) {
		t.Errorf("expected burned peer file to return ErrFriendFileNotFound, got: %v", err)
	}

	// A fresh unburned relay reference must still reject a mismatched sender with ErrFriendFileForbidden.
	encBuf := bytes.NewBuffer(nil)
	encRes, encErr := EncryptFileStream(bytes.NewReader([]byte("sender-check")), encBuf)
	if encErr != nil {
		t.Fatal(encErr)
	}
	freshMeta, err := fmA.uploadPeerFileToRelay(ctx, rmA.Identity(), hubSrv.URL, rmB.Identity().DeviceID(), bytes.NewReader(encBuf.Bytes()), encRes.CipherSize, encRes.CipherHash)
	if err != nil {
		t.Fatalf("upload fresh peer file: %v", err)
	}
	freshRef := PeerFileRef{
		FileID:     freshMeta.FileID,
		Name:       "check.txt",
		Transport:  PeerFileTransportRelay,
		HubURL:     hubSrv.URL,
		Size:       encRes.PlainSize,
		SHA256:     encRes.PlainSHA256,
		FileKeyB64: encRes.FileKeyB64,
		NonceB64:   encRes.NonceB64,
	}
	if _, err := fmB.MaterializeIncomingFile(ctx, "different-sender", freshRef, filepath.Join(recvDir, "other")); !errors.Is(err, ErrFriendFileForbidden) {
		t.Errorf("mismatched sender: %v", err)
	}

	// 5) Mid-stream drop / broken LAN bundle automatically falls back to relay for the full batch (including empty file).
	var bundleAttempts atomic.Int32
	brokenSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		bundleAttempts.Add(1)
		// Read partial body then hijack and close abruptly mid-stream.
		var partial [32]byte
		_, _ = r.Body.Read(partial[:])
		if hj, ok := w.(http.Hijacker); ok {
			if conn, _, herr := hj.Hijack(); herr == nil {
				_ = conn.Close()
				return
			}
		}
		http.Error(w, "stream aborted", http.StatusInternalServerError)
	}))
	defer brokenSrv.Close()
	brokenLAN := []string{brokenSrv.Listener.Addr().String()}
	if _, err := fmA.UpdateFriendFields(ctx, rmB.Identity().DeviceID(), nil, &brokenLAN, nil, nil, nil); err != nil {
		t.Fatal(err)
	}
	emptyPath := filepath.Join(srcDir, "empty")
	if err := os.WriteFile(emptyPath, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	batch, err := fmA.SendMessage(ctx, SendRequest{FriendDeviceID: rmB.Identity().DeviceID(), FilePaths: []string{txtPath, emptyPath}})
	if err != nil || !batch.Delivered || batch.Via != ViaRelay || bundleAttempts.Load() != 1 || len(batch.Files) != 2 || batch.Files[0].Transport != PeerFileTransportRelay || batch.Files[1].Transport != PeerFileTransportRelay {
		t.Fatalf("mid-stream LAN drop fallback: %+v attempts=%d err=%v", batch, bundleAttempts.Load(), err)
	}
	if got, err := os.ReadFile(filepath.Join(recvDir, fmt.Sprintf("%d_relay_1_empty", len(gotMsgs)))); err != nil || len(got) != 0 {
		t.Fatalf("empty file: %v len=%d", err, len(got))
	}
}

func TestFriendSendFilesSecurityCounterexamples(t *testing.T) {
	t.Parallel()
	ctx := context.Background()

	hub := relay.NewHub("", nil, "test-1.0")
	if err := hub.EnableRooms(t.TempDir()); err != nil {
		t.Fatalf("enable rooms: %v", err)
	}
	defer hub.Close()
	hubSrv := httptest.NewServer(hub.Handler())
	defer hubSrv.Close()

	cats := []store.Agent{{ID: "banban", Name: "斑斑", DisplayName: "斑斑", Available: true}}
	rmA, fmA := setupTestHost(t, hubSrv.URL, "FriendA", true, cats)
	rmB, fmB := setupTestHost(t, hubSrv.URL, "HostB", true, cats)
	rmStranger, _ := setupTestHost(t, hubSrv.URL, "Stranger", false, cats)

	connectFriendsPair(t, fmA, fmB, rmA, rmB)

	recvDir := t.TempDir()
	var handlerCalls atomic.Int32
	fmB.SetIncomingHandler(func(ctx context.Context, msg IncomingMessage) (IncomingResult, error) {
		handlerCalls.Add(1)
		var written []string
		for i, ref := range msg.Files {
			dest := filepath.Join(recvDir, fmt.Sprintf("%s_%d_%s", msg.ThreadID, i, ref.Name))
			if _, err := fmB.MaterializeIncomingFile(ctx, msg.Friend.DeviceID, ref, dest); err != nil {
				for _, p := range written {
					_ = os.Remove(p)
				}
				return IncomingResult{}, err
			}
			written = append(written, dest)
		}
		return IncomingResult{LocalTopicID: "topic-b", LocalAgentID: msg.TargetCatID, TargetCat: msg.TargetCatName}, nil
	})

	snapB := fmB.Snapshot(ctx)
	bAddr := fmt.Sprintf("127.0.0.1:%d", snapB.EffectivePort)

	plain := []byte("secret-owned-by-A")
	var encBuf bytes.Buffer
	encRes, err := EncryptFileStream(bytes.NewReader(plain), &encBuf)
	if err != nil {
		t.Fatal(err)
	}
	cipherBytes := encBuf.Bytes()

	makeFilePacket := func(sender *relay.IdentityKey, reqID, threadID string, refs []PeerFileRef) []byte {
		payload, _ := json.Marshal(messagePayload{
			ReqID:    reqID,
			ThreadID: threadID,
			Hop:      1,
			Text:     "bundle",
			Files:    refs,
		})
		pkt, err := SealPacket(sender, rmB.Identity().DeviceID(), rmB.Identity().PublicBytes(), KindFileMessage, payload)
		if err != nil {
			t.Fatal(err)
		}
		return pkt
	}
	baseRef := PeerFileRef{
		FileID:     "lan_0",
		Transport:  PeerFileTransportLAN,
		Name:       "secret.txt",
		Size:       encRes.PlainSize,
		SHA256:     encRes.PlainSHA256,
		FileKeyB64: encRes.FileKeyB64,
		NonceB64:   encRes.NonceB64,
	}

	// 1) Stranger (non-friend) sending signed bundle -> 403 Forbidden before reading/writing any file.
	strangerPkt := makeFilePacket(rmStranger.Identity(), "fm_stranger", "ft_stranger", []PeerFileRef{baseRef})
	if st, _ := postRawLANBundle(t, bAddr, buildRawLANBundle(strangerPkt, [][]byte{cipherBytes}, nil)); st != http.StatusForbidden {
		t.Fatalf("stranger bundle status = %d, want 403", st)
	}
	if handlerCalls.Load() != 0 {
		t.Fatalf("stranger bundle must not reach handler, calls=%d", handlerCalls.Load())
	}

	// 2) Non-file packet kind on /friends/v1/bundle -> 400 Bad Request.
	plainMsgPayload, _ := json.Marshal(messagePayload{ReqID: "fm_plain", ThreadID: "ft_plain", Hop: 1, Text: "hi"})
	plainMsgPkt, err := SealPacket(rmA.Identity(), rmB.Identity().DeviceID(), rmB.Identity().PublicBytes(), KindMessage, plainMsgPayload)
	if err != nil {
		t.Fatal(err)
	}
	if st, _ := postRawLANBundle(t, bAddr, buildRawLANBundle(plainMsgPkt, nil, nil)); st != http.StatusBadRequest {
		t.Fatalf("non-file packet on bundle status = %d, want 400", st)
	}

	// 3) Tampered ciphertext byte fails AEAD verification and leaves zero files on disk.
	tampered := append([]byte(nil), cipherBytes...)
	tampered[len(tampered)-1] ^= 0xff
	tamperPkt := makeFilePacket(rmA.Identity(), "fm_tamper", "ft_tamper", []PeerFileRef{baseRef})
	if st, _ := postRawLANBundle(t, bAddr, buildRawLANBundle(tamperPkt, [][]byte{tampered}, nil)); st != http.StatusForbidden {
		t.Fatalf("tampered bundle status = %d, want 403", st)
	}
	if entries, _ := os.ReadDir(recvDir); len(entries) != 0 {
		t.Fatalf("tampered bundle must leave zero files, found %d", len(entries))
	}

	// 4) Truncated second file cleans up first file atomically; trailing garbage is also rejected with zero files left.
	ref2 := baseRef
	ref2.FileID = "lan_1"
	ref2.Name = "second.txt"
	truncPkt := makeFilePacket(rmA.Identity(), "fm_trunc", "ft_trunc", []PeerFileRef{baseRef, ref2})
	truncBody := buildRawLANBundle(truncPkt, [][]byte{cipherBytes, cipherBytes[:len(cipherBytes)/2]}, nil)
	if st, _ := postRawLANBundle(t, bAddr, truncBody); st == http.StatusOK {
		t.Fatalf("truncated 2nd segment must fail, got 200")
	}
	if entries, _ := os.ReadDir(recvDir); len(entries) != 0 {
		t.Fatalf("truncated bundle must clean up 1st file, found %d", len(entries))
	}

	trailPkt := makeFilePacket(rmA.Identity(), "fm_trail", "ft_trail", []PeerFileRef{baseRef})
	if st, _ := postRawLANBundle(t, bAddr, buildRawLANBundle(trailPkt, [][]byte{cipherBytes}, []byte("junk"))); st == http.StatusOK {
		t.Fatalf("bundle with trailing garbage must fail, got 200")
	}
	if entries, _ := os.ReadDir(recvDir); len(entries) != 0 {
		t.Fatalf("trailing garbage must leave zero files, found %d", len(entries))
	}

	// 5) Invalid frame sizes never leave a partial file or produce an Ack.
	for _, n := range []uint32{0, 1, maxWirePacketBytes, maxWirePacketBytes + 1, ^uint32(0)} {
		if st, _ := postRawLANBundle(t, bAddr, binary.BigEndian.AppendUint32(nil, n)); st != http.StatusBadRequest {
			t.Errorf("packetLen=%d without packet: status=%d", n, st)
		}
	}
	size := uint64(len(cipherBytes))
	for _, n := range []uint64{0, size - 1, size + 1, relay.MaxPeerCipherBytes, relay.MaxPeerCipherBytes + 1, ^uint64(0)} {
		body := buildRawLANBundle(trailPkt, [][]byte{cipherBytes}, nil)
		binary.BigEndian.PutUint64(body[4+len(trailPkt):], n)
		want := http.StatusForbidden
		if n > relay.MaxPeerCipherBytes {
			want = http.StatusRequestEntityTooLarge
		}
		if st, _ := postRawLANBundle(t, bAddr, body); st != want {
			t.Errorf("cipherLen=%d status=%d, want %d", n, st, want)
		}
	}
	if entries, err := os.ReadDir(recvDir); err != nil || len(entries) != 0 {
		t.Fatalf("bad frame cleanup: %v, %v", entries, err)
	}

	// 6) Sensitive path inside dataDir (relay.json) is blocked.
	sensitivePath := filepath.Join(fmA.DataDir(), "relay.json")
	if _, err := fmA.SendMessage(ctx, SendRequest{
		FriendDeviceID: rmB.Identity().DeviceID(),
		FilePaths:      []string{sensitivePath},
	}); !errors.Is(err, ErrSensitiveUploadPath) {
		t.Fatalf("expected ErrSensitiveUploadPath for relay.json, got %v", err)
	}

	// 7) Exceeding MaxFriendFilesPerMessage (> 8) is rejected.
	nineFiles := make([]string, MaxFriendFilesPerMessage+1)
	okFile := filepath.Join(t.TempDir(), "ok.txt")
	_ = os.WriteFile(okFile, []byte("ok"), 0o600)
	for i := range nineFiles {
		nineFiles[i] = okFile
	}
	if _, err := fmA.SendMessage(ctx, SendRequest{
		FriendDeviceID: rmB.Identity().DeviceID(),
		FilePaths:      nineFiles,
	}); !errors.Is(err, ErrTooManyFriendFiles) {
		t.Fatalf("expected ErrTooManyFriendFiles, got %v", err)
	}

	// 8) Reuses incoming friend message rate limit (429 stops without falling back to relay).
	manualLAN := []string{bAddr}
	if _, err := fmA.UpdateFriendFields(ctx, rmB.Identity().DeviceID(), nil, &manualLAN, nil, nil, nil); err != nil {
		t.Fatal(err)
	}
	fmB.rateMu.Lock()
	fmB.msgRateLimit = 1
	fmB.msgRateByPeer = make(map[string][]time.Time)
	fmB.rateMu.Unlock()
	if _, err := fmA.SendMessage(ctx, SendRequest{FriendDeviceID: rmB.Identity().DeviceID(), FilePaths: []string{okFile}}); err != nil {
		t.Fatalf("first message within limit failed: %v", err)
	}
	if _, err := fmA.SendMessage(ctx, SendRequest{FriendDeviceID: rmB.Identity().DeviceID(), FilePaths: []string{okFile}}); !errors.Is(err, ErrRateLimited) {
		t.Fatalf("expected ErrRateLimited on 2nd send, got %v", err)
	}

	// 9) PublicRelayDisabled blocks downloading from an untrusted relay hub URL.
	rmB.SetPolicy(relay.Policy{DisablePublicRelay: true})
	emptyURL := ""
	_, _ = rmB.UpdateConfig(nil, &emptyURL, nil, nil)
	if _, err := fmB.MaterializeIncomingFile(ctx, rmA.Identity().DeviceID(), PeerFileRef{
		FileID:     "pf_blocked1234",
		Transport:  PeerFileTransportRelay,
		HubURL:     "https://relay.example.com",
		Name:       "x.txt",
		FileKeyB64: encRes.FileKeyB64,
		NonceB64:   encRes.NonceB64,
	}, filepath.Join(t.TempDir(), "blocked.txt")); !errors.Is(err, relay.ErrPublicRelayDisabled) {
		t.Fatalf("expected ErrPublicRelayDisabled when public relay is disabled, got %v", err)
	}
}

func TestFriendConcurrentRetryAfterBrokenStream(t *testing.T) {
	t.Parallel()
	synctest.Test(t, func(t *testing.T) {
		m := &Manager{inFlight: make(map[string]*dedupFlight), recentReplies: make(map[string]dedupEntry)}
		release := make(chan struct{})
		go func() {
			_, err := m.runDeduped(t.Context(), "peer:id", func() ([]byte, error) {
				<-release
				return nil, io.ErrUnexpectedEOF
			})
			if !errors.Is(err, io.ErrUnexpectedEOF) {
				t.Errorf("first attempt: %v", err)
			}
		}()
		synctest.Wait()
		var calls atomic.Int32
		for range 2 {
			go func() {
				ack, err := m.runDeduped(t.Context(), "peer:id", func() ([]byte, error) {
					calls.Add(1)
					return []byte("accepted"), nil
				})
				if err != nil || string(ack) != "accepted" {
					t.Errorf("retry: ack=%q err=%v", ack, err)
				}
			}()
		}
		synctest.Wait()
		ctx, cancel := context.WithCancel(t.Context())
		cancel()
		if _, err := m.runDeduped(ctx, "peer:id", func() ([]byte, error) {
			t.Fatal("canceled duplicate delivered")
			return nil, nil
		}); !errors.Is(err, context.Canceled) {
			t.Fatalf("canceled waiter: %v", err)
		}
		if calls.Load() != 0 {
			t.Fatal("concurrent deliveries")
		}
		close(release)
		synctest.Wait()
		if calls.Load() != 1 {
			t.Errorf("retry deliveries=%d, want one", calls.Load())
		}
	})
}
