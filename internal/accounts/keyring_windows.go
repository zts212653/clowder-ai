//go:build windows

package accounts

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"runtime"
	"unicode/utf16"
	"unsafe"

	"golang.org/x/sys/windows"
)

const (
	winCredTypeGeneric         = 1
	winCredPersistLocalMachine = 2
)

type winCredential struct {
	Flags              uint32
	Type               uint32
	TargetName         *uint16
	Comment            *uint16
	LastWritten        windows.Filetime
	CredentialBlobSize uint32
	CredentialBlob     *byte
	Persist            uint32
	AttributeCount     uint32
	Attributes         uintptr
	TargetAlias        *uint16
	UserName           *uint16
}

var (
	modAdvapi32   = windows.NewLazySystemDLL("advapi32.dll")
	procCredRead  = modAdvapi32.NewProc("CredReadW")
	procCredWrite = modAdvapi32.NewProc("CredWriteW")
	procCredFree  = modAdvapi32.NewProc("CredFree")
)

func winCredTargetName(service, account string) string {
	if account == "" {
		return service
	}
	return service + ":" + account
}

// decodeWindowsCredBlob converts raw Windows Credential Manager bytes into UTF-8 text.
// Native go-keyring / Antigravity entries are stored as UTF-8 bytes, while some Windows tools
// store UTF-16LE bytes; handle both cleanly without mangling valid JSON.
func decodeWindowsCredBlob(blob []byte) []byte {
	if len(blob) == 0 {
		return nil
	}
	if len(blob)%2 == 0 && looksLikeUTF16LE(blob) {
		u16 := make([]uint16, len(blob)/2)
		for i := range u16 {
			u16[i] = uint16(blob[2*i]) | uint16(blob[2*i+1])<<8
		}
		decoded := string(utf16.Decode(u16))
		return bytes.TrimSpace(bytes.TrimRight([]byte(decoded), "\x00"))
	}
	return bytes.TrimSpace(bytes.TrimRight(blob, "\x00"))
}

func looksLikeUTF16LE(b []byte) bool {
	limit := len(b)
	if limit > 32 {
		limit = 32
	}
	nullOdd := 0
	pairs := limit / 2
	if pairs == 0 {
		return false
	}
	for i := 0; i < pairs; i++ {
		if b[2*i+1] == 0 {
			nullOdd++
		}
	}
	return nullOdd*2 >= pairs
}

func (m *Manager) readKeyringPlatform(_ context.Context, service, account string) ([]byte, bool) {
	target, err := windows.UTF16PtrFromString(winCredTargetName(service, account))
	if err != nil {
		return nil, false
	}
	var cred *winCredential
	r1, _, _ := procCredRead.Call(
		uintptr(unsafe.Pointer(target)),
		uintptr(winCredTypeGeneric),
		0,
		uintptr(unsafe.Pointer(&cred)),
	)
	runtime.KeepAlive(target)
	if r1 == 0 || cred == nil {
		return nil, false
	}
	defer procCredFree.Call(uintptr(unsafe.Pointer(cred)))

	if cred.CredentialBlobSize == 0 || cred.CredentialBlob == nil {
		return nil, false
	}
	blob := make([]byte, cred.CredentialBlobSize)
	copy(blob, unsafe.Slice(cred.CredentialBlob, cred.CredentialBlobSize))
	out := decodeWindowsCredBlob(blob)
	if len(out) == 0 {
		return nil, false
	}
	return out, true
}

func (m *Manager) writeKeyringPlatform(_ context.Context, service, account string, raw []byte) error {
	payload := bytes.TrimSpace(raw)
	if len(payload) == 0 {
		return errors.New("keyring payload is empty")
	}
	target, err := windows.UTF16PtrFromString(winCredTargetName(service, account))
	if err != nil {
		return err
	}
	user, err := windows.UTF16PtrFromString(account)
	if err != nil {
		return err
	}
	cred := winCredential{
		Type:               winCredTypeGeneric,
		TargetName:         target,
		UserName:           user,
		CredentialBlobSize: uint32(len(payload)),
		CredentialBlob:     &payload[0],
		Persist:            winCredPersistLocalMachine,
	}
	r1, _, callErr := procCredWrite.Call(
		uintptr(unsafe.Pointer(&cred)),
		0,
	)
	runtime.KeepAlive(target)
	runtime.KeepAlive(user)
	runtime.KeepAlive(payload)
	runtime.KeepAlive(&cred)
	if r1 == 0 {
		if callErr != nil && !errors.Is(callErr, windows.ERROR_SUCCESS) {
			return fmt.Errorf("CredWriteW %s: %w", winCredTargetName(service, account), callErr)
		}
		return fmt.Errorf("CredWriteW %s failed", winCredTargetName(service, account))
	}
	return nil
}
