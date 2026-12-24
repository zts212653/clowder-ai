package procutil

import (
	"slices"
	"testing"

	"golang.org/x/sys/windows"
)

func TestSafeDescendants(t *testing.T) {
	t.Parallel()
	// 2 is an older orphan, 4 unreadable, 6 born after the snapshot.
	parents := map[uint32]uint32{1: 0, 2: 1, 3: 2, 4: 1, 5: 4, 6: 1, 7: 1, 8: 7, 9: 1, 10: 9, 11: 9}
	times := map[uint32]uint64{1: 20, 2: 10, 3: 30, 5: 30, 6: 41, 7: 20, 8: 40, 9: 19, 10: 20, 11: 30}
	read := func(pid uint32) uint64 { return times[pid] }
	root := ProcessIdentity{1, 20}
	got := selectDescendants(parents, root, 10, 40, read)
	want := ProcessTree{{ProcessIdentity{8, 40}, 2}, {ProcessIdentity{7, 20}, 1}}
	if !slices.Equal(got, want) {
		t.Fatalf("got %v, want %v", got, want)
	}
	for _, bad := range []ProcessIdentity{{1, 0}, {1, 15}, {12, 20}} {
		if got := selectDescendants(parents, bad, 10, 40, read); len(got) != 0 {
			t.Errorf("invalid root %v included %v", bad, got)
		}
	}
	times[9] = 20
	parents[1] = 10 // equal-time cycle through self and its ancestors
	if got := selectDescendants(parents, root, 10, 40, read); len(got) != 0 {
		t.Fatalf("protected cycle included %v", got)
	}
}

func TestReusedIntermediatePID(t *testing.T) {
	t.Parallel()
	// The shell was observed at 20, but its PID now belongs to a process
	// created at 30 with a still younger child. Neither may be killed.
	parents := map[uint32]uint32{1: 0, 2: 1, 3: 2}
	times := map[uint32]uint64{1: 10, 2: 20, 3: 40}
	got := selectDescendants(parents, ProcessIdentity{1, 10}, 99, 50, func(pid uint32) uint64 {
		ct := times[pid]

		if pid == 2 {
			times[2] = 30
		}
		return ct
	})
	want := ProcessTree{{ProcessIdentity{2, 20}, 1}}
	if !slices.Equal(got, want) {
		t.Fatalf("reused branch: %v", got)
	}
}

func TestMergeProcessTree(t *testing.T) {
	t.Parallel()
	a, b, c := ProcessIdentity{1, 10}, ProcessIdentity{2, 20}, ProcessIdentity{2, 30}
	tree := ProcessTree{{a, 1}, {b, 1}}
	tree.merge(ProcessTree{{a, 3}, {c, 2}, {b, 1}})
	tree.merge(ProcessTree{{a, 1}})
	if !slices.Equal(tree, ProcessTree{{a, 3}, {c, 2}, {b, 1}}) {
		t.Fatalf("merged tree: %v", tree)
	}
}
func TestKillExitedBeforeWait(t *testing.T) {
	t.Parallel()
	cmd := Command("cmd.exe", "/d", "/c", "exit 0")
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	defer cmd.Wait()
	if err := cmd.Process.WithHandle(func(handle uintptr) {
		state, err := windows.WaitForSingleObject(windows.Handle(handle), 5000)
		if err != nil || state != windows.WAIT_OBJECT_0 {
			t.Fatalf("wait for natural exit: %v %v", state, err)
		}
	}); err != nil {
		t.Fatal(err)
	}
	if err := KillProcessTree(cmd); err != nil {
		t.Fatal(err)
	}
}
