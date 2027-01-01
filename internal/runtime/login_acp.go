package runtime

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"
)

type acpAuthMethod struct {
	ID          string `json:"id"`
	Name        string `json:"name"`
	Description string `json:"description"`
}

func (m *LoginManager) startACPLoginFlow(
	ctx context.Context,
	cancel context.CancelFunc,
	adapterID string,
	spec AdapterSpec,
	binPath string,
	homeDir string,
	chosen AuthMethodSpec,
	env []string,
	shimDir string,
	opts LoginStartOptions,
) LoginFlowSnapshot {
	// Keep stdin nil so SendInput refuses raw text and never corrupts JSON-RPC frames.
	f := newLoginFlowRecord(spec, chosen, cancel, nil, shimDir, opts)
	m.registerFlow(adapterID, f)
	go m.watchACPFlow(ctx, f, spec, binPath, homeDir, chosen, env)
	return f.snapshot()
}

func (m *LoginManager) watchACPFlow(
	ctx context.Context,
	f *loginFlow,
	spec AdapterSpec,
	binPath string,
	homeDir string,
	chosen AuthMethodSpec,
	env []string,
) {
	defer m.finishFlow(f, spec.ID)

	conn, authMethods, err := dialACPAuthConn(ctx, f, binPath, homeDir, chosen.Args, env)
	if err != nil {
		m.abortACPFlow(ctx, f, err)
		return
	}

	if !acpAuthMethodSupported(authMethods, chosen.ACPAuthMethod) {
		closeJSONRPCProbe(conn, nil)
		if f.onFinished != nil {
			_, _ = f.onFinished(false)
		}
		m.completeFlowFailure(
			f,
			fmt.Sprintf("当前 %s CLI 未提供浏览器登录接口（authMethods 不含 %s），请升级 CLI 或在终端运行 %s auth login", spec.Label, chosen.ACPAuthMethod, spec.Binary),
		)
		return
	}

	authCh, cleanupCall, err := conn.StartCall("authenticate", map[string]any{
		"methodId": chosen.ACPAuthMethod,
	})
	if err != nil {
		closeJSONRPCProbe(conn, nil)
		m.abortACPFlow(ctx, f, err)
		return
	}
	defer cleanupCall()

	authErr := waitACPAuthenticateResult(ctx, f, authCh)
	closeJSONRPCProbe(conn, nil)

	if f.isCancelled() {
		if f.onFinished != nil {
			_, _ = f.onFinished(false)
		}
		return
	}
	if authErr == nil {
		m.completeFlowSuccess(f, spec, binPath)
		return
	}
	if f.onFinished != nil {
		_, _ = f.onFinished(false)
	}
	m.completeFlowFailure(f, formatACPLoginError(ctx, authErr))
}

func (m *LoginManager) abortACPFlow(ctx context.Context, f *loginFlow, err error) {
	if f.isCancelled() {
		if f.onFinished != nil {
			_, _ = f.onFinished(false)
		}
		return
	}
	if f.onFinished != nil {
		_, _ = f.onFinished(false)
	}
	m.completeFlowFailure(f, formatACPLoginError(ctx, err))
}

func dialACPAuthConn(
	ctx context.Context,
	f *loginFlow,
	binPath string,
	homeDir string,
	args []string,
	env []string,
) (*jsonrpcConn, []acpAuthMethod, error) {
	dialAndInit := func(callArgs []string) (*jsonrpcConn, []acpAuthMethod, error) {
		conn, err := startJSONRPCConn(ctx, binPath, callArgs, homeDir, env, nil, jsonrpcHandlers{
			OnNotification: f.ingestACPNotification,
			OnStderr:       f.ingestACPChunk,
		})
		if err != nil {
			return nil, nil, err
		}
		initCtx, initCancel := context.WithTimeout(ctx, acpLoginInitTimeout)
		rawInit, err := conn.Call(initCtx, "initialize", map[string]any{
			"protocolVersion":    1,
			"clientCapabilities": map[string]any{},
			"clientInfo": map[string]any{
				"name":    "clowder",
				"version": "2.0",
			},
		})
		initCancel()
		if err != nil {
			closeJSONRPCProbe(conn, nil)
			return nil, nil, err
		}
		var initResp struct {
			AuthMethods []acpAuthMethod `json:"authMethods"`
		}
		_ = json.Unmarshal(rawInit, &initResp)
		return conn, initResp.AuthMethods, nil
	}

	conn, authMethods, err := dialAndInit(args)
	if err != nil && ctx.Err() == nil && !errors.Is(err, context.DeadlineExceeded) && len(args) > 1 && args[0] == "acp" {
		return dialAndInit([]string{"acp"})
	}
	return conn, authMethods, err
}

func acpAuthMethodSupported(methods []acpAuthMethod, target string) bool {
	if len(methods) == 0 {
		return true
	}
	for _, am := range methods {
		if am.ID == target {
			return true
		}
	}
	return false
}

func waitACPAuthenticateResult(ctx context.Context, f *loginFlow, authCh <-chan rpcResponse) error {
	launchedTimer := time.NewTimer(acpBrowserLaunchedDelay)
	defer launchedTimer.Stop()

	for {
		select {
		case res := <-authCh:
			if res.Err != "" {
				return errors.New(res.Err)
			}
			return nil
		case <-ctx.Done():
			return ctx.Err()
		case <-launchedTimer.C:
			f.syncCapturedShimURL()
			f.mu.Lock()
			if (f.snap.Status == "starting" || f.snap.Status == "waiting") && !f.shimIntercepted {
				f.snap.BrowserLaunched = true
				f.snap.Status = "waiting"
			}
			f.mu.Unlock()
		}
	}
}

func formatACPLoginError(ctx context.Context, err error) string {
	if err == nil {
		return ""
	}
	raw := err.Error()
	lower := strings.ToLower(raw)
	if errors.Is(ctx.Err(), context.DeadlineExceeded) || strings.Contains(lower, "timed out") {
		return "登录超时（超过 5 分钟），请重试"
	}
	if strings.Contains(lower, "could not open browser") {
		return fmt.Sprintf("无法自动打开系统浏览器，请使用下方终端命令完成登录（%s）", raw)
	}
	if strings.Contains(lower, "token exchange") {
		return fmt.Sprintf("授权码换取令牌失败，请重试或检查网络代理（%s）", raw)
	}
	return raw
}

func (f *loginFlow) ingestACPChunk(chunk string) {
	cleaned := cleanTerminalChunk(chunk)
	if cleaned == "" {
		return
	}

	f.mu.Lock()
	defer f.mu.Unlock()

	f.rawAccum.WriteString(cleaned)
	full := f.rawAccum.String()
	if len(full) > loginOutputMaxBytes {
		full = full[len(full)-loginOutputMaxBytes:]
	}
	f.snap.Output = strings.TrimSpace(full)

	shimURL, _ := parseAuthURL(full)
	if shimURL != "" {
		f.recordInterceptedAuthURLLocked(shimURL)
	}
}

func (f *loginFlow) ingestACPNotification(method string, params json.RawMessage) bool {
	if len(params) == 0 || !strings.Contains(strings.ToLower(method), "auth") {
		return false
	}
	var payload struct {
		AuthURL  string `json:"authUrl"`
		AuthURL2 string `json:"auth_url"`
		URL      string `json:"url"`
	}
	if json.Unmarshal(params, &payload) != nil {
		return false
	}
	for _, cand := range []string{payload.AuthURL, payload.AuthURL2, payload.URL} {
		u := strings.TrimSpace(cand)
		if strings.HasPrefix(u, "http://") || strings.HasPrefix(u, "https://") {
			f.recordInterceptedAuthURL(u)
			break
		}
	}
	return false
}
