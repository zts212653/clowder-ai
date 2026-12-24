package friends

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"

	"github.com/meow-club/clowder-ai-air/internal/relay"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func TestFriendFileStreamBoundaries(t *testing.T) {
	t.Parallel()
	for _, size := range []int{0, 1, fileChunkPlainBytes - 1, fileChunkPlainBytes, fileChunkPlainBytes + 1, 2 * fileChunkPlainBytes} {
		src := bytes.Repeat([]byte("a"), size)
		var enc, out bytes.Buffer
		res, err := EncryptFileStream(bytes.NewReader(src), &enc)
		if err != nil {
			t.Fatal(err)
		}
		if _, err = DecryptFileStream(&enc, &out, res.FileKeyB64, res.NonceB64, res.PlainSHA256); err != nil || !bytes.Equal(src, out.Bytes()) {
			t.Errorf("size=%d: %v, output=%d", size, err, out.Len())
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

	// 1) Exact 20 MiB + exact 64 KiB boundary files in one LAN streaming bundle.
	srcDir := t.TempDir()
	bigPath := filepath.Join(srcDir, "max20m.bin")
	if err := os.WriteFile(bigPath, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Truncate(bigPath, relay.DefaultMaxRoomFileBytes); err != nil {
		t.Fatal(err)
	}
	exactChunk := bytes.Repeat([]byte{0x5a}, fileChunkPlainBytes)
	chunkPath := filepath.Join(srcDir, "exact64k.bin")
	if err := os.WriteFile(chunkPath, exactChunk, 0o600); err != nil {
		t.Fatal(err)
	}

	resBig, err := fmA.SendMessage(ctx, SendRequest{
		FriendDeviceID: rmB.Identity().DeviceID(),
		ThreadID:       "ft_max20m",
		FilePaths:      []string{bigPath, chunkPath},
	})
	if err != nil || !resBig.Delivered || resBig.Via != ViaLAN || len(resBig.Files) != 2 || len(lastSaved) != 2 {
		t.Fatalf("20MiB+64KiB LAN bundle failed: res=%+v saved=%d err=%v", resBig, len(lastSaved), err)
	}
	info, err := os.Stat(lastSaved[0])
	if err != nil || info.Size() != relay.DefaultMaxRoomFileBytes {
		t.Fatalf("20MiB size mismatch: err=%v size=%d", err, info.Size())
	}
	gotChunk, err := os.ReadFile(lastSaved[1])
	if err != nil || !bytes.Equal(gotChunk, exactChunk) {
		t.Fatalf("64KiB content mismatch: err=%v len=%d", err, len(gotChunk))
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
