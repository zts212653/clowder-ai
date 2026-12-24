//go:build windows

package netproxy

import (
	"fmt"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
)

const (
	winCertStoreReadOnlyFlag = 0x00008000
)

func resolveSystemCABundlePath() (string, error) {
	ders := collectWindowsSystemCertsDER()
	pemBytes, count := filterAndEncodeDERCerts(ders, time.Now())
	if count == 0 {
		return "", fmt.Errorf("no valid Windows CA certificates found")
	}
	target := defaultCABundleCachePath()
	if err := writeBundleIfChanged(target, pemBytes); err != nil {
		return "", err
	}
	return target, nil
}

// collectWindowsSystemCertsDER reads Root and CA (intermediate) certificates
// from both LocalMachine and CurrentUser Windows stores via CryptoAPI with zero
// subprocesses and zero console windows.
func collectWindowsSystemCertsDER() [][]byte {
	type storeSpec struct {
		name  string
		flags uint32
	}
	specs := []storeSpec{
		{name: "ROOT", flags: windows.CERT_SYSTEM_STORE_LOCAL_MACHINE | winCertStoreReadOnlyFlag},
		{name: "ROOT", flags: windows.CERT_SYSTEM_STORE_CURRENT_USER | winCertStoreReadOnlyFlag},
		{name: "CA", flags: windows.CERT_SYSTEM_STORE_LOCAL_MACHINE | winCertStoreReadOnlyFlag},
		{name: "CA", flags: windows.CERT_SYSTEM_STORE_CURRENT_USER | winCertStoreReadOnlyFlag},
	}
	var out [][]byte
	for _, sp := range specs {
		out = append(out, readWindowsCertStoreDER(sp.name, sp.flags)...)
	}
	return out
}

func readWindowsCertStoreDER(storeName string, flags uint32) [][]byte {
	namePtr, err := windows.UTF16PtrFromString(storeName)
	if err != nil {
		return nil
	}
	store, err := windows.CertOpenStore(
		windows.CERT_STORE_PROV_SYSTEM,
		0,
		0,
		flags,
		uintptr(unsafe.Pointer(namePtr)),
	)
	if err != nil || store == 0 {
		return nil
	}
	defer func() { _ = windows.CertCloseStore(store, 0) }()

	var out [][]byte
	var prev *windows.CertContext
	for {
		ctx, err := windows.CertEnumCertificatesInStore(store, prev)
		if err != nil || ctx == nil {
			break
		}
		prev = ctx
		if ctx.EncodedCert == nil || ctx.Length == 0 || ctx.Length > 1<<20 {
			continue
		}
		raw := unsafe.Slice(ctx.EncodedCert, int(ctx.Length))
		copied := make([]byte, len(raw))
		copy(copied, raw)
		out = append(out, copied)
	}
	return out
}
