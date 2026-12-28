//go:build windows

package procutil

import (
	"encoding/binary"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"syscall"
	"unicode/utf16"

	"golang.org/x/sys/windows"
)

const (
	ioReparseTagMountPoint uint32 = 0xA0000003
	fsctlSetReparsePoint   uint32 = 0x000900A4
	maxReparseDataBufSize         = 16 * 1024
)

func linkDirWithSymlink(target, linkPath string, symlinkFn func(oldname, newname string) error) error {
	if symlinkFn != nil {
		if err := symlinkFn(target, linkPath); err == nil {
			return nil
		}
	}
	return createWindowsJunction(target, linkPath)
}

func linkFileWithSymlink(target, linkPath string, symlinkFn func(oldname, newname string) error) error {
	var symErr error
	if symlinkFn != nil {
		if err := symlinkFn(target, linkPath); err == nil {
			return nil
		} else {
			symErr = err
		}
	}
	info, err := os.Stat(target)
	if err != nil {
		return err
	}
	if !info.Mode().IsRegular() {
		if symErr != nil {
			return symErr
		}
		return fmt.Errorf("hard link target is not a regular file: %s", target)
	}
	if err := os.Link(target, linkPath); err == nil {
		return nil
	} else if symErr != nil {
		return fmt.Errorf("symlink failed (%v); hard link fallback failed: %w", symErr, err)
	} else {
		return err
	}
}

// CreateWindowsJunction creates an NTFS directory junction at linkPath pointing to
// local directory target without requiring administrator privileges or Developer Mode.
func CreateWindowsJunction(target, linkPath string) error {
	return createWindowsJunction(target, linkPath)
}

func createWindowsJunction(target, linkPath string) error {
	info, err := os.Stat(target)
	if err != nil {
		return err
	}
	if !info.IsDir() {
		return fmt.Errorf("junction target is not a directory: %s", target)
	}
	absTarget, err := filepath.Abs(target)
	if err != nil {
		return err
	}
	printName := normalizeWindowsLinkTarget(filepath.Clean(absTarget))
	if len(printName) < 2 || printName[1] != ':' || !isASCIIAlpha(printName[0]) {
		return fmt.Errorf("junction requires a local drive target: %s", printName)
	}
	buf, err := buildMountPointReparseBuffer(printName)
	if err != nil {
		return err
	}
	if err := os.Mkdir(linkPath, 0o755); err != nil {
		return err
	}
	linkUTF16, err := windows.UTF16PtrFromString(linkPath)
	if err != nil {
		_ = os.Remove(linkPath)
		return err
	}
	h, err := windows.CreateFile(
		linkUTF16,
		windows.GENERIC_WRITE,
		0,
		nil,
		windows.OPEN_EXISTING,
		windows.FILE_FLAG_BACKUP_SEMANTICS|windows.FILE_FLAG_OPEN_REPARSE_POINT,
		0,
	)
	if err != nil {
		_ = os.Remove(linkPath)
		return fmt.Errorf("open junction dir: %w", err)
	}
	var bytesReturned uint32
	ioErr := windows.DeviceIoControl(
		h,
		fsctlSetReparsePoint,
		&buf[0],
		uint32(len(buf)),
		nil,
		0,
		&bytesReturned,
		nil,
	)
	closeErr := windows.CloseHandle(h)
	if ioErr != nil {
		_ = os.Remove(linkPath)
		return fmt.Errorf("set mount point reparse point: %w", ioErr)
	}
	if closeErr != nil {
		_ = os.Remove(linkPath)
		return closeErr
	}
	return nil
}

func buildMountPointReparseBuffer(printName string) ([]byte, error) {
	substituteName := `\??\` + printName
	subU16 := utf16.Encode([]rune(substituteName))
	printU16 := utf16.Encode([]rune(printName))

	subByteLen := len(subU16) * 2
	printByteLen := len(printU16) * 2
	pathBufLen := (len(subU16) + 1 + len(printU16) + 1) * 2
	reparseDataLen := 8 + pathBufLen
	totalLen := 8 + reparseDataLen
	if totalLen > maxReparseDataBufSize {
		return nil, errors.New("junction target path exceeds maximum reparse buffer size")
	}

	buf := make([]byte, totalLen)
	binary.LittleEndian.PutUint32(buf[0:4], ioReparseTagMountPoint)
	binary.LittleEndian.PutUint16(buf[4:6], uint16(reparseDataLen))
	binary.LittleEndian.PutUint16(buf[6:8], 0)
	binary.LittleEndian.PutUint16(buf[8:10], 0)                     // SubstituteNameOffset
	binary.LittleEndian.PutUint16(buf[10:12], uint16(subByteLen))   // SubstituteNameLength
	binary.LittleEndian.PutUint16(buf[12:14], uint16(subByteLen+2)) // PrintNameOffset
	binary.LittleEndian.PutUint16(buf[14:16], uint16(printByteLen)) // PrintNameLength

	off := 16
	for _, u := range subU16 {
		binary.LittleEndian.PutUint16(buf[off:off+2], u)
		off += 2
	}
	off += 2 // UTF-16 NUL terminator for SubstituteName
	for _, u := range printU16 {
		binary.LittleEndian.PutUint16(buf[off:off+2], u)
		off += 2
	}
	// Trailing 2 bytes are already zeroed (UTF-16 NUL terminator for PrintName).
	return buf, nil
}

func readLinkFromInfo(path string, fi fs.FileInfo) (string, bool) {
	isSym := fi.Mode()&os.ModeSymlink != 0
	isReparse := isWindowsReparsePoint(fi)
	if !isSym && !isReparse {
		return "", false
	}
	target, err := os.Readlink(path)
	if err != nil {
		if isSym {
			return "", true
		}
		// Non-link reparse points (such as OneDrive cloud placeholders) fail
		// os.Readlink and must not be mistaken for symlinks or junctions.
		return "", false
	}
	return normalizeWindowsLinkTarget(target), true
}

func isLinkFileInfo(fi fs.FileInfo) bool {
	if fi.Mode()&os.ModeSymlink != 0 {
		return true
	}
	return isWindowsReparsePoint(fi)
}

func isWindowsReparsePoint(fi fs.FileInfo) bool {
	d, ok := fi.Sys().(*syscall.Win32FileAttributeData)
	return ok && d != nil && d.FileAttributes&windows.FILE_ATTRIBUTE_REPARSE_POINT != 0
}

func dirEntryIsDirOS(parentDir string, entry fs.DirEntry) bool {
	if entry.Type()&os.ModeIrregular == 0 {
		return false
	}
	fi, err := entry.Info()
	if err != nil {
		return false
	}
	d, ok := fi.Sys().(*syscall.Win32FileAttributeData)
	if !ok || d == nil || d.FileAttributes&windows.FILE_ATTRIBUTE_DIRECTORY == 0 {
		return false
	}
	fullPath := filepath.Join(parentDir, entry.Name())
	if IsUNCOrDevicePath(fullPath) {
		return false
	}
	target, isLink := windowsVolumeReadLink(fullPath)
	if !isLink || !isWindowsVolumeMountTarget(target) {
		return false
	}
	info, err := os.Stat(fullPath)
	return err == nil && info.IsDir()
}

func isWindowsSymlinkPrivilegeErr(err error) bool {
	return errors.Is(err, windows.ERROR_PRIVILEGE_NOT_HELD)
}
