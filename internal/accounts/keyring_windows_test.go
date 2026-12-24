//go:build windows

package accounts

import (
	"testing"
	"unicode/utf16"
)

func TestDecodeWindowsCredBlobUTF8AndUTF16LE(t *testing.T) {
	t.Parallel()
	utf8Sample := []byte(`{"id_token_email":"user@example.com","unified":true}`)
	if got := string(decodeWindowsCredBlob(utf8Sample)); got != string(utf8Sample) {
		t.Fatalf("UTF-8 decode mismatch: got %q, want %q", got, string(utf8Sample))
	}

	u16 := utf16.Encode([]rune(`{"id_token_email":"utf16@example.com"}`))
	u16Bytes := make([]byte, len(u16)*2+2)
	for i, v := range u16 {
		u16Bytes[2*i] = byte(v)
		u16Bytes[2*i+1] = byte(v >> 8)
	}
	if got := string(decodeWindowsCredBlob(u16Bytes)); got != `{"id_token_email":"utf16@example.com"}` {
		t.Fatalf("UTF-16LE decode mismatch: got %q", got)
	}
}
