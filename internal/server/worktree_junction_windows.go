package server

import (
	"context"
	"encoding/binary"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
	"github.com/meow-club/clowder-ai-air/internal/storage"
)

type junction struct {
	rel    string
	handle windows.Handle
}

func localMount(data []byte) bool {
	le := binary.LittleEndian
	if len(data) < 16 || le.Uint32(data) != windows.IO_REPARSE_TAG_MOUNT_POINT || int(le.Uint16(data[4:]))+8 != len(data) {
		return false
	}
	off, n := 16+int(le.Uint16(data[8:])), int(le.Uint16(data[10:]))
	if off%2 != 0 || n%2 != 0 || n < 14 || off+n > len(data) {
		return false
	}
	name := make([]uint16, n/2)
	for i := range name {
		name[i] = le.Uint16(data[off+2*i:])
		if name[i] == 0 {
			return false
		}
	}
	path := windows.UTF16ToString(name)
	const global = `\??\Global\`
	if len(path) >= len(global) && strings.EqualFold(path[:len(global)], global) {
		path = `\??\` + path[len(global):]
	}
	return strings.HasPrefix(path, "\\??\\") && len(path) >= 7 && path[5:7] == ":\\" && ((path[4] >= 'A' && path[4] <= 'Z') || (path[4] >= 'a' && path[4] <= 'z'))
}

func removableLink(data []byte) bool {
	le := binary.LittleEndian
	if len(data) < 20 || le.Uint32(data) != windows.IO_REPARSE_TAG_SYMLINK {
		return localMount(data)
	}
	if int(le.Uint16(data[4:]))+8 != len(data) || le.Uint32(data[16:])&^1 != 0 || le.Uint16(data[10:]) == 0 {
		return false
	}
	// Both UTF-16 names use byte offsets relative to PathBuffer.
	for _, field := range []int{8, 12} {
		off, n := 20+int(le.Uint16(data[field:])), int(le.Uint16(data[field+2:]))
		if off%2 != 0 || n%2 != 0 || off+n > len(data) {
			return false
		}
		for i := off; i < off+n; i += 2 {
			if le.Uint16(data[i:]) == 0 {
				return false
			}
		}
	}
	return true
}

func linkOpenPath(path string) string {
	if len(path) < 248 || !filepath.IsAbs(path) || strings.HasPrefix(path, "\\\\?\\") || strings.HasPrefix(path, "\\\\.\\") {
		return path
	}
	if strings.HasPrefix(path, "\\\\") {
		return "\\\\?\\UNC\\" + path[2:]
	}
	return "\\\\?\\" + path
}

func junctionHandle(path string) (windows.Handle, error) {
	p, err := windows.UTF16PtrFromString(linkOpenPath(path))
	if err != nil {
		return 0, err
	}
	h, err := windows.CreateFile(p, windows.DELETE|windows.FILE_READ_ATTRIBUTES, windows.FILE_SHARE_READ, nil, windows.OPEN_EXISTING, windows.FILE_FLAG_OPEN_REPARSE_POINT|windows.FILE_FLAG_BACKUP_SEMANTICS, 0)
	if err != nil {
		return 0, err
	}
	var buf [windows.MAXIMUM_REPARSE_DATA_BUFFER_SIZE]byte
	var n uint32
	err = windows.DeviceIoControl(h, windows.FSCTL_GET_REPARSE_POINT, nil, 0, &buf[0], uint32(len(buf)), &n, nil)
	if err != nil || !removableLink(buf[:n]) {
		windows.CloseHandle(h)
		if err == nil {
			err = storage.ErrUnsafe
		}
		return 0, err
	}
	return h, nil
}

// Pin each ancestor against rename while descending. Never open a reparse point as a directory.
func pinDirectory(path string) (windows.Handle, error) {
	p, err := windows.UTF16PtrFromString(linkOpenPath(path))
	if err != nil {
		return 0, err
	}
	h, err := windows.CreateFile(p, windows.FILE_READ_ATTRIBUTES, windows.FILE_SHARE_READ|windows.FILE_SHARE_WRITE, nil, windows.OPEN_EXISTING, windows.FILE_FLAG_OPEN_REPARSE_POINT|windows.FILE_FLAG_BACKUP_SEMANTICS, 0)
	if err != nil {
		return 0, err
	}
	var info windows.ByHandleFileInformation
	if err = windows.GetFileInformationByHandle(h, &info); err != nil || info.FileAttributes&windows.FILE_ATTRIBUTE_REPARSE_POINT != 0 {
		windows.CloseHandle(h)
		if err == nil {
			err = storage.ErrUnsafe
		}
		return 0, err
	}
	return h, nil
}

func planLinks(ctx context.Context, root, rel string, plan *[]junction, pins *[]windows.Handle) error {
	dir := filepath.Join(root, rel)
	h, err := pinDirectory(dir)
	if err != nil {
		return removalFailure("junction_blocked", rel, err)
	}
	before := len(*plan)
	defer func() {
		if len(*plan) > before {
			*pins = append(*pins, h)
		} else {
			windows.CloseHandle(h)
		}
	}()
	entries, err := os.ReadDir(dir)
	if err != nil {
		return removalFailure("junction_blocked", rel, err)
	}
	for _, d := range entries {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		child := filepath.Join(rel, d.Name())
		path := filepath.Join(root, child)
		fi, err := os.Lstat(path)
		if err != nil {
			return removalFailure("junction_blocked", child, err)
		}
		if storage.IsLink(fi) {
			link, err := junctionHandle(path)
			if err != nil {
				return removalFailure("junction_blocked", child, err)
			}
			*plan = append(*plan, junction{child, link})
		} else if fi.IsDir() {
			if err := planLinks(ctx, root, child, plan, pins); err != nil {
				return err
			}
		}
	}
	return nil
}

func checkIgnored(ctx context.Context, root string, plan []junction) error {
	index, err := runGit(ctx, root, "ls-files", "-z")
	if err != nil {
		return removalFailure("junction_blocked", plan[0].rel, err)
	}
	links := map[string]string{}
	for _, j := range plan {
		links[procutil.PathKey(j.rel)] = j.rel
	}
	for _, name := range strings.Split(string(index), "\x00") {
		for p := filepath.Clean(name); p != "." && p != filepath.Dir(p); p = filepath.Dir(p) {
			if rel, ok := links[procutil.PathKey(p)]; ok {
				return removalFailure("junction_blocked", rel, storage.ErrUnsafe)
			}
		}
	}
	var names strings.Builder
	for _, j := range plan {

		names.WriteString(filepath.ToSlash(j.rel))
		names.WriteByte(0)
	}
	ctx, cancel := context.WithTimeout(ctx, gitCmdTimeout)
	defer cancel()
	cmd := procutil.CommandContext(ctx, "git", "-C", root, "-c", "core.fsmonitor=false", "check-ignore", "--stdin", "-z")
	cmd.Env = gitCommandEnv()
	cmd.WaitDelay = 2 * time.Second
	cmd.Stdin = strings.NewReader(names.String())
	out, err := cmd.Output()
	if err != nil {
		return removalFailure("junction_blocked", plan[0].rel, err)
	}
	ignored := map[string]bool{}
	for _, name := range strings.Split(string(out), "\x00") {
		ignored[procutil.PathKey(name)] = true
	}
	for _, j := range plan {
		if !ignored[procutil.PathKey(j.rel)] {
			return removalFailure("junction_blocked", j.rel, storage.ErrUnsafe)
		}
	}
	return nil
}

func unlinkJunctions(ctx context.Context, root string, validate func() error) (map[string]bool, error) {
	var plan []junction
	var pins []windows.Handle
	defer func() {
		for _, h := range pins {
			windows.CloseHandle(h)
		}
	}()
	defer func() {
		for _, j := range plan {
			windows.CloseHandle(j.handle)
		}
	}()
	if err := planLinks(ctx, root, ".", &plan, &pins); err != nil || len(plan) == 0 {
		return nil, err
	}
	if err := validate(); err != nil {
		return nil, err
	}
	if err := checkIgnored(ctx, root, plan); err != nil {
		return nil, err
	}
	// Ancestors of planned links have remained pinned since discovery.
	for _, h := range pins {
		var info windows.ByHandleFileInformation
		if err := windows.GetFileInformationByHandle(h, &info); err != nil {
			return nil, removalFailure("junction_blocked", plan[0].rel, err)
		}
		if info.FileAttributes&windows.FILE_ATTRIBUTE_REPARSE_POINT != 0 {
			return nil, removalFailure("junction_blocked", plan[0].rel, storage.ErrUnsafe)
		}
	}
	removed := make(map[string]bool, len(plan))
	for _, j := range plan {
		if err := ctx.Err(); err != nil {
			return removed, err
		}
		del := byte(1)
		err := windows.SetFileInformationByHandle(j.handle, windows.FileDispositionInfo, &del, 1)
		if errors.Is(err, windows.ERROR_ACCESS_DENIED) {
			flag := uint32(windows.FILE_DISPOSITION_DELETE) | windows.FILE_DISPOSITION_IGNORE_READONLY_ATTRIBUTE | windows.FILE_DISPOSITION_POSIX_SEMANTICS
			err = windows.SetFileInformationByHandle(j.handle, windows.FileDispositionInfoEx, (*byte)(unsafe.Pointer(&flag)), 4)
		}
		if err != nil {
			return removed, removalFailure("junction_blocked", j.rel, err)
		}
		removed[filepath.ToSlash(j.rel)] = true
	}
	return removed, nil
}
