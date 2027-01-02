package server

import (
	"context"
	"errors"
	"net/http"
	"os"
	"strings"

	"github.com/meow-club/clowder-ai-air/internal/applog"
	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/i18n"
	"github.com/meow-club/clowder-ai-air/internal/library"
	"github.com/meow-club/clowder-ai-air/internal/mcprouter"
)

func writeLibError(w http.ResponseWriter, status int, msg string) {
	writeErr(w, status, errors.New(msg))
}

func (s *Server) SetLibraryManager(mgr *library.Manager) {
	if mgr != nil {
		s.closeMCPRouter()
		s.libraryState.mgr = mgr
		s.wireLibraryLocale(mgr)
		mgr.SetClowderBin(s.browserBinPath())
		if s.engine != nil {
			s.engine.SetFallbackInstructionsResolver(mgr.FallbackInstructionsForRuntime)
		}
		if cmp := s.loadedCompanionMgr(); cmp != nil {
			cmp.SetLibrarySyncer(librarySyncerFor(mgr))
		}
		s.attachPluginLibrarySyncer()
		_ = s.routerSvc()
	}
}

func (s *Server) loadedLibraryMgr() *library.Manager { return s.libraryState.mgr }

func (s *Server) libMgr() *library.Manager {
	if s.libraryState.mgr == nil {
		s.libraryState.mgr = library.NewManager(library.DefaultDirForDB(""))
		s.wireLibraryLocale(s.libraryState.mgr)
		s.libraryState.mgr.SetClowderBin(s.browserBinPath())
	}
	return s.libraryState.mgr
}

// wireLibraryLocale makes fresh/restored built-in templates follow the instance locale.
func (s *Server) wireLibraryLocale(mgr *library.Manager) {
	mgr.SetLocaleResolver(func() i18n.Locale {
		if s.store != nil {
			return s.store.GetResolvedLocale(context.Background())
		}
		return i18n.LocaleZhCN
	})
}

func (s *Server) routerSvc() *mcprouter.Service {
	s.libraryState.mcpRouterMu.Lock()
	defer s.libraryState.mcpRouterMu.Unlock()
	if s.libraryState.mcpRouter == nil {
		s.libraryState.mcpRouter = mcprouter.NewService(s.libMgr())
	}
	return s.libraryState.mcpRouter
}

func (s *Server) closeMCPRouter() {
	s.libraryState.mcpRouterMu.Lock()
	r := s.libraryState.mcpRouter
	s.libraryState.mcpRouter = nil
	s.libraryState.mcpRouterMu.Unlock()
	if r != nil {
		r.Close()
	}
}

func (s *Server) handleGetLibrary(w http.ResponseWriter, r *http.Request) {
	_ = s.routerSvc()
	view, err := s.libMgr().View()
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err)
		return
	}
	writeJSON(w, http.StatusOK, view)
}

func (s *Server) handleSyncLibrary(w http.ResponseWriter, r *http.Request) {
	res, err := s.libMgr().Sync()
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err)
		return
	}
	view, err := s.libMgr().View()
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err)
		return
	}
	view.Problems = res.Problems
	writeJSON(w, http.StatusOK, map[string]any{
		"sync": res,
		"view": view,
	})
}

func (s *Server) handleImportMagpieLibrary(w http.ResponseWriter, r *http.Request) {
	var body struct {
		SourceDir string `json:"sourceDir"`
		DryRun    bool   `json:"dryRun"`
		Takeover  bool   `json:"takeover"`
	}
	if err := decodeOptionalJSON(r, &body); err != nil {
		writeDecodeErr(w, err, "")
		return
	}
	res, err := s.libMgr().ImportFromMagpie(body.SourceDir, body.DryRun, body.Takeover)
	if err != nil {
		writeLibError(w, http.StatusBadRequest, err.Error())
		return
	}
	view, err := s.libMgr().View()
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err)
		return
	}
	view.Problems = res.Sync.Problems
	writeJSON(w, http.StatusOK, map[string]any{
		"result": res,
		"view":   view,
	})
}

// ============================================================================
// Instructions Endpoints
// ============================================================================

func (s *Server) handleSetLibraryInstrAgents(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Agents []string `json:"agents"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeDecodeErr(w, err, "invalid json")
		return
	}
	res, err := s.libMgr().SetInstructionAgents(body.Agents)
	if err != nil {
		writeLibError(w, http.StatusBadRequest, err.Error())
		return
	}
	s.writeLibraryMutationResponse(w, res)
}

func (s *Server) handleCreateLibraryInstrSet(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Name   string   `json:"name"`
		Text   string   `json:"text"`
		Agents []string `json:"agents"`
		On     *bool    `json:"on"`
	}
	if err := decodeJSONWithLimit(r, &body, largeJSONBodyLimitBytes); err != nil {
		writeDecodeErr(w, err, "invalid json")
		return
	}
	on := true
	if body.On != nil {
		on = *body.On
	}
	created, res, err := s.libMgr().CreateInstructionSet(body.Name, body.Text, body.Agents, on)
	if err != nil {
		writeLibError(w, http.StatusBadRequest, err.Error())
		return
	}
	view, err := s.libMgr().View()
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err)
		return
	}
	view.Problems = res.Problems
	writeJSON(w, http.StatusCreated, map[string]any{
		"set":  created,
		"sync": res,
		"view": view,
	})
}

func (s *Server) handleUpdateLibraryInstrSet(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	var body struct {
		Name   *string   `json:"name"`
		Text   *string   `json:"text"`
		On     *bool     `json:"on"`
		Agents *[]string `json:"agents"`
		Picked *bool     `json:"picked"`
	}
	if err := decodeJSONWithLimit(r, &body, largeJSONBodyLimitBytes); err != nil {
		writeDecodeErr(w, err, "invalid json")
		return
	}
	res, err := s.libMgr().UpdateInstructionSet(id, library.UpdateInstrSetInput{
		Name:   body.Name,
		Text:   body.Text,
		On:     body.On,
		Agents: body.Agents,
		Picked: body.Picked,
	})
	if err != nil {
		writeLibError(w, http.StatusBadRequest, err.Error())
		return
	}
	s.writeLibraryMutationResponse(w, res)
}

func (s *Server) handleDeleteLibraryInstrSet(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	res, err := s.libMgr().DeleteInstructionSet(id)
	if err != nil {
		writeLibError(w, http.StatusBadRequest, err.Error())
		return
	}
	s.writeLibraryMutationResponse(w, res)
}

func (s *Server) handleRestoreLibraryBuiltinInstrSet(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	restored, res, err := s.libMgr().RestoreBuiltinInstructionSet(id)
	if err != nil {
		writeLibError(w, http.StatusBadRequest, err.Error())
		return
	}
	view, err := s.libMgr().View()
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err)
		return
	}
	view.Problems = res.Problems
	writeJSON(w, http.StatusOK, map[string]any{
		"set":  restored,
		"sync": res,
		"view": view,
	})
}

// ============================================================================
// MCP Endpoints
// ============================================================================

func (s *Server) handleGetLibraryMCP(w http.ResponseWriter, r *http.Request) {
	name := r.PathValue("name")
	srv, ok, err := s.libMgr().GetMCP(name)
	if err != nil {
		writeLibError(w, http.StatusInternalServerError, err.Error())
		return
	}
	if !ok {
		writeLibError(w, http.StatusNotFound, "MCP server not found")
		return
	}
	writeJSON(w, http.StatusOK, srv)
}

func (s *Server) handleUpsertLibraryMCP(w http.ResponseWriter, r *http.Request) {
	var srv library.MCPServer
	if err := decodeJSON(r, &srv); err != nil {
		writeDecodeErr(w, err, "invalid json")
		return
	}
	if pathName := r.PathValue("name"); pathName != "" && srv.Name == "" {
		srv.Name = pathName
	}
	res, err := s.libMgr().UpsertMCP(srv)
	if err != nil {
		writeLibError(w, http.StatusBadRequest, err.Error())
		return
	}
	s.writeLibraryMutationResponse(w, res)
}

func (s *Server) handleSetLibraryMCPAgents(w http.ResponseWriter, r *http.Request) {
	name := r.PathValue("name")
	var body struct {
		Agents    []string `json:"agents"`
		AllAgents bool     `json:"allAgents"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeDecodeErr(w, err, "invalid json")
		return
	}
	res, err := s.libMgr().SetMCPAgents(name, body.Agents, body.AllAgents)
	if err != nil {
		writeLibError(w, http.StatusBadRequest, err.Error())
		return
	}
	s.writeLibraryMutationResponse(w, res)
}

func (s *Server) handleToggleLibraryMCP(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Enabled         bool `json:"enabled"`
		CleanupExternal bool `json:"cleanupExternal"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeDecodeErr(w, err, "invalid json")
		return
	}
	res, err := s.libMgr().ToggleMCP(r.PathValue("name"), body.Enabled, body.CleanupExternal)
	if err != nil {
		writeLibError(w, http.StatusBadRequest, err.Error())
		return
	}
	s.writeLibraryMutationResponse(w, res)
}

func (s *Server) handleDeleteLibraryMCP(w http.ResponseWriter, r *http.Request) {
	cleanup := strings.EqualFold(r.URL.Query().Get("cleanupExternal"), "true")
	res, err := s.libMgr().DeleteMCP(r.PathValue("name"), cleanup)
	if err != nil {
		writeLibError(w, http.StatusBadRequest, err.Error())
		return
	}
	s.writeLibraryMutationResponse(w, res)
}

func (s *Server) handleCleanupBuiltinMCPResidual(w http.ResponseWriter, r *http.Request) {
	name := r.PathValue("name")
	_, inLib, err := s.libMgr().GetMCP(name)
	if err != nil {
		writeLibError(w, http.StatusInternalServerError, err.Error())
		return
	}
	var res library.MCPCleanupResult
	if inLib {
		res, err = s.libMgr().CleanupLibraryMCP(name)
	} else {
		res, err = s.libMgr().CleanupBuiltinMCPResidual(name)
	}
	if err != nil {
		writeLibError(w, http.StatusBadRequest, err.Error())
		return
	}
	view, err := s.libMgr().View()
	if err != nil {
		writeLibError(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"result": res, "sync": res.Sync, "view": view})
}

func (s *Server) handleTakeoverDiscoveredMCP(w http.ResponseWriter, r *http.Request) {
	name := r.PathValue("name")
	var body struct {
		SourceAgentID string   `json:"sourceAgentId"`
		VariantID     string   `json:"variantId"`
		Agents        []string `json:"agents"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeDecodeErr(w, err, "invalid json")
		return
	}
	res, err := s.libMgr().TakeoverDiscoveredMCP(name, body.SourceAgentID, body.VariantID, body.Agents)
	if err != nil {
		writeLibError(w, http.StatusBadRequest, err.Error())
		return
	}
	view, err := s.libMgr().View()
	if err != nil {
		writeLibError(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"result": res,
		"sync":   res.Sync,
		"view":   view,
	})
}

func (s *Server) handleSetLibraryMCPRouter(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Enabled bool `json:"enabled"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeDecodeErr(w, err, "invalid json")
		return
	}
	_ = s.routerSvc()
	res, err := s.libMgr().SetMCPRouter(body.Enabled)
	if err != nil {
		writeLibError(w, http.StatusBadRequest, err.Error())
		return
	}
	s.writeLibraryMutationResponse(w, res)
}

func (s *Server) handleSetLibraryMCPRouteMode(w http.ResponseWriter, r *http.Request) {
	name := r.PathValue("name")
	var body struct {
		RouteMode string `json:"routeMode"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeDecodeErr(w, err, "invalid json")
		return
	}
	_ = s.routerSvc()
	res, err := s.libMgr().SetMCPRouterServerMode(name, body.RouteMode)
	if err != nil {
		writeLibError(w, http.StatusBadRequest, err.Error())
		return
	}
	s.writeLibraryMutationResponse(w, res)
}

func (s *Server) handleSetLibraryMCPRouterAgent(w http.ResponseWriter, r *http.Request) {
	agentID := r.PathValue("agent")
	var body struct {
		Mode string `json:"mode"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeDecodeErr(w, err, "invalid json")
		return
	}
	_ = s.routerSvc()
	res, err := s.libMgr().SetMCPRouterAgentMode(agentID, body.Mode)
	if err != nil {
		writeLibError(w, http.StatusBadRequest, err.Error())
		return
	}
	s.writeLibraryMutationResponse(w, res)
}

func (s *Server) handleResetLibraryMCPRouterAgents(w http.ResponseWriter, r *http.Request) {
	_ = s.routerSvc()
	res, err := s.libMgr().ResetMCPRouterAgentModes()
	if err != nil {
		writeLibError(w, http.StatusBadRequest, err.Error())
		return
	}
	s.writeLibraryMutationResponse(w, res)
}

func (s *Server) handleRefreshLibraryMCPRouter(w http.ResponseWriter, r *http.Request) {
	if err := s.routerSvc().Refresh(r.Context()); err != nil {
		writeErr(w, http.StatusInternalServerError, err)
		return
	}
	view, err := s.libMgr().View()
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"view": view})
}

func (s *Server) handleMCPRouter(w http.ResponseWriter, r *http.Request) {
	s.routerSvc().ServeMCP(w, r)
}

// ============================================================================
// Skills Endpoints
// ============================================================================

func (s *Server) handleImportLibrarySkills(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Source       string   `json:"source"`
		Agents       []string `json:"agents"`
		AllAgents    bool     `json:"allAgents"`
		ReplaceNames []string `json:"replaceNames"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeDecodeErr(w, err, "invalid json")
		return
	}
	imported, res, err := s.libMgr().ImportSkillsWithReplace(r.Context(), body.Source, body.Agents, body.AllAgents, body.ReplaceNames)
	if err != nil {
		var existsErr *library.SkillExistsError
		if errors.As(err, &existsErr) {
			writeJSON(w, http.StatusConflict, map[string]any{
				"error":    existsErr.Error(),
				"code":     library.ErrCodeSkillExists,
				"existing": existsErr.Existing,
			})
			return
		}
		writeLibError(w, http.StatusBadRequest, err.Error())
		return
	}
	view, err := s.libMgr().View()
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err)
		return
	}
	view.Problems = res.Problems
	writeJSON(w, http.StatusCreated, map[string]any{
		"imported": imported,
		"sync":     res,
		"view":     view,
	})
}

func (s *Server) handleResolveLibrarySkillConflicts(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Action string                      `json:"action"`
		Items  []library.SkillConflictItem `json:"items"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeDecodeErr(w, err, "invalid json")
		return
	}
	backups, results, res, err := s.libMgr().ResolveSkillConflicts(body.Action, body.Items)
	if err != nil {
		var badReqErr *library.SkillResolveBadRequestError
		if errors.As(err, &badReqErr) {
			writeLibError(w, http.StatusBadRequest, badReqErr.Error())
			return
		}
		var resolveErr *library.SkillResolveError
		if errors.As(err, &resolveErr) {
			writeErrWithFields(w, http.StatusInternalServerError, resolveErr, sanitizeSkillResolveErrorFields(resolveErr))
			return
		}
		writeErr(w, http.StatusInternalServerError, err)
		return
	}
	view, err := s.libMgr().View()
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err)
		return
	}
	view.Problems = res.Problems
	writeJSON(w, http.StatusOK, map[string]any{
		"backups": backups,
		"results": results,
		"sync":    res,
		"view":    view,
	})
}

func sanitizeSkillResolveErrorFields(resolveErr *library.SkillResolveError) map[string]any {
	safeBackups := make([]library.SkillBackup, 0, len(resolveErr.Backups))
	for _, b := range resolveErr.Backups {
		safeBackups = append(safeBackups, library.SkillBackup{
			Agent:  b.Agent,
			Agents: append([]string(nil), b.Agents...),
		})
	}
	safeResults := make([]library.SkillConflictResolution, 0, len(resolveErr.Results))
	for _, r := range resolveErr.Results {
		cp := r
		cp.Agents = append([]string(nil), r.Agents...)
		if cp.Error != "" {
			if shouldRedact5xxMessage(cp.Error) {
				applog.Error("library", "resolve.result_redacted", "name", cp.Name, "err", applog.Clip(cp.Error, 320))
				cp.Error = "internal server error"
			}
		}
		safeResults = append(safeResults, cp)
	}
	safeSync := resolveErr.Sync
	if len(resolveErr.Sync.Problems) > 0 {
		safeProblems := make([]library.Problem, 0, len(resolveErr.Sync.Problems))
		for _, p := range resolveErr.Sync.Problems {
			cp := p
			cp.Path = ""
			if shouldRedact5xxMessage(cp.Scope) {
				cp.Scope = ""
			}
			if shouldRedact5xxMessage(cp.Error) {
				applog.Error("library", "resolve.problem_redacted", "kind", cp.Kind, "item", cp.Item, "err", applog.Clip(cp.Error, 320))
				cp.Error = "internal server error"
			}
			safeProblems = append(safeProblems, cp)
		}
		safeSync.Problems = safeProblems
	}
	return map[string]any{
		"backupCount": len(resolveErr.Backups),
		"backups":     safeBackups,
		"results":     safeResults,
		"sync":        safeSync,
	}
}

func (s *Server) handleTakeoverLibrarySkill(w http.ResponseWriter, r *http.Request) {
	name := r.PathValue("name")
	var body struct {
		Agents []string `json:"agents"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeDecodeErr(w, err, "invalid json")
		return
	}
	backups, res, err := s.libMgr().TakeoverSkill(name, body.Agents)
	if err != nil {
		writeLibError(w, http.StatusBadRequest, err.Error())
		return
	}
	view, err := s.libMgr().View()
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err)
		return
	}
	view.Problems = res.Problems
	writeJSON(w, http.StatusOK, map[string]any{
		"backups": backups,
		"sync":    res,
		"view":    view,
	})
}

func (s *Server) handleSetLibrarySkillAgents(w http.ResponseWriter, r *http.Request) {
	name := r.PathValue("name")
	var body struct {
		Agents    []string `json:"agents"`
		AllAgents bool     `json:"allAgents"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeDecodeErr(w, err, "invalid json")
		return
	}
	res, err := s.libMgr().SetSkillAgents(name, body.Agents, body.AllAgents)
	if err != nil {
		writeLibError(w, http.StatusBadRequest, err.Error())
		return
	}
	s.writeLibraryMutationResponse(w, res)
}

func (s *Server) handleSetLibrarySkillMode(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Mode string `json:"mode"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeDecodeErr(w, err, "invalid json")
		return
	}
	res, err := s.libMgr().SetSkillMode(body.Mode)
	if err != nil {
		writeLibError(w, http.StatusBadRequest, err.Error())
		return
	}
	s.writeLibraryMutationResponse(w, res)
}

func (s *Server) handleDeleteLibrarySkill(w http.ResponseWriter, r *http.Request) {
	name := r.PathValue("name")
	noBackup := r.URL.Query().Get("noBackup") == "1" || r.URL.Query().Get("noBackup") == "true"
	res, err := s.libMgr().DeleteSkill(name, noBackup)
	if err != nil {
		var pathErr *os.PathError
		if errors.As(err, &pathErr) {
			writeErr(w, http.StatusInternalServerError, err)
			return
		}
		writeLibError(w, http.StatusBadRequest, err.Error())
		return
	}
	s.writeLibraryMutationResponse(w, res)
}

func (s *Server) handleGetLibrarySkillContent(w http.ResponseWriter, r *http.Request) {
	name := r.PathValue("name")
	content, err := s.libMgr().ReadSkillContent(name)
	if err != nil {
		writeLibError(w, http.StatusNotFound, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"name":    name,
		"content": content,
	})
}

// ============================================================================
// Project-Level Override Endpoints
// ============================================================================

func (s *Server) handleAddLibraryProject(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Dir string `json:"dir"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeDecodeErr(w, err, "invalid json")
		return
	}
	_, res, err := s.libMgr().AddProject(body.Dir)
	if err != nil {
		writeLibError(w, http.StatusBadRequest, err.Error())
		return
	}
	s.writeLibraryMutationResponse(w, res)
}

func (s *Server) handleDeleteLibraryProject(w http.ResponseWriter, r *http.Request) {
	dir := strings.TrimSpace(r.URL.Query().Get("dir"))
	if dir == "" {
		var body struct {
			Dir string `json:"dir"`
		}
		if err := decodeOptionalJSON(r, &body); err != nil {
			writeDecodeErr(w, err, "")
			return
		}
		dir = strings.TrimSpace(body.Dir)
	}
	if dir == "" {
		writeLibError(w, http.StatusBadRequest, "dir is required")
		return
	}
	res, err := s.libMgr().RemoveProject(dir)
	if err != nil {
		writeLibError(w, http.StatusBadRequest, err.Error())
		return
	}
	s.writeLibraryMutationResponse(w, res)
}

func (s *Server) handleSetLibraryProjectInstr(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Dir    string   `json:"dir"`
		Instr  string   `json:"instr"`
		Agents []string `json:"agents"`
	}
	if err := decodeJSONWithLimit(r, &body, largeJSONBodyLimitBytes); err != nil {
		writeDecodeErr(w, err, "invalid json")
		return
	}
	res, err := s.libMgr().SetProjectInstructions(body.Dir, body.Instr, body.Agents)
	if err != nil {
		writeLibError(w, http.StatusBadRequest, err.Error())
		return
	}
	s.writeLibraryMutationResponse(w, res)
}

func (s *Server) handleSetLibraryProjectSkill(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Dir    string   `json:"dir"`
		Skill  string   `json:"skill"`
		Agents []string `json:"agents"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeDecodeErr(w, err, "invalid json")
		return
	}
	res, err := s.libMgr().SetProjectSkill(body.Dir, body.Skill, body.Agents)
	if err != nil {
		writeLibError(w, http.StatusBadRequest, err.Error())
		return
	}
	s.writeLibraryMutationResponse(w, res)
}

func (s *Server) handleSetLibraryProjectMCP(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Dir    string   `json:"dir"`
		Server string   `json:"server"`
		Agents []string `json:"agents"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeDecodeErr(w, err, "invalid json")
		return
	}
	res, err := s.libMgr().SetProjectMCP(body.Dir, body.Server, body.Agents)
	if err != nil {
		writeLibError(w, http.StatusBadRequest, err.Error())
		return
	}
	s.writeLibraryMutationResponse(w, res)
}

func (s *Server) writeLibraryMutationResponse(w http.ResponseWriter, res library.SyncResult) {
	view, err := s.libMgr().View()
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err)
		return
	}
	view.Problems = res.Problems
	writeJSON(w, http.StatusOK, map[string]any{
		"sync": res,
		"view": view,
	})
}

func (s *Server) syncNewLibraryTargets() {
	if s.libraryState.mgr == nil {
		return
	}
	ids, res, err := s.libraryState.mgr.SyncIfMissingForAllAgents()
	if s.engine == nil || (len(ids) == 0 && err == nil) {
		return
	}
	count := len(res.Problems)
	if err != nil {
		count++
	}
	s.engine.Broker().Publish(engine.GlobalTopicKey, engine.SSEEvent{Type: "library_changed", Data: map[string]any{"targets": ids, "problems": count}})
}
