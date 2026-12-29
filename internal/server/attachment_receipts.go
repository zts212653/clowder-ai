package server

import (
	"crypto/sha256"
	"errors"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"sync"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
	"github.com/meow-club/clowder-ai-air/internal/relay"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

type draftUploadReceipt struct {
	DraftUploadID string           `json:"draftUploadId"`
	Attachment    store.Attachment `json:"attachment"`
}

// One nonce per selection, not per filename. Never let the caller choose an
// existing attachment ID. Reconnecting on LAN keeps the same paired identity.
func draftUploadID(r *http.Request, topicID, nonce string) string {
	client := relay.RemoteClientID(r.Context())
	if !relay.IsRemoteTunnel(r.Context()) || client == "" || topicID == "" || !isSafeAttachmentID(nonce) {
		return ""
	}
	sum := sha256.Sum256([]byte(client + "\x00" + topicID + "\x00" + nonce))
	return fmt.Sprintf("dft_%x", sum[:16])
}

// The receiver has a single writer process. Serialize only the final lookup
// and rename, never network reads. A late first POST cannot overwrite a retry.
var draftCommitMu sync.Mutex

func commitDraftUpload(w http.ResponseWriter, r *http.Request, dir, topic, nonce, name, staged string) {
	id := draftUploadID(r, topic, nonce)
	if id == "" {
		writeErr(w, http.StatusBadRequest, errors.New("invalid draft upload"))
		return
	}
	dest := filepath.Join(dir, id+"__"+name)
	draftCommitMu.Lock()
	_, _, err := findAttachmentInDir(dir, id)
	if errors.Is(err, os.ErrNotExist) {
		err = procutil.RenameWithRetry(staged, dest)
	} else if err == nil {
		draftCommitMu.Unlock()
		writeErr(w, http.StatusConflict, errors.New("draft already uploaded"))
		return
	}
	draftCommitMu.Unlock()
	if err != nil {
		writeErr(w, http.StatusInternalServerError, errors.New("cannot store draft upload"))
		return
	}
	att := inspectAttachmentFile(id, name, dest, topic)
	att.Path = ""
	writeJSON(w, http.StatusCreated, att)
}

func getDraftReceipt(w http.ResponseWriter, r *http.Request, dir, topic, nonce string) {
	id := draftUploadID(r, topic, nonce)
	if id == "" {
		writeErr(w, http.StatusBadRequest, errors.New("invalid draft receipt"))
		return
	}
	w.Header().Set("Cache-Control", "no-store")
	path, name, err := findAttachmentInDir(dir, id)
	if errors.Is(err, os.ErrNotExist) {
		// Only an explicit miss allows another POST. A legacy host returns 404.
		w.WriteHeader(http.StatusNoContent)
		return
	}
	if err != nil {
		writeErr(w, http.StatusInternalServerError, errors.New("cannot check draft upload"))
		return
	}
	att := inspectAttachmentFile(id, name, path, topic)
	att.Path = ""
	writeJSON(w, http.StatusOK, draftUploadReceipt{DraftUploadID: nonce, Attachment: att})
}
