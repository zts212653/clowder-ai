package websearch

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"strings"

	"github.com/meow-club/clowder-ai-air/internal/library"
	"github.com/meow-club/clowder-ai-air/internal/server/httpx"
	"github.com/meow-club/clowder-ai-air/internal/store"
	ws "github.com/meow-club/clowder-ai-air/internal/websearch"
)

const configSettingKey = "clowder_web_search_config"

// Deps holds the narrow dependencies required by the built-in web search HTTP handler.
type Deps struct {
	Store            *store.Store
	Service          *ws.Service
	BinPath          func() string
	LibraryMgr       func() *library.Manager
	UpsertBuiltinMCP func(library.MCPServer) (library.SyncResult, library.View, error)
}

// Handler serves built-in web search configuration, MCP, and direct query endpoints.
type Handler struct {
	deps Deps
}

func NewHandler(deps Deps) *Handler { return &Handler{deps: deps} }

func writeSearchErr(w http.ResponseWriter, err error) {
	if errors.Is(err, ws.ErrInvalidQuery) || errors.Is(err, ws.ErrUnknownSource) {
		httpx.WriteErr(w, http.StatusBadRequest, err)
		return
	}
	httpx.WriteErr(w, http.StatusBadGateway, err)
}

func (h *Handler) LoadConfig() {
	if h.deps.Store == nil || h.deps.Service == nil {
		return
	}
	raw, err := h.deps.Store.GetSetting(context.Background(), configSettingKey)
	if err != nil || strings.TrimSpace(raw) == "" {
		return
	}
	var cfg ws.Config
	if json.Unmarshal([]byte(raw), &cfg) == nil {
		h.deps.Service.SetConfig(cfg)
	}
}

func (h *Handler) statusPayload() map[string]any {
	st := h.deps.Service.Status()
	binPath := ""
	if h.deps.BinPath != nil {
		binPath = h.deps.BinPath()
	}
	return map[string]any{
		"ready":         st.Ready,
		"activeBackend": st.ActiveBackend,
		"backends":      st.Backends,
		"codexDetected": st.CodexDetected,
		"codexAccount":  st.CodexAccount,
		"config":        st.Config,
		"binPath":       binPath,
	}
}

func (h *Handler) HandleMCP(w http.ResponseWriter, r *http.Request) {
	h.deps.Service.ServeMCP(w, r)
}

func (h *Handler) HandleStatus(w http.ResponseWriter, _ *http.Request) {
	httpx.WriteJSON(w, http.StatusOK, h.statusPayload())
}

func (h *Handler) HandleConfig(w http.ResponseWriter, r *http.Request) {
	var cfg ws.Config
	if err := httpx.DecodeJSON(r, &cfg); err != nil {
		httpx.WriteDecodeErr(w, err, "")
		return
	}
	applied := h.deps.Service.SetConfig(cfg)
	if h.deps.Store != nil {
		if b, err := json.Marshal(applied); err == nil {
			_ = h.deps.Store.SetSetting(r.Context(), configSettingKey, string(b))
		}
	}
	httpx.WriteJSON(w, http.StatusOK, h.statusPayload())
}

func (h *Handler) HandleTest(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Query    string `json:"query"`
		Count    int    `json:"count"`
		SourceID string `json:"sourceId"`
	}
	if err := httpx.DecodeOptionalJSON(r, &body); err != nil {
		httpx.WriteDecodeErr(w, err, "")
		return
	}
	q := strings.TrimSpace(body.Query)
	if q == "" {
		q = "Clowder AI"
	}
	count := body.Count
	if count <= 0 {
		count = 3
	}
	res, err := h.deps.Service.Search(r.Context(), ws.SearchRequest{
		Query:    q,
		Count:    count,
		SourceID: strings.TrimSpace(body.SourceID),
	})
	if err != nil {
		writeSearchErr(w, err)
		return
	}
	httpx.WriteJSON(w, http.StatusOK, res)
}

func (h *Handler) HandleEnableMCP(w http.ResponseWriter, _ *http.Request) {
	binPath := ""
	if h.deps.BinPath != nil {
		binPath = h.deps.BinPath()
	}
	res, updatedView, err := h.deps.UpsertBuiltinMCP(library.MCPServer{
		Name:      "clowder-web-search",
		Transport: "stdio",
		Command:   binPath,
		Args:      []string{"mcp", "web-search"},
		Local:     true,
		Disabled:  false,
		Note:      "猫咖内置联网搜索与网页正文读取（优先免 Key 复用 Codex 订阅，支持 Context.dev / You.com 兜底）",
	})
	if err != nil {
		httpx.WriteErr(w, http.StatusInternalServerError, err)
		return
	}
	httpx.WriteJSON(w, http.StatusOK, map[string]any{
		"sync":   res,
		"view":   updatedView,
		"status": h.statusPayload(),
	})
}

func (h *Handler) HandleUninstall(w http.ResponseWriter, r *http.Request) {
	var body struct {
		ResetConfig bool `json:"resetConfig"`
	}
	if err := httpx.DecodeOptionalJSON(r, &body); err != nil {
		httpx.WriteDecodeErr(w, err, "")
		return
	}

	mgr := h.deps.LibraryMgr()
	var syncRes library.SyncResult
	view, err := mgr.View()
	if err != nil {
		httpx.WriteErr(w, http.StatusInternalServerError, err)
		return
	}
	for _, m := range view.MCP {
		if m.Name == "clowder-web-search" {
			res, derr := mgr.DeleteMCP("clowder-web-search")
			if derr != nil {
				httpx.WriteErr(w, http.StatusInternalServerError, derr)
				return
			}
			syncRes = res
			break
		}
	}

	if body.ResetConfig {
		defCfg := ws.DefaultConfig()
		if h.deps.Store != nil {
			b, err := json.Marshal(defCfg)
			if err != nil {
				httpx.WriteErr(w, http.StatusInternalServerError, err)
				return
			}
			if err := h.deps.Store.SetSetting(r.Context(), configSettingKey, string(b)); err != nil {
				httpx.WriteErr(w, http.StatusInternalServerError, err)
				return
			}
		}
		_ = h.deps.Service.SetConfig(defCfg)
	}

	updatedView, err := mgr.View()
	if err != nil {
		httpx.WriteErr(w, http.StatusInternalServerError, err)
		return
	}
	updatedView.Problems = syncRes.Problems
	httpx.WriteJSON(w, http.StatusOK, map[string]any{
		"sync":   syncRes,
		"view":   updatedView,
		"status": h.statusPayload(),
	})
}

func (h *Handler) HandleDirect(w http.ResponseWriter, r *http.Request) {
	var req ws.SearchRequest
	if err := httpx.DecodeJSON(r, &req); err != nil {
		httpx.WriteDecodeErr(w, err, "invalid search request")
		return
	}
	res, err := h.deps.Service.Search(r.Context(), req)
	if err != nil {
		writeSearchErr(w, err)
		return
	}
	httpx.WriteJSON(w, http.StatusOK, res)
}
