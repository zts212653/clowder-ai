package main

import (
	"crypto/rand"
	"errors"
	"fmt"
	"html"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync/atomic"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/localserver"
	"github.com/meow-club/clowder-ai-air/internal/opener"
	"github.com/meow-club/clowder-ai-air/internal/procutil"
	"github.com/meow-club/clowder-ai-air/internal/storage"
	"github.com/wailsapp/wails/v3/pkg/application"
)

const resetEnv = "CLOWDER_FACTORY_RESET_NONCE"

func runResetLaunch(db, value string) (string, error) {
	nonce, pid, retry := strings.Cut(value, ":")
	if !retry {
		return nonce, storage.RunFactoryReset(db, nonce)
	}
	id, err := strconv.Atoi(pid)
	if err != nil || id <= 0 {
		return nonce, storage.ErrUnsafe
	}
	return nonce, storage.RunFactoryResetAfter(db, nonce, id)
}

// Launch directly so Start errors reach the requesting window. Only this
// child inherits the ticket, and it waits for the old PID before deletion.
func scheduleFactoryReset(nonce string) error {
	exe, err := localserver.ResolveExecutablePath()
	if err != nil {
		return err
	}
	cmd := procutil.Command(strings.TrimSuffix(exe, " (deleted)"), os.Args[1:]...)
	cmd.Env = append(os.Environ(), resetEnv+"="+nonce)
	if err := cmd.Start(); err != nil {
		return err
	}
	_ = cmd.Process.Release()
	return nil
}

func (b *desktopBridge) handleFreshReset(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "method not allowed", 405)
		return
	}
	if !b.authorized(r, false) {
		http.Error(w, "unauthorized", 401)
		return
	}
	writeBridgeJSON(w, 200, map[string]bool{"freshReset": b.freshReset.Swap(false)})
}

// This window has no backend or database. Never embed the deletion ticket in HTML.
func showResetFailure(db, nonce string, cause error) {
	dir := filepath.Dir(db)
	token := rand.Text()
	deadline, valid := storage.ResetDeadline(db, nonce)
	canRetry := nonce != "" && valid && !errors.Is(cause, storage.ErrUnsafe)
	expired := dt("重置票据已过期或校验未通过。请退出后重新打开应用，再次确认清理。", "Reset expired or validation failed. Close and reopen the app to confirm a new reset.")
	hint, disabled := expired, "disabled"
	if canRetry {
		disabled = ""
		hint = dt("请关闭占用文件的程序，在确认后两分钟内重试。", "Close programs using these files and retry within two minutes of confirmation.")
	}
	var retry atomic.Bool
	var app *application.App
	app = application.New(application.Options{Name: "Clowder AI", Icon: appIcon, RawMessageHandler: func(win application.Window, msg string, _ *application.OriginInfo) {
		switch msg {
		case token + "open":
			if err := opener.OpenFile(dir); err != nil {
				win.SetTitle(err.Error())
			}
		case token + "exit":
			if !retry.CompareAndSwap(false, true) {
				return
			}
			if _, ok := storage.ResetDeadline(db, nonce); nonce != "" && ok {
				if err := storage.CancelFactoryReset(db); err != nil {
					win.SetTitle(err.Error())
					retry.Store(false)
					return
				}
			}
			app.Quit()
		case token + "retry":
			if !canRetry || !time.Now().Before(deadline) {
				return
			}
			if !retry.CompareAndSwap(false, true) {
				return
			}
			if err := scheduleFactoryReset(nonce + ":" + strconv.Itoa(os.Getpid())); err != nil {
				retry.Store(false)
				win.SetTitle(err.Error())
				return
			}
			app.Quit()
		}
	}})
	page := fmt.Sprintf(`<!doctype html><meta charset="utf-8"><style>body{font:15px/1.6 system-ui;margin:32px;overflow-wrap:anywhere;color-scheme:light dark}h2{color:#c54840}button{font:inherit;padding:6px 12px;margin:4px;border-radius:8px;border:1px solid #8886}code{display:block}.hint{display:grid;margin:1em 0}.hint p{grid-area:1/1;margin:0}.hint p[hidden]{display:block;visibility:hidden}.actions{display:flex;flex-wrap:wrap}button:disabled{background:#8882;color:GrayText;cursor:not-allowed}#retry:enabled{background:#2863ca;color:white}</style>
 <h2>%s</h2><p>%s</p><code>%s</code><div class="hint"><p id="hint">%s</p><p id="expired" hidden>%[9]s</p></div>
 <div class="actions"><button onclick="send('open')">%[5]s</button><button onclick="send('exit')">%s</button><button id="retry" %s onclick="send('retry')">%s</button></div>
 <script>const retry=document.getElementById("retry");if(!retry.disabled)setTimeout(()=>{retry.disabled=true;document.getElementById("hint").hidden=true;document.getElementById("expired").hidden=false},%[10]d);function send(action){const msg='%s'+action;if(window.chrome?.webview)window.chrome.webview.postMessage(msg);else window.webkit.messageHandlers.external.postMessage(msg)}</script>`,
		dt("清理未完成", "Reset incomplete"), html.EscapeString(dir), html.EscapeString(cause.Error()), hint, dt("打开数据目录", "Open data folder"), dt("退出", "Exit"), disabled, dt("重新尝试清理", "Retry reset"), expired, max(0, time.Until(deadline).Milliseconds()), token)
	app.Window.NewWithOptions(application.WebviewWindowOptions{Title: "Clowder AI", Width: 620, Height: 450, HTML: page})
	if err := app.Run(); err != nil {
		fmt.Fprintln(os.Stderr, cause, err)
	}
}
