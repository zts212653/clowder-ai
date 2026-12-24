package server

import (
	"crypto/rand"
	"github.com/meow-club/clowder-ai-air/internal/procutil"
	"golang.org/x/sys/windows"
	"os"
	"unsafe"
)

// Windows ignores Unix mode bits. Create the temporary file with a protected
// user-only DACL before writing any bytes, then publish it atomically.
func writeDesktopCredential(path string, data []byte) error {
	user, err := windows.GetCurrentProcessToken().GetTokenUser()
	if err != nil {
		return err
	}
	sd, err := windows.SecurityDescriptorFromString("D:P(A;;FA;;;" + user.User.Sid.String() + ")")
	if err != nil {
		return err
	}
	tmp := path + "." + rand.Text()
	name, err := windows.UTF16PtrFromString(tmp)
	if err != nil {
		return err
	}
	sa := windows.SecurityAttributes{SecurityDescriptor: sd}
	sa.Length = uint32(unsafe.Sizeof(sa))
	h, err := windows.CreateFile(name, windows.GENERIC_WRITE, 0, &sa, windows.CREATE_NEW, windows.FILE_ATTRIBUTE_NORMAL, 0)
	if err != nil {
		return err
	}
	f := os.NewFile(uintptr(h), tmp)
	defer procutil.Remove(tmp)
	defer f.Close()
	if _, err = f.Write(data); err != nil {
		return err
	}
	if err = f.Close(); err != nil {
		return err
	}
	return procutil.RenameWithRetry(tmp, path)
}
