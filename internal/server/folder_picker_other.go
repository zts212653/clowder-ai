//go:build !windows

package server

import "context"

func pickLocalFolderWindows(_ context.Context) (string, error) {
	return "", errFolderPickerUnsupported
}
