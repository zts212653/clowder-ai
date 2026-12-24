package server

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"strings"

	"github.com/meow-club/clowder-ai-air/internal/library"
	"github.com/meow-club/clowder-ai-air/internal/websearch"
)

func writeWebSearchErr(w http.ResponseWriter, err error) {
	if errors.Is(err, websearch.ErrInvalidQuery) || errors.Is(err, websearch.ErrUnknownSource) {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	writeErr(w, http.StatusBadGateway, err)
}

const webSearchConfigSettingKey = "clowder_web_search_config"

func (s *Server) loadWebSearchConfig() {
	if s.store == nil || s.webSearch == nil {
		return
	}
	raw, err := s.store.GetSetting(context.Background(), webSearchConfigSettingKey)
	if err != nil || strings.TrimSpace(raw) == "" {
		return
	}
	var cfg websearch.Config
	if json.Unmarshal([]byte(raw), &cfg) == nil {
		s.webSearch.SetConfig(cfg)
	}
}

func (s *Server) handleWebSearchMCP(w http.ResponseWriter, r *http.Request) {
	s.webSearch.ServeMCP(w, r)
}

func (s *Server) handleWebSearchStatus(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, http.StatusOK, s.webSearchStatusPayload())
}

func (s *Server) webSearchStatusPayload() map[string]any {
	st := s.webSearch.Status()
	return map[string]any{
		"ready":         st.Ready,
		"activeBackend": st.ActiveBackend,
		"backends":      st.Backends,
		"codexDetected": st.CodexDetected,
		"codexAccount":  st.CodexAccount,
		"config":        st.Config,
		"binPath":       s.browserBinPath(),
	}
}

func (s *Server) handleWebSearchConfig(w http.ResponseWriter, r *http.Request) {
	var cfg websearch.Config
	if err := decodeJSON(r, &cfg); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	applied := s.webSearch.SetConfig(cfg)
	if s.store != nil {
		if b, err := json.Marshal(applied); err == nil {
			_ = s.store.SetSetting(r.Context(), webSearchConfigSettingKey, string(b))
		}
	}
	writeJSON(w, http.StatusOK, s.webSearchStatusPayload())
}

func (s *Server) handleWebSearchTest(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Query    string `json:"query"`
		Count    int    `json:"count"`
		SourceID string `json:"sourceId"`
	}
	if err := decodeOptionalJSON(r, &body); err != nil {
		writeErr(w, http.StatusBadRequest, err)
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
	res, err := s.webSearch.Search(r.Context(), websearch.SearchRequest{
		Query:    q,
		Count:    count,
		SourceID: strings.TrimSpace(body.SourceID),
	})
	if err != nil {
		writeWebSearchErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, res)
}

func (s *Server) handleWebSearchEnableMCP(w http.ResponseWriter, r *http.Request) {
	mgr := s.libMgr()
	res, err := mgr.UpsertBuiltinMCP(library.MCPServer{
		Name:      "clowder-web-search",
		Transport: "stdio",
		Command:   s.browserBinPath(),
		Args:      []string{"mcp", "web-search"},
		Local:     true,
		Disabled:  false,
		Note:      "猫咖内置联网搜索与网页正文读取（优先免 Key 复用 Codex 订阅，支持 Context.dev / You.com 兜底）",
	})
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err)
		return
	}
	updatedView, err := mgr.View()
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err)
		return
	}
	updatedView.Problems = res.Problems
	writeJSON(w, http.StatusOK, map[string]any{
		"sync":   res,
		"view":   updatedView,
		"status": s.webSearchStatusPayload(),
	})
}

func (s *Server) handleWebSearchUninstall(w http.ResponseWriter, r *http.Request) {
	var body struct {
		ResetConfig bool `json:"resetConfig"`
	}
	if err := decodeOptionalJSON(r, &body); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}

	mgr := s.libMgr()
	var syncRes library.SyncResult
	view, err := mgr.View()
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err)
		return
	}
	for _, m := range view.MCP {
		if m.Name == "clowder-web-search" {
			res, derr := mgr.DeleteMCP("clowder-web-search")
			if derr != nil {
				writeErr(w, http.StatusInternalServerError, derr)
				return
			}
			syncRes = res
			break
		}
	}

	if body.ResetConfig {
		defCfg := websearch.DefaultConfig()
		if s.store != nil {
			b, err := json.Marshal(defCfg)
			if err != nil {
				writeErr(w, http.StatusInternalServerError, err)
				return
			}
			if err := s.store.SetSetting(r.Context(), webSearchConfigSettingKey, string(b)); err != nil {
				writeErr(w, http.StatusInternalServerError, err)
				return
			}
		}
		_ = s.webSearch.SetConfig(defCfg)
	}

	updatedView, err := mgr.View()
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err)
		return
	}
	updatedView.Problems = syncRes.Problems
	writeJSON(w, http.StatusOK, map[string]any{
		"sync":   syncRes,
		"view":   updatedView,
		"status": s.webSearchStatusPayload(),
	})
}

func (s *Server) handleWebSearchDirect(w http.ResponseWriter, r *http.Request) {
	var req websearch.SearchRequest
	if err := decodeJSON(r, &req); err != nil {
		writeDecodeErr(w, err, "invalid search request")
		return
	}
	res, err := s.webSearch.Search(r.Context(), req)
	if err != nil {
		writeWebSearchErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, res)
}
