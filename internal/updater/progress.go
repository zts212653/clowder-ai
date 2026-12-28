package updater

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"sync"
	"sync/atomic"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/netproxy"
)

const (
	defaultMaxDownloadBytes = 512 << 20
	speedWindowDuration     = 2 * time.Second
)

var (
	// ErrDownloadStalled is returned when no bytes arrive for DownloadStallAbortAfter.
	ErrDownloadStalled = errors.New("download stalled")
	// ErrDownloadTimeout is returned when a single package download exceeds DownloadMaxTotalTime.
	ErrDownloadTimeout = errors.New("download timed out")

	// Tunable timeouts for stall detection and progress reporting (overridden in tests).
	DownloadChecksumTimeout = 30 * time.Second
	DownloadStallWarnAfter  = 10 * time.Second
	DownloadStallAbortAfter = 60 * time.Second
	DownloadMaxTotalTime    = 15 * time.Minute
	DownloadProgressTick    = 500 * time.Millisecond
)

// DownloadOptions configures progress reporting and timeout mode for DownloadToFileWithProgress.
type DownloadOptions struct {
	Target     UpdateTarget
	IsChecksum bool
	StartedAt  time.Time
	OnProgress func(UpdateProgress)
}

type speedSample struct {
	at    time.Time
	bytes int64
}

type speedEstimator struct {
	mu      sync.Mutex
	samples []speedSample
}

func (e *speedEstimator) add(now time.Time, totalBytes int64) int64 {
	e.mu.Lock()
	defer e.mu.Unlock()
	e.samples = append(e.samples, speedSample{at: now, bytes: totalBytes})
	cutoff := now.Add(-speedWindowDuration)
	drop := 0
	for drop < len(e.samples)-1 && e.samples[drop].at.Before(cutoff) {
		drop++
	}
	if drop > 0 {
		e.samples = append(e.samples[:0], e.samples[drop:]...)
	}
	if len(e.samples) < 2 {
		return 0
	}
	first := e.samples[0]
	last := e.samples[len(e.samples)-1]
	dt := last.at.Sub(first.at)
	if dt <= 0 || last.bytes <= first.bytes {
		return 0
	}
	return int64(float64(last.bytes-first.bytes) / dt.Seconds())
}

type progressCountingWriter struct {
	w       io.Writer
	onBytes func(n int64)
}

func (cw *progressCountingWriter) Write(p []byte) (int, error) {
	n, err := cw.w.Write(p)
	if n > 0 && cw.onBytes != nil {
		cw.onBytes(int64(n))
	}
	return n, err
}

// ShouldEmitProgress decides whether an incoming progress snapshot should be emitted
// as a full update_state event, a lightweight update_progress frame, or deduplicated.
func ShouldEmitProgress(prev, last *UpdateProgress, next UpdateProgress, stateChanged bool) (emitFull, emitLite bool) {
	edgeChanged := prev == nil || prev.Phase != next.Phase || prev.Target != next.Target || prev.Stalled != next.Stalled
	if stateChanged || edgeChanged {
		return true, false
	}
	same := last != nil &&
		last.Phase == next.Phase &&
		last.Target == next.Target &&
		last.DownloadedBytes == next.DownloadedBytes &&
		last.TotalBytes == next.TotalBytes &&
		last.BytesPerSecond == next.BytesPerSecond &&
		last.Stalled == next.Stalled &&
		last.IdleMs/1000 == next.IdleMs/1000
	if same {
		return false, false
	}
	return false, true
}

// StateForProgressPhase maps a progress sub-phase to its parent UpdateState.
func StateForProgressPhase(phase UpdateProgressPhase) UpdateState {
	if phase == UpdatePhaseInstalling {
		return UpdateStateInstalling
	}
	return UpdateStateDownloading
}

func emitPhaseProgress(cb func(UpdateProgress), target UpdateTarget, phase UpdateProgressPhase, startedAt time.Time, downloaded, total int64) {
	if cb == nil {
		return
	}
	if startedAt.IsZero() {
		startedAt = time.Now()
	}
	elapsed := time.Since(startedAt).Milliseconds()
	if elapsed < 0 {
		elapsed = 0
	}
	cb(UpdateProgress{
		Phase:           phase,
		Target:          target,
		DownloadedBytes: downloaded,
		TotalBytes:      total,
		BytesPerSecond:  0,
		ElapsedMs:       elapsed,
	})
}

func resolveDownloadTick() time.Duration {
	tick := DownloadProgressTick
	if tick <= 0 {
		tick = 500 * time.Millisecond
	}
	if DownloadStallWarnAfter > 0 && DownloadStallWarnAfter/2 < tick {
		tick = DownloadStallWarnAfter / 2
	}
	if DownloadStallAbortAfter > 0 && DownloadStallAbortAfter/2 < tick {
		tick = DownloadStallAbortAfter / 2
	}
	if tick < 10*time.Millisecond {
		tick = 10 * time.Millisecond
	}
	return tick
}

// DownloadToFileWithProgress streams urlStr to destPath (capped at 512 MiB) and fsyncs,
// emitting throttled UpdateProgress snapshots and applying stall/total timeout guards.
// Returned errors always preserve the original error chain via %w or sentinel errors
// (ErrDownloadStalled / ErrDownloadTimeout) without baking localized UI prose.
func DownloadToFileWithProgress(ctx context.Context, urlStr, destPath, currentVersion string, opts DownloadOptions) error {
	if ctx == nil {
		ctx = context.Background()
	}
	startedAt := opts.StartedAt
	if startedAt.IsZero() {
		startedAt = time.Now()
	}
	target := opts.Target
	if target == "" {
		target = UpdateTargetCLI
	}

	if opts.IsChecksum {
		return downloadChecksumFile(ctx, urlStr, destPath, currentVersion, target, startedAt, opts.OnProgress)
	}

	dlCtx, cancel := context.WithTimeout(ctx, DownloadMaxTotalTime)
	defer cancel()

	req, err := http.NewRequestWithContext(dlCtx, http.MethodGet, urlStr, nil)
	if err != nil {
		return err
	}
	req.Header.Set("User-Agent", userAgentFor(currentVersion))
	applyGitHubAuth(req)

	var (
		downloaded   atomic.Int64
		totalBytes   atomic.Int64
		lastByteNano atomic.Int64
		inBody       atomic.Bool
		stalledFlag  atomic.Bool
		stalledAbort atomic.Bool
		emitMu       sync.Mutex
	)
	now := time.Now()
	lastByteNano.Store(now.UnixNano())
	est := &speedEstimator{}
	est.add(now, 0)

	emitSnapshot := func(at time.Time, stalled bool, idle time.Duration) {
		if opts.OnProgress == nil {
			return
		}
		emitMu.Lock()
		defer emitMu.Unlock()
		dl := downloaded.Load()
		tot := totalBytes.Load()
		phase := UpdatePhaseConnecting
		if inBody.Load() || dl > 0 {
			phase = UpdatePhaseDownloading
		}
		var bps int64
		if !stalled && inBody.Load() {
			bps = est.add(at, dl)
		} else {
			est.add(at, dl)
		}
		elapsedMs := at.Sub(startedAt).Milliseconds()
		if elapsedMs < 0 {
			elapsedMs = 0
		}
		idleMs := idle.Milliseconds()
		if idleMs < 0 {
			idleMs = 0
		}
		opts.OnProgress(UpdateProgress{
			Phase:           phase,
			Target:          target,
			DownloadedBytes: dl,
			TotalBytes:      tot,
			BytesPerSecond:  bps,
			ElapsedMs:       elapsedMs,
			IdleMs:          idleMs,
			Stalled:         stalled,
		})
	}

	// Emit initial connecting snapshot immediately.
	emitSnapshot(now, false, 0)

	done := make(chan struct{})
	var wg sync.WaitGroup
	wg.Add(1)
	go func() {
		defer wg.Done()
		ticker := time.NewTicker(resolveDownloadTick())
		defer ticker.Stop()
		var lastEmit time.Time = now
		for {
			select {
			case <-done:
				return
			case at := <-ticker.C:
				last := time.Unix(0, lastByteNano.Load())
				idle := at.Sub(last)
				if idle < 0 {
					idle = 0
				}
				if DownloadStallAbortAfter > 0 && idle >= DownloadStallAbortAfter {
					stalledAbort.Store(true)
					cancel()
					return
				}
				isStalled := DownloadStallWarnAfter > 0 && idle >= DownloadStallWarnAfter
				wasStalled := stalledFlag.Swap(isStalled)
				shouldEmit := isStalled != wasStalled
				if !shouldEmit {
					if isStalled || !inBody.Load() {
						// Waiting/stalled heartbeat ~1s (or immediately when tick >= 1s).
						shouldEmit = at.Sub(lastEmit) >= time.Second
					} else {
						shouldEmit = at.Sub(lastEmit) >= DownloadProgressTick
					}
				}
				if shouldEmit {
					lastEmit = at
					emitSnapshot(at, isStalled, idle)
				}
			}
		}
	}()
	stopMonitor := func() {
		close(done)
		wg.Wait()
	}

	client := netproxy.NewHTTPClient(0)
	resp, err := client.Do(req)
	if err != nil {
		stopMonitor()
		return classifyDownloadErr(destPath, err, dlCtx, stalledAbort.Load())
	}
	defer resp.Body.Close()

	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		stopMonitor()
		return fmt.Errorf("download %s: HTTP %d", filepath.Base(destPath), resp.StatusCode)
	}

	if resp.ContentLength > 0 {
		totalBytes.Store(resp.ContentLength)
	}
	inBody.Store(true)

	f, err := os.Create(destPath)
	if err != nil {
		stopMonitor()
		return err
	}
	defer f.Close()

	cw := &progressCountingWriter{
		w: f,
		onBytes: func(n int64) {
			downloaded.Add(n)
			lastByteNano.Store(time.Now().UnixNano())
			if stalledFlag.Swap(false) {
				emitSnapshot(time.Now(), false, 0)
			}
		},
	}

	_, copyErr := io.Copy(cw, io.LimitReader(resp.Body, defaultMaxDownloadBytes))
	stopMonitor()
	if copyErr != nil {
		return classifyDownloadErr(destPath, copyErr, dlCtx, stalledAbort.Load())
	}
	if err := f.Sync(); err != nil {
		return err
	}
	return nil
}

func downloadChecksumFile(
	ctx context.Context,
	urlStr, destPath, currentVersion string,
	target UpdateTarget,
	startedAt time.Time,
	onProgress func(UpdateProgress),
) error {
	emitPhaseProgress(onProgress, target, UpdatePhaseChecksum, startedAt, 0, 0)
	dlCtx, cancel := context.WithTimeout(ctx, DownloadChecksumTimeout)
	defer cancel()

	req, err := http.NewRequestWithContext(dlCtx, http.MethodGet, urlStr, nil)
	if err != nil {
		return err
	}
	req.Header.Set("User-Agent", userAgentFor(currentVersion))
	applyGitHubAuth(req)

	client := netproxy.NewHTTPClient(0)
	resp, err := client.Do(req)
	if err != nil {
		return classifyDownloadErr(destPath, err, dlCtx, false)
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return fmt.Errorf("download %s: HTTP %d", filepath.Base(destPath), resp.StatusCode)
	}
	f, err := os.Create(destPath)
	if err != nil {
		return err
	}
	defer f.Close()
	if _, err := io.Copy(f, io.LimitReader(resp.Body, defaultMaxDownloadBytes)); err != nil {
		return classifyDownloadErr(destPath, err, dlCtx, false)
	}
	return f.Sync()
}

func classifyDownloadErr(destPath string, err error, dlCtx context.Context, stalledAbort bool) error {
	base := filepath.Base(destPath)
	if stalledAbort {
		return fmt.Errorf("download %s: %w: %w", base, ErrDownloadStalled, err)
	}
	if errors.Is(dlCtx.Err(), context.DeadlineExceeded) {
		return fmt.Errorf("download %s: %w: %w", base, ErrDownloadTimeout, err)
	}
	return fmt.Errorf("download %s: %w", base, err)
}

// FormatUpdateError renders a localized, user-facing update failure message for a phase.
func FormatUpdateError(phase UpdateProgressPhase, err error, pick func(zh, en string) string) string {
	switch {
	case errors.Is(err, ErrDownloadStalled):
		return pick(
			"下载中断：超过 60 秒未收到新数据，可点击重试",
			"Download stalled: no new data received for over 60 seconds. Click retry to try again.",
		)
	case errors.Is(err, ErrDownloadTimeout):
		if phase == UpdatePhaseChecksum {
			return pick(
				"下载校验文件超时（超过 30 秒），请检查网络后重试",
				"Checksum download timed out after 30 seconds. Check your network and retry.",
			)
		}
		return pick(
			"下载超时：已超过 15 分钟总时长上限，请检查网络后重试",
			"Download timed out after 15 minutes. Check your network and retry.",
		)
	}
	stageZH, stageEN := "更新", "Update"
	switch phase {
	case UpdatePhaseRelease:
		stageZH, stageEN = "获取发布信息", "Fetching release info"
	case UpdatePhaseChecksum:
		stageZH, stageEN = "下载校验文件", "Downloading checksum"
	case UpdatePhaseConnecting, UpdatePhaseDownloading:
		stageZH, stageEN = "下载安装包", "Downloading package"
	case UpdatePhaseVerifying:
		stageZH, stageEN = "校验安装包", "Verifying package"
	case UpdatePhaseInstalling:
		stageZH, stageEN = "安装更新", "Installing update"
	}
	return pick(
		fmt.Sprintf("%s失败：%v", stageZH, err),
		fmt.Sprintf("%s failed: %v", stageEN, err),
	)
}
