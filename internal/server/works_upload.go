package server

import (
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
	"github.com/meow-club/clowder-ai-air/internal/store"
	"modernc.org/sqlite"
	sqlite3 "modernc.org/sqlite/lib"
)

func isSQLiteFullErr(err error) bool {
	var sqlErr *sqlite.Error
	return errors.As(err, &sqlErr) && sqlErr.Code() == sqlite3.SQLITE_FULL
}

func readWorkHead(file io.Reader) ([]byte, int, error) {
	rawHead := make([]byte, excerptBytes)
	nHead, readErr := io.ReadFull(file, rawHead)
	if readErr != nil && !errors.Is(readErr, io.EOF) && !errors.Is(readErr, io.ErrUnexpectedEOF) {
		return nil, http.StatusBadRequest, fmt.Errorf("read uploaded file: %w", readErr)
	}
	head := rawHead[:nHead]
	if len(head) == 0 {
		return nil, http.StatusBadRequest, errors.New("uploaded file is empty")
	}
	return head, 0, nil
}

func stageWorkUploadTemp(worksRoot string, head []byte, file io.Reader, maxBytes int64, kind store.WorkKind) (string, int64, int64, int, error) {
	// Stage to a temporary file first to validate size before opening the SQLite write transaction.
	if err := os.MkdirAll(worksRoot, 0o700); err != nil {
		status, safeErr := sanitizeStorageWriteError(err, "failed to prepare work storage directory")
		return "", 0, 0, status, safeErr
	}
	tmpFile, err := os.CreateTemp(worksRoot, ".upload-*")
	if err != nil {
		status, safeErr := sanitizeStorageWriteError(err, "failed to stage uploaded work file")
		return "", 0, 0, status, safeErr
	}
	tmpPath := tmpFile.Name()
	cleanup := func() {
		_ = tmpFile.Close()
		_ = procutil.Remove(tmpPath)
	}
	writtenHead, err := tmpFile.Write(head)
	if err != nil {
		cleanup()
		status, safeErr := sanitizeStorageWriteError(err, "failed to stage uploaded work file")
		return "", 0, 0, status, safeErr
	}
	var src io.Reader = file
	if maxBytes > 0 {
		src = io.LimitReader(file, maxBytes-int64(writtenHead)+1)
	}
	writtenTail, err := io.Copy(tmpFile, src)
	if err != nil {
		cleanup()
		var maxErr *http.MaxBytesError
		if errors.As(err, &maxErr) {
			return "", 0, 0, http.StatusRequestEntityTooLarge, fmt.Errorf("file exceeds limit of %d MB for kind %s", maxBytes/(1024*1024), kind)
		}
		if hasHostPathError(err) {
			status, safeErr := sanitizeStorageWriteError(err, "failed to stage uploaded work file")
			return "", 0, 0, status, safeErr
		}
		return "", 0, 0, http.StatusBadRequest, errors.New("failed to read uploaded file")
	}
	if err := tmpFile.Close(); err != nil {
		_ = procutil.Remove(tmpPath)
		status, safeErr := sanitizeStorageWriteError(err, "failed to stage uploaded work file")
		return "", 0, 0, status, safeErr
	}
	totalSize := int64(writtenHead) + writtenTail
	if maxBytes > 0 && totalSize > maxBytes {
		_ = procutil.Remove(tmpPath)
		return "", 0, 0, http.StatusRequestEntityTooLarge, fmt.Errorf("file exceeds limit of %d MB for kind %s", maxBytes/(1024*1024), kind)
	}
	return tmpPath, totalSize, writtenTail, 0, nil
}
