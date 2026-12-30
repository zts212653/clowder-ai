package memory

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"strings"
	"sync"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/i18n"
)

type Status struct {
	Config Config `json:"config"`
}
type Option func(*Service)

func WithCompleter(c Completer) Option           { return func(s *Service) { s.comp = c } }
func WithNotifier(set func(chan<- Event)) Option { return func(s *Service) { s.notify = set } }
func WithNow(fn func() time.Time) Option         { return func(s *Service) { s.nowFn = fn } }
func WithExtractTimeout(d time.Duration) Option  { return func(s *Service) { s.extractTimeout = d } }
func WithDreamTimeout(d time.Duration) Option    { return func(s *Service) { s.dreamTimeout = d } }

// WithLocale supplies the active UI/prompt locale used by automatic extraction.
func WithLocale(fn func(context.Context) i18n.Locale) Option {
	return func(s *Service) { s.localeFn = fn }
}
func withTickInterval(d time.Duration) Option { return func(s *Service) { s.tickInterval = d } }
func withDreamBudget(maxItems, maxRunes int) Option {
	return func(s *Service) {
		s.dreamMaxItems = maxItems
		s.dreamMaxRunes = maxRunes
	}
}

type Service struct {
	*Store
	mu             sync.Mutex
	dreamMu        sync.Mutex // Only one manual or idle batch may review the same memories at a time.
	openErr        error
	closed         bool
	closeErr       error
	cfg            Config
	comp           Completer
	notify         func(chan<- Event)
	nowFn          func() time.Time
	tickInterval   time.Duration
	extractTimeout time.Duration
	dreamTimeout   time.Duration
	dreamMaxItems  int
	dreamMaxRunes  int
	localeFn       func(context.Context) i18n.Locale
	cancel         context.CancelFunc
	done           chan struct{}
}

func NewService(dir string, opts ...Option) (*Service, error) {
	s := &Service{
		cfg:            DefaultConfig(),
		nowFn:          time.Now,
		tickInterval:   defaultWorkerTickInterval,
		extractTimeout: DefaultExtractTimeout,
		dreamTimeout:   DefaultDreamTimeout,
		dreamMaxItems:  dreamMaxCandidates,
		dreamMaxRunes:  dreamMaxPromptRunes,
		localeFn:       func(context.Context) i18n.Locale { return i18n.LocaleZhCN },
	}
	for _, opt := range opts {
		if opt != nil {
			opt(s)
		}
	}
	if s.nowFn == nil {
		s.nowFn = time.Now
	}
	if s.tickInterval <= 0 {
		s.tickInterval = defaultWorkerTickInterval
	}
	if s.extractTimeout <= 0 {
		s.extractTimeout = DefaultExtractTimeout
	}
	if s.dreamTimeout <= 0 {
		s.dreamTimeout = DefaultDreamTimeout
	}
	if s.dreamMaxItems <= 0 {
		s.dreamMaxItems = dreamMaxCandidates
	}
	if s.dreamMaxRunes <= 0 {
		s.dreamMaxRunes = dreamMaxPromptRunes
	}
	if s.localeFn == nil {
		s.localeFn = func(context.Context) i18n.Locale { return i18n.LocaleZhCN }
	}
	st, err := openStore(strings.TrimSpace(dir))
	if err != nil {
		s.openErr = err
		return s, err
	}
	st.now = s.nowFn
	s.Store = st
	cfg, err := st.config(context.Background())
	if err != nil {
		_ = st.Close()
		s.Store, s.openErr = nil, err
		return s, err
	}
	s.cfg = cfg
	if cfg.Enabled || cfg.DreamEnabled {
		s.startWorkerLocked()
	}
	return s, nil
}
func (s *Service) resolvedLocale(ctx context.Context) i18n.Locale {
	if s.localeFn == nil {
		return i18n.LocaleZhCN
	}
	if loc := s.localeFn(ctx); loc != "" {
		return loc
	}
	return i18n.LocaleZhCN
}
func (s *Service) startWorkerLocked() {
	if s.cancel != nil || s.Store == nil {
		return
	}
	ctx, cancel := context.WithCancel(context.Background())
	s.cancel, s.done = cancel, make(chan struct{})
	var events chan Event
	if s.notify != nil && s.cfg.Enabled && s.cfg.AgentID != "" {
		events = make(chan Event, 64)
		s.notify(events)
	}
	go s.runWorker(ctx, s.done, s.Store, events, s.comp, s.nowFn, s.tickInterval)
}
func (s *Service) stopWorkerLocked() {
	if s.cancel == nil {
		return
	}
	// Senders may still hold the old channel. Detach it without closing.
	if s.notify != nil {
		s.notify(nil)
	}
	cancel, done := s.cancel, s.done
	s.cancel, s.done = nil, nil
	cancel()
	<-done
}
func (s *Service) WorkerRunning() bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.cancel != nil
}
func (s *Service) Status(context.Context) (Status, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.Store == nil {
		return Status{}, s.openErr
	}
	if s.closed {
		return Status{}, s.closedErrorLocked()
	}
	return Status{Config: s.cfg}, nil
}
func (s *Service) SetConfig(ctx context.Context, c Config) (Config, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.Store == nil {
		return Config{}, s.openErr
	}
	if s.closed {
		return Config{}, s.closedErrorLocked()
	}
	cfg, err := s.Store.setConfig(ctx, c)
	if err != nil {
		return Config{}, err
	}
	if cfg.Enabled != s.cfg.Enabled || cfg.AgentID != s.cfg.AgentID || (!cfg.Enabled && !cfg.DreamEnabled) {
		s.stopWorkerLocked()
	}
	s.cfg = cfg
	if cfg.Enabled || cfg.DreamEnabled {
		s.startWorkerLocked()
	}
	return cfg, nil
}

func dreamConfigActive(cur, cfg Config, reason string) bool {
	return cur.AgentID == cfg.AgentID && (reason != "idle" || cur.DreamEnabled)
}

func (s *Service) runDream(ctx context.Context, cfg Config, comp Completer, reason string) ([]DreamRunView, error) {
	plan, err := s.loadDreamPlan(ctx, reason, s.dreamMaxItems, s.dreamMaxRunes)
	if err != nil {
		return nil, err
	}
	runs := []DreamRunView{}
	if reason == "idle" && plan.snapWM == (dreamWatermark{}) {
		return runs, nil
	}

	ranModel := false
	ownWM := plan.snapWM
	sawConcurrentWrite := false
	idleStopped := false

	executeBatch := func(scope, owner string, items []Memory) error {
		if err := ctx.Err(); err != nil {
			return err
		}
		if reason == "idle" {
			curCfg, err := s.config(ctx)
			if err != nil || !dreamConfigActive(curCfg, cfg, reason) {
				idleStopped = true
				return nil
			}
		}
		ranModel = true
		res, err := dreamWith(ctx, comp, cfg.AgentID, items)
		if err != nil {
			return err
		}
		merges, archives := planDreamOps(items, res)
		if len(merges) == 0 && len(archives) == 0 {
			return nil
		}
		var run DreamRunView
		committed := false
		err = s.write(ctx, func(tx *sql.Tx) error {
			if err := ctx.Err(); err != nil {
				return err
			}
			curCfg, err := readConfigFrom(ctx, tx)
			if err != nil {
				return err
			}
			if !dreamConfigActive(curCfg, cfg, reason) {
				idleStopped = true
				return nil
			}
			if err := checkDreamSnapshot(ctx, tx, merges, archives); err != nil {
				return err
			}
			_, curBefore, err := maxActiveWatermark(ctx, tx)
			if err != nil {
				return err
			}
			if curBefore.after(ownWM) {
				sawConcurrentWrite = true
			}
			var applied bool
			var writtenUpdated int64
			run, applied, writtenUpdated, err = s.applyDreamTx(ctx, tx, scope, owner, reason, merges, archives)
			if err != nil {
				return err
			}
			if !sawConcurrentWrite && writtenUpdated > ownWM.Updated {
				ownWM.Updated = writtenUpdated
			}
			committed = applied
			return nil
		})
		if err != nil {
			return err
		}
		if committed {
			runs = append(runs, run)
		}
		return nil
	}

	if len(plan.globalItems) > 0 {
		if err := executeBatch("", "", plan.globalItems); err != nil {
			return runs, err
		}
	} else {
		for _, g := range plan.groups {
			if idleStopped {
				return runs, nil
			}
			reviewed := map[string]bool{}
			for {
				if err := ctx.Err(); err != nil {
					return runs, err
				}
				if reason == "idle" {
					curCfg, err := s.config(ctx)
					if err != nil || !dreamConfigActive(curCfg, cfg, reason) {
						return runs, nil
					}
				}
				items, coveredIDs, done, err := s.loadNextScopeBatch(ctx, g.Scope, g.Owner, reviewed, plan.prevWM, reason, s.dreamMaxItems, s.dreamMaxRunes)
				if err != nil {
					return runs, err
				}
				if done {
					break
				}
				for _, id := range coveredIDs {
					reviewed[id] = true
				}
				if len(items) < 2 {
					continue
				}
				if err := executeBatch(g.Scope, g.Owner, items); err != nil {
					return runs, err
				}
				if idleStopped {
					return runs, nil
				}
			}
		}
	}
	if idleStopped {
		return runs, nil
	}

	var manualNoop DreamRunView
	recordedNoop := false
	err = s.write(ctx, func(tx *sql.Tx) error {
		if err := ctx.Err(); err != nil {
			return err
		}
		curCfg, err := readConfigFrom(ctx, tx)
		if err != nil {
			return err
		}
		if !dreamConfigActive(curCfg, cfg, reason) {
			return nil
		}
		if reason == "manual" && len(runs) == 0 {
			manualNoop, err = s.recordDream(ctx, tx, ScopeGlobal, "", "manual", "无需整理", nil)
			if err != nil {
				return err
			}
			recordedNoop = true
		}
		if plan.snapWM != (dreamWatermark{}) {
			return s.commitDreamWatermarkTx(ctx, tx, plan.snapWM, ownWM, sawConcurrentWrite, ranModel || reason == "manual")
		}
		return saveDreamAnchor(ctx, tx, s.now().UnixMilli())
	})
	if err != nil {
		return runs, err
	}
	if recordedNoop {
		runs = append(runs, manualNoop)
	}
	return runs, nil
}

func withBudget(ctx context.Context, budget time.Duration) (context.Context, context.CancelFunc) {
	if budget <= 0 {
		return ctx, func() {}
	}
	return context.WithTimeout(ctx, budget)
}

func classifyDreamError(parentCtx, dreamCtx context.Context, err error) error {
	if err == nil {
		return nil
	}
	if parentCtx != nil && errors.Is(parentCtx.Err(), context.Canceled) {
		return fmt.Errorf("memory dream canceled: %w", context.Canceled)
	}
	if (dreamCtx != nil && errors.Is(dreamCtx.Err(), context.DeadlineExceeded)) || errors.Is(err, context.DeadlineExceeded) {
		return fmt.Errorf("%w: %w", ErrDreamTimeout, context.DeadlineExceeded)
	}
	if errors.Is(err, context.Canceled) {
		return fmt.Errorf("memory dream canceled: %w", context.Canceled)
	}
	return err
}

// Dream immediately consolidates active memories using the configured agent and returns recorded runs.
func (s *Service) Dream(ctx context.Context) ([]DreamRunView, error) {
	if s.Store == nil {
		return nil, s.openErr
	}
	s.mu.Lock()
	cfg, comp, timeout := s.cfg, s.comp, s.dreamTimeout
	s.mu.Unlock()
	if cfg.AgentID == "" {
		return nil, ErrAgentRequired
	}
	if !s.dreamMu.TryLock() {
		return nil, classifyDreamError(ctx, ctx, ErrDreamBusy)
	}
	defer s.dreamMu.Unlock()
	dreamCtx, cancel := withBudget(ctx, timeout)
	defer cancel()
	runs, err := s.runDream(dreamCtx, cfg, comp, "manual")
	if err != nil {
		return runs, classifyDreamError(ctx, dreamCtx, err)
	}
	return runs, nil
}
func (s *Service) Close() error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return s.closeErr
	}
	s.closed = true
	s.stopWorkerLocked()
	if s.Store == nil {
		return nil
	}
	s.closeErr = s.Store.Close()
	return s.closeErr
}
func (s *Service) closedErrorLocked() error {
	if s.closeErr != nil {
		return s.closeErr
	}
	return sql.ErrConnDone
}
