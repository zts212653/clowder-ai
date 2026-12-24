package server

import (
	"errors"
	"net/http"
	"os"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
)

// validateWindowsFSSegment enforces Win32 filename rules for a single path segment:
// no reserved characters (< > : " / \ | ? *) or control characters (< 0x20 / C0/C1),
// no trailing dot or whitespace (which Win32 silently strips), and no reserved device names.
func validateWindowsFSSegment(seg string) error {
	err := procutil.ValidateFSSegment(seg)
	if err == nil {
		return nil
	}
	switch {
	case errors.Is(err, procutil.ErrInvalidChar):
		return errors.New(`file or folder name contains characters not allowed on Windows (< > : " | ? * or control characters)`)
	case errors.Is(err, procutil.ErrTrailingDotSpace):
		return errors.New("file or folder name cannot end with a dot or space on Windows")
	case errors.Is(err, procutil.ErrReservedName):
		return errors.New("file or folder name is a reserved Windows device name")
	default:
		return errors.New("name cannot contain . or ..")
	}
}

// validateWorkDownloadFileName rejects names that could escape the target directory
// or behave inconsistently across Windows, macOS, and Linux file systems.
func validateWorkDownloadFileName(name string) error {
	err := procutil.ValidateFSSegment(name)
	if err == nil {
		return nil
	}
	switch {
	case errors.Is(err, procutil.ErrTrailingDotSpace):
		return errors.New("file name must not end with a dot or space")
	case errors.Is(err, procutil.ErrInvalidChar):
		return errors.New("file name contains invalid characters")
	case errors.Is(err, procutil.ErrReservedName):
		return errors.New("file name is reserved on Windows")
	default:
		return errors.New("invalid file name")
	}
}

// sanitizeCrossPlatformFileName normalizes an untrusted filename into a single
// safe filename across Windows, macOS, and Linux. Its output always satisfies
// validateWorkDownloadFileName.
func sanitizeCrossPlatformFileName(raw, fallback string, maxRunes int) string {
	return procutil.SanitizeFileName(raw, fallback, maxRunes)
}

// sanitizeStorageWriteError maps filesystem errors into safe HTTP responses without
// echoing host absolute paths from *os.PathError or *os.LinkError.
func sanitizeStorageWriteError(err error, fallbackMsg string) (int, error) {
	if err == nil {
		return 0, nil
	}
	var maxErr *http.MaxBytesError
	if errors.As(err, &maxErr) {
		return http.StatusRequestEntityTooLarge, errors.New("uploaded file exceeds size limit")
	}
	if isOSInvalidFileNameErr(err) {
		return http.StatusBadRequest, errors.New("invalid file name")
	}
	return http.StatusInternalServerError, errors.New(fallbackMsg)
}

func hasHostPathError(err error) bool {
	var pathErr *os.PathError
	if errors.As(err, &pathErr) {
		return true
	}
	var linkErr *os.LinkError
	return errors.As(err, &linkErr)
}
