package queue

import (
	"errors"
	"net/http"

	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/server/httpx"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

// Handler serves persistent topic queue REST endpoints.
type Handler struct {
	engine *engine.Engine
}

func NewHandler(eng *engine.Engine) *Handler { return &Handler{engine: eng} }

func (h *Handler) HandleGet(w http.ResponseWriter, r *http.Request) {
	topicID := r.PathValue("id")
	snap, err := h.engine.GetTopicQueue(r.Context(), topicID)
	if err != nil {
		httpx.WriteErrOrNotFound(w, http.StatusInternalServerError, err)
		return
	}
	httpx.WriteJSON(w, http.StatusOK, snap)
}

func (h *Handler) HandleReorder(w http.ResponseWriter, r *http.Request) {
	topicID := r.PathValue("id")
	var body struct {
		ExpectedRevision int64    `json:"expectedRevision"`
		OrderedIDs       []string `json:"orderedIds"`
	}
	if err := httpx.DecodeJSON(r, &body); err != nil {
		httpx.WriteDecodeErr(w, err, "")
		return
	}
	snap, err := h.engine.ReorderTopicQueue(r.Context(), topicID, body.ExpectedRevision, body.OrderedIDs)
	if errors.Is(err, store.ErrNotFound) {
		httpx.WriteErr(w, http.StatusNotFound, err)
		return
	}
	if errors.Is(err, store.ErrQueueRevisionConflict) || errors.Is(err, store.ErrQueueOrderMismatch) {
		httpx.WriteErr(w, http.StatusConflict, err)
		return
	}
	if err != nil {
		httpx.WriteErr(w, http.StatusBadRequest, err)
		return
	}
	httpx.WriteJSON(w, http.StatusOK, snap)
}

func (h *Handler) HandleSetPaused(w http.ResponseWriter, r *http.Request) {
	topicID := r.PathValue("id")
	var body struct {
		Paused bool   `json:"paused"`
		Reason string `json:"reason"`
	}
	if err := httpx.DecodeJSON(r, &body); err != nil {
		httpx.WriteDecodeErr(w, err, "")
		return
	}
	snap, err := h.engine.SetTopicQueuePaused(r.Context(), topicID, body.Paused, body.Reason)
	if err != nil {
		httpx.WriteErrOrNotFound(w, http.StatusInternalServerError, err)
		return
	}
	httpx.WriteJSON(w, http.StatusOK, snap)
}

func (h *Handler) HandleClear(w http.ResponseWriter, r *http.Request) {
	topicID := r.PathValue("id")
	snap, err := h.engine.ClearTopicQueue(r.Context(), topicID)
	if err != nil {
		httpx.WriteErrOrNotFound(w, http.StatusInternalServerError, err)
		return
	}
	httpx.WriteJSON(w, http.StatusOK, snap)
}

func (h *Handler) HandleDeleteEntry(w http.ResponseWriter, r *http.Request) {
	topicID := r.PathValue("id")
	entryID := r.PathValue("entryId")
	recall := r.URL.Query().Get("recall") == "1" || r.URL.Query().Get("recall") == "true"
	res, err := h.engine.DeleteTopicQueueEntry(r.Context(), topicID, entryID, recall)
	if err != nil {
		httpx.WriteErrOrNotFound(w, http.StatusInternalServerError, err)
		return
	}
	httpx.WriteJSON(w, http.StatusOK, res)
}

func (h *Handler) HandleDispatchEntry(w http.ResponseWriter, r *http.Request) {
	topicID := r.PathValue("id")
	entryID := r.PathValue("entryId")
	var body engine.DispatchQueueInput
	if err := httpx.DecodeJSON(r, &body); err != nil {
		httpx.WriteDecodeErr(w, err, "")
		return
	}
	res, err := h.engine.DispatchTopicQueueEntry(r.Context(), topicID, entryID, body)
	if err != nil {
		httpx.WriteErrOrNotFound(w, http.StatusBadRequest, err)
		return
	}
	httpx.WriteJSON(w, http.StatusOK, res)
}
