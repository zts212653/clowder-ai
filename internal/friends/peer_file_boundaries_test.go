package friends

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/relay"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func TestFriendFileStreamBoundaries(t *testing.T) {
	t.Parallel()
	sizes := []int{
		0, 1,
		cgf2BlockDataCap - 1, cgf2BlockDataCap, cgf2BlockDataCap + 1,
		fileChunkPlainBytes - 1, fileChunkPlainBytes, fileChunkPlainBytes + 1,
		2 * fileChunkPlainBytes,
	}
	for _, size := range sizes {
		src := bytes.Repeat([]byte("a"), size)
		var encV2, outV2 bytes.Buffer
		resV2, err := EncryptFileStream(bytes.NewReader(src), &encV2)
		if err != nil {
			t.Fatal(err)
		}
		if want := CGF2CipherSize(int64(size)); resV2.CipherSize != want {
			t.Errorf("size=%d: CGF2CipherSize=%d, actual=%d", size, want, resV2.CipherSize)
		}
		if _, err = DecryptFileStream(&encV2, &outV2, resV2.FileKeyB64, resV2.NonceB64, resV2.PlainSHA256); err != nil || !bytes.Equal(src, outV2.Bytes()) {
			t.Errorf("v2 size=%d: %v, output=%d", size, err, outV2.Len())
		}

		var encV1, outV1 bytes.Buffer
		resV1, err := EncryptFileStreamV1(bytes.NewReader(src), &encV1)
		if err != nil {
			t.Fatal(err)
		}
		if want := CGF1CipherSize(int64(size)); resV1.CipherSize != want {
			t.Errorf("size=%d: CGF1CipherSize=%d, actual=%d", size, want, resV1.CipherSize)
		}
		if _, err = DecryptFileStream(&encV1, &outV1, resV1.FileKeyB64, resV1.NonceB64, resV1.PlainSHA256); err != nil || !bytes.Equal(src, outV1.Bytes()) {
			t.Errorf("v1 size=%d: %v, output=%d", size, err, outV1.Len())
		}
	}
}

func TestFriendFileSizeLimit(t *testing.T) {
	t.Parallel()
	m := &Manager{}
	path := filepath.Join(t.TempDir(), "file.bin")
	if err := os.WriteFile(path, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	for _, extra := range []int64{0, 1} {
		if err := os.Truncate(path, relay.DefaultMaxRoomFileBytes+extra); err != nil {
			t.Fatal(err)
		}
		files, cleanup, err := m.prepareEncryptedPeerFiles([]string{path})
		if cleanup != nil {
			cleanup()
		}
		if extra == 0 && (err != nil || len(files) != 1) {
			t.Errorf("20 MiB: %v", err)
		}
		if extra > 0 && !errors.Is(err, relay.ErrRoomFileTooLarge) {
			t.Errorf("20 MiB+1: %v", err)
		}
	}
}

func TestFriendSendFilesLAN20MiBAndFullBatch(t *testing.T) {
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
	rmA, fmA := setupTestHost(t, hubSrv.URL, "A", true, cats)
	rmB, fmB := setupTestHost(t, hubSrv.URL, "B", true, cats)
	connectFriendsPair(t, fmA, fmB, rmA, rmB)

	bAddr := fmt.Sprintf("127.0.0.1:%d", fmB.Snapshot(ctx).EffectivePort)
	manualLAN := []string{bAddr}
	if _, err := fmA.UpdateFriendFields(ctx, rmB.Identity().DeviceID(), nil, &manualLAN, nil, nil, nil); err != nil {
		t.Fatal(err)
	}

	recvDir := t.TempDir()
	var lastSaved []string
	fmB.SetIncomingHandler(func(ctx context.Context, msg IncomingMessage) (IncomingResult, error) {
		lastSaved = nil
		for i, ref := range msg.Files {
			dest := filepath.Join(recvDir, fmt.Sprintf("%s_%d_%s", msg.ThreadID, i, ref.Name))
			if _, err := fmB.MaterializeIncomingFile(ctx, msg.Friend.DeviceID, ref, dest); err != nil {
				return IncomingResult{}, err
			}
			lastSaved = append(lastSaved, dest)
		}
		return IncomingResult{LocalTopicID: "topic-b", LocalAgentID: msg.TargetCatID, TargetCat: msg.TargetCatName}, nil
	})

	// 1) Over-20 MiB (25 MiB) + exact 64 KiB boundary files streamed directly over LAN with no 20 MiB cap.
	const overRelaySize = relay.DefaultMaxRoomFileBytes + 5<<20 // 25 MiB
	srcDir := t.TempDir()
	bigPath := filepath.Join(srcDir, "over25m.bin")
	if err := os.WriteFile(bigPath, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Truncate(bigPath, overRelaySize); err != nil {
		t.Fatal(err)
	}
	exactChunk := bytes.Repeat([]byte{0x5a}, fileChunkPlainBytes)
	chunkPath := filepath.Join(srcDir, "exact64k.bin")
	if err := os.WriteFile(chunkPath, exactChunk, 0o600); err != nil {
		t.Fatal(err)
	}

	resBig, err := fmA.SendMessage(ctx, SendRequest{
		FriendDeviceID: rmB.Identity().DeviceID(),
		ThreadID:       "ft_over25m",
		FilePaths:      []string{bigPath, chunkPath},
	})
	if err != nil || !resBig.Delivered || resBig.Via != ViaLAN || len(resBig.Files) != 2 || len(lastSaved) != 2 {
		t.Fatalf("25MiB+64KiB LAN bundle failed: res=%+v saved=%d err=%v", resBig, len(lastSaved), err)
	}
	info, err := os.Stat(lastSaved[0])
	if err != nil || info.Size() != overRelaySize {
		t.Fatalf("25MiB size mismatch: err=%v size=%d", err, info.Size())
	}
	gotChunk, err := os.ReadFile(lastSaved[1])
	if err != nil || !bytes.Equal(gotChunk, exactChunk) {
		t.Fatalf("64KiB content mismatch: err=%v len=%d", err, len(gotChunk))
	}

	// 1b) >20 MiB file must NOT silently upload to relay when LAN is disabled/unreachable.
	noLAN := []string{}
	if _, err := fmA.UpdateFriendFields(ctx, rmB.Identity().DeviceID(), nil, &noLAN, nil, nil, nil); err != nil {
		t.Fatal(err)
	}
	if _, err := fmA.SendMessage(ctx, SendRequest{
		FriendDeviceID: rmB.Identity().DeviceID(),
		ThreadID:       "ft_over25m_relay_reject",
		FilePaths:      []string{bigPath},
	}); !errors.Is(err, ErrDirectLANRequired) {
		t.Fatalf("expected ErrDirectLANRequired when LAN unreachable for >20MiB file, got %v", err)
	}
	if _, err := fmA.UpdateFriendFields(ctx, rmB.Identity().DeviceID(), nil, &manualLAN, nil, nil, nil); err != nil {
		t.Fatal(err)
	}

	// 2) Full 8-file batch streamed in a single LAN bundle request with zero staging caps.
	batchPaths := make([]string, MaxFriendFilesPerMessage)
	wantHashes := make([]string, MaxFriendFilesPerMessage)
	for i := 0; i < MaxFriendFilesPerMessage; i++ {
		data := bytes.Repeat([]byte{byte('a' + i)}, 8192+i*137)
		sum := sha256.Sum256(data)
		wantHashes[i] = hex.EncodeToString(sum[:])
		p := filepath.Join(srcDir, fmt.Sprintf("batch_%d.dat", i))
		if err := os.WriteFile(p, data, 0o600); err != nil {
			t.Fatal(err)
		}
		batchPaths[i] = p
	}
	resBatch, err := fmA.SendMessage(ctx, SendRequest{
		FriendDeviceID: rmB.Identity().DeviceID(),
		ThreadID:       "ft_batch8",
		FilePaths:      batchPaths,
	})
	if err != nil || !resBatch.Delivered || resBatch.Via != ViaLAN || len(resBatch.Files) != MaxFriendFilesPerMessage || len(lastSaved) != MaxFriendFilesPerMessage {
		t.Fatalf("8-file LAN bundle failed: res=%+v saved=%d err=%v", resBatch, len(lastSaved), err)
	}
	for i, p := range lastSaved {
		got, err := os.ReadFile(p)
		if err != nil {
			t.Fatal(err)
		}
		sum := sha256.Sum256(got)
		if hex.EncodeToString(sum[:]) != wantHashes[i] {
			t.Fatalf("batch file %d digest mismatch", i)
		}
	}

	// 3) Transport=lan on plain /friends/v1/packet (without bundle stream) must be rejected.
	var enc bytes.Buffer
	encRes, err := EncryptFileStream(bytes.NewReader([]byte("x")), &enc)
	if err != nil {
		t.Fatal(err)
	}
	rawPayload, _ := json.Marshal(messagePayload{
		ReqID:    "fm_no_bundle",
		ThreadID: "ft_no_bundle",
		Hop:      1,
		Files: []PeerFileRef{{
			FileID:     "lan_0",
			Transport:  PeerFileTransportLAN,
			Name:       "x.txt",
			Size:       encRes.PlainSize,
			SHA256:     encRes.PlainSHA256,
			FileKeyB64: encRes.FileKeyB64,
			NonceB64:   encRes.NonceB64,
		}},
	})
	pkt, err := SealPacket(rmA.Identity(), rmB.Identity().DeviceID(), rmB.Identity().PublicBytes(), KindFileMessage, rawPayload)
	if err != nil {
		t.Fatal(err)
	}
	if _, _, err := sendLANPacket(ctx, bAddr, pkt); err == nil {
		t.Fatal("expected Transport=lan on /friends/v1/packet to be rejected")
	} else {
		var httpErr *lanHTTPError
		if !errors.As(err, &httpErr) || httpErr.status != http.StatusForbidden {
			t.Fatalf("expected 403 for lan file without bundle stream, got %v", err)
		}
	}
}

func TestFriendLANAddressSources(t *testing.T) {
	t.Parallel()
	for _, ip := range []string{"203.0.113.7", "100.63.255.255", "100.128.0.1", "224.0.0.1"} {
		if isUsableLANIPv4(net.ParseIP(ip)) {
			t.Errorf("non-LAN address advertised: %s", ip)
		}
	}
	f := Friend{ManualLANAddrs: []string{"127.0.0.1:2345"}, LANAddrs: []string{"localhost:80", "169.254.169.254:80", "127.0.0.1:80", "192.168.1.10:1234", "100.65.1.2:443", "10.0.0.1:0", "10.0.0.1:99?query"}}
	got := candidateLANAddrs(f)
	if len(got) != 3 || got[0] != "127.0.0.1:2345" || got[1] != "192.168.1.10:1234" || got[2] != "100.65.1.2:443" {
		t.Fatalf("unexpected LAN targets: %v", got)
	}
}

func TestIdleDeadlineConnRefreshesReadDuringLongWrite(t *testing.T) {
	t.Parallel()
	const (
		chunks    = 36
		chunkSize = 1024
		idle      = 400 * time.Millisecond
		pace      = 25 * time.Millisecond
	)
	ln, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()

	serverDone := make(chan error, 1)
	go func() {
		conn, aerr := ln.Accept()
		if aerr != nil {
			serverDone <- aerr
			return
		}
		defer conn.Close()
		buf := make([]byte, chunkSize)
		var total int
		for total < chunks*chunkSize {
			n, rerr := conn.Read(buf)
			total += n
			if rerr != nil {
				serverDone <- rerr
				return
			}
		}
		_, werr := conn.Write([]byte("OK"))
		serverDone <- werr
	}()

	raw, err := net.Dial("tcp4", ln.Addr().String())
	if err != nil {
		t.Fatal(err)
	}
	ic := &idleDeadlineConn{Conn: raw, idle: idle}
	defer ic.Close()

	// Block a concurrent Read (like net/http Transport.readLoop) while streaming writes
	// for ~900ms (> 2x idle). Active writes must keep extending the shared deadline.
	readRes := make(chan error, 1)
	go func() {
		var ack [2]byte
		_, rerr := io.ReadFull(ic, ack[:])
		if rerr != nil {
			readRes <- rerr
			return
		}
		if string(ack[:]) != "OK" {
			readRes <- fmt.Errorf("bad ack %q", string(ack[:]))
			return
		}
		readRes <- nil
	}()

	chunk := bytes.Repeat([]byte("A"), chunkSize)
	for i := 0; i < chunks; i++ {
		if _, werr := ic.Write(chunk); werr != nil {
			t.Fatalf("write %d failed: %v", i, werr)
		}
		if i+1 < chunks {
			time.Sleep(pace)
		}
	}
	if err := <-serverDone; err != nil {
		t.Fatalf("server failed: %v", err)
	}
	if err := <-readRes; err != nil {
		t.Fatalf("concurrent Read timed out despite active Writes: %v", err)
	}
}
