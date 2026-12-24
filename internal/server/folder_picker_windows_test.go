//go:build windows

package server

import (
	"context"
	"errors"
	"runtime"
	"testing"
)

func TestWindowsFolderPickerHRESULTMapping(t *testing.T) {
	t.Parallel()
	if err := hresultError("op", hrSOK); err != nil {
		t.Fatalf("S_OK returned err: %v", err)
	}
	if err := hresultError("op", hrErrorCancelled); !errors.Is(err, errFolderPickerCanceled) {
		t.Fatalf("ERROR_CANCELLED = %v, want errFolderPickerCanceled", err)
	}
	if err := hresultError("op", 0x80004005); err == nil || errors.Is(err, errFolderPickerCanceled) {
		t.Fatalf("E_FAIL = %v, want non-cancel error", err)
	}
}

func TestWindowsFolderPickerCanceledContextReturnsImmediately(t *testing.T) {
	t.Parallel()
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	_, err := pickLocalFolderWindows(ctx)
	if !errors.Is(err, context.Canceled) {
		t.Fatalf("canceled ctx err = %v, want context.Canceled", err)
	}
}

func TestWindowsFolderPickerCOMDialogOptions(t *testing.T) {
	t.Parallel()
	done := make(chan error, 1)
	go func() {
		runtime.LockOSThread()
		hr, _, _ := procCoInitializeEx.Call(0, coinitApartmentThreaded|coinitDisableOLE1DDE)
		code := uint32(hr)
		if code == hrSOK || code == hrSFalse {
			defer procCoUninitialize.Call()
		}

		dlg, err := newWindowsFolderDialog("选择本地文件夹")
		if err != nil {
			done <- err
			return
		}
		defer dlg.release()

		opts, err := dlg.getOptions()
		if err != nil {
			done <- err
			return
		}
		if opts&windowsFolderPickerFlags != windowsFolderPickerFlags {
			done <- errors.New("missing expected FOS_PICKFOLDERS/FOS_FORCEFILESYSTEM/FOS_PATHMUSTEXIST/FOS_NOCHANGEDIR flags")
			return
		}
		done <- nil
	}()

	if err := <-done; err != nil {
		t.Fatalf("COM IFileOpenDialog setup failed: %v", err)
	}
}
