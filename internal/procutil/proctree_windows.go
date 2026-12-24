//go:build windows

package procutil

import (
	"cmp"
	"errors"
	"os"
	"os/exec"
	"slices"
	"syscall"
	"unsafe"

	"golang.org/x/sys/windows"
)

// ConfigureProcessTree prepares cmd so the whole process tree can be terminated
// on Windows without flashing console windows.
func ConfigureProcessTree(cmd *exec.Cmd) {
	HideWindow(cmd)
}

// ProcessIdentity pairs a PID with its kernel creation time in FILETIME ticks.
type ProcessIdentity struct {
	PID     uint32
	Created uint64
}

type trackedProcess struct {
	ProcessIdentity
	depth int
}

// ProcessTree holds verified descendants across cancellation snapshots.
type ProcessTree []trackedProcess

func ticks(t windows.Filetime) uint64 {
	return uint64(t.HighDateTime)<<32 | uint64(t.LowDateTime)
}

// ProcessCreation returns zero if the original handle cannot verify a live process.
func ProcessCreation(h windows.Handle) uint64 {
	var ct, exit, kernel, user windows.Filetime
	if windows.GetProcessTimes(h, &ct, &exit, &kernel, &user) != nil {
		return 0
	}
	state, err := windows.WaitForSingleObject(h, 0)
	if err != nil || state != uint32(windows.WAIT_TIMEOUT) {
		return 0
	}
	return ticks(ct)
}

func creationByPID(pid uint32) uint64 {
	h, err := windows.OpenProcess(windows.SYNCHRONIZE|windows.PROCESS_QUERY_LIMITED_INFORMATION, false, pid)
	if err != nil {
		return 0
	}
	defer windows.CloseHandle(h)
	return ProcessCreation(h)
}

// Snapshot adds descendants only while the original process handle is valid.
func (tree *ProcessTree) Snapshot(p *os.Process, root ProcessIdentity) {
	if root.Created == 0 || root.PID != uint32(p.Pid) {
		return
	}
	_ = p.WithHandle(func(handle uintptr) {
		if ProcessCreation(windows.Handle(handle)) == root.Created {
			tree.merge(snapshot(root))
		}
	})
}

func snapshot(root ProcessIdentity) ProcessTree {
	// A PID can be recycled before the snapshot call even returns.
	var cutoff windows.Filetime
	windows.GetSystemTimePreciseAsFileTime(&cutoff)
	snap, err := windows.CreateToolhelp32Snapshot(windows.TH32CS_SNAPPROCESS, 0)
	if err != nil {
		return nil
	}
	defer windows.CloseHandle(snap)
	parents := make(map[uint32]uint32)
	var entry windows.ProcessEntry32
	entry.Size = uint32(unsafe.Sizeof(entry))
	for err = windows.Process32First(snap, &entry); err == nil; err = windows.Process32Next(snap, &entry) {
		parents[entry.ProcessID] = entry.ParentProcessID
	}
	if !errors.Is(err, windows.ERROR_NO_MORE_FILES) {
		return nil
	}
	return selectDescendants(parents, root, uint32(os.Getpid()), ticks(cutoff), creationByPID)
}

func selectDescendants(parents map[uint32]uint32, root ProcessIdentity, self uint32, cutoff uint64, created func(uint32) uint64) ProcessTree {
	if _, ok := parents[root.PID]; !ok || root.Created == 0 || root.Created > cutoff {
		return nil
	}
	// Windows keeps a dead parent's PID. Protect only time-consistent ancestors.
	seen := make(map[uint32]bool)
	for pid, latest := self, cutoff; pid != 0 && !seen[pid]; pid = parents[pid] {
		ct := created(pid)
		if pid != self && (ct == 0 || ct > latest) {
			break
		}
		seen[pid] = true
		if ct == 0 {
			break
		}
		latest = ct
	}
	if seen[root.PID] {
		return nil
	}
	seen[root.PID] = true
	children := make(map[uint32][]uint32)
	for pid, parent := range parents {
		children[parent] = append(children[parent], pid)
	}
	queue := ProcessTree{{root, 0}}
	for i := 0; i < len(queue); i++ {
		parent := queue[i]
		// Revalidate before expanding, even if this PID was valid when enqueued.
		if created(parent.PID) != parent.Created {
			continue
		}
		for _, pid := range children[parent.PID] {
			if seen[pid] {
				continue
			}
			seen[pid] = true
			ct := created(pid)
			if ct < parent.Created || ct > cutoff {
				continue
			}
			queue = append(queue, trackedProcess{ProcessIdentity{pid, ct}, parent.depth + 1})
		}
	}
	out := queue[1:]
	slices.Reverse(out)
	return out
}

func (tree *ProcessTree) merge(next ProcessTree) {
	if len(next) == 0 {
		return
	}
	indices := make(map[ProcessIdentity]int, len(*tree))
	for i, p := range *tree {
		indices[p.ProcessIdentity] = i
	}
	for _, p := range next {
		if i, ok := indices[p.ProcessIdentity]; ok {
			(*tree)[i].depth = max((*tree)[i].depth, p.depth)
		} else {
			indices[p.ProcessIdentity] = len(*tree)
			*tree = append(*tree, p)
		}
	}
	slices.SortFunc(*tree, func(a, b trackedProcess) int { return cmp.Compare(b.depth, a.depth) })
}

// Terminate checks identity on the same handle used to kill, leaves first.
func (tree ProcessTree) Terminate() error {
	var failures error
	for _, p := range tree {
		if err := p.terminate(); err != nil {
			failures = errors.Join(failures, err)
		}
	}
	return failures
}

func exited(h windows.Handle) bool {
	state, err := windows.WaitForSingleObject(h, 0)
	return err == nil && state == windows.WAIT_OBJECT_0
}

func (p trackedProcess) terminate() error {
	h, err := windows.OpenProcess(windows.SYNCHRONIZE|windows.PROCESS_QUERY_LIMITED_INFORMATION|windows.PROCESS_TERMINATE, false, p.PID)
	if errors.Is(err, windows.ERROR_INVALID_PARAMETER) {
		return nil
	} // already gone
	if err != nil {
		return err
	}
	defer windows.CloseHandle(h)
	if ProcessCreation(h) != p.Created {
		return nil
	}
	err = windows.TerminateProcess(h, 1)
	if errors.Is(err, windows.ERROR_ACCESS_DENIED) && exited(h) {
		return nil
	}
	return err
}

// KillProcessTree terminates verified descendants and the original root.
func KillProcessTree(cmd *exec.Cmd) error {
	if cmd == nil || cmd.Process == nil || cmd.Process.Pid <= 0 {
		return nil
	}
	p := cmd.Process
	var treeErr, killErr error
	handleErr := p.WithHandle(func(handle uintptr) {
		h := windows.Handle(handle)
		if ct := ProcessCreation(h); ct != 0 {
			treeErr = snapshot(ProcessIdentity{uint32(p.Pid), ct}).Terminate()
		}
		if exited(h) {
			return
		}
		killErr = p.Kill()
		if errors.Is(killErr, windows.ERROR_ACCESS_DENIED) && exited(h) {
			killErr = nil
		}
	})
	if handleErr != nil {
		killErr = p.Kill()
	}
	if errors.Is(killErr, os.ErrProcessDone) || errors.Is(killErr, syscall.EINVAL) {
		killErr = nil
	}
	if treeErr == nil {
		return killErr
	}
	return errors.Join(treeErr, killErr)
}
