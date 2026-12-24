package main

import (
	_ "embed"
	"encoding/json"
	"fmt"
	"strconv"
	"strings"
)

//go:embed quick_browser_assets/start_page.html
var quickBrowserStartPageTemplate string

//go:embed quick_browser_assets/chrome_bar.html
var quickBrowserChromeBarTemplate string

//go:embed quick_browser_assets/page_helper.js
var quickBrowserPageHelperTemplate string

//go:embed quick_browser_assets/overlay.js
var quickBrowserOverlayTemplate string

func buildQuickBrowserStartPageHTML(nonce string, isMac bool, appear desktopWindowAppearance, includeRail bool) string {
	tokenJSON, _ := json.Marshal(nonce)
	norm := normalizeQuickBrowserAppearance(appear)
	railH, mod := quickBrowserRailMetrics(isMac)
	darkAttr := ""
	if norm.Dark {
		darkAttr = ` data-theme="dark"`
	}
	railTitle := dt("随手看网页", "Quick Browser")
	closeLabel := dt("收起窗口", "Hide window")
	railHTML := ""
	wrapOffset := 0
	if includeRail {
		wrapOffset = railH
		railHTML = fmt.Sprintf(`<header class="rail" id="rail">
  <span class="rail-title">%s</span>
  <button type="button" class="rail-btn" id="close" title="%s (%sW)" aria-label="%s">
    <svg viewBox="0 0 24 24"><path d="M18 6L6 18"/><path d="M6 6l12 12"/></svg>
  </button>
</header>`, railTitle, closeLabel, mod, closeLabel)
	}
	replacer := strings.NewReplacer(
		"{{LANG_ATTR}}", string(currentDesktopLocale()),
		"{{DARK_ATTR}}", darkAttr,
		"{{DOC_TITLE}}", quickBrowserDefaultWindowTitle(),
		"{{SHELL_BG}}", norm.BackgroundColor,
		"{{RAIL_H}}", strconv.Itoa(railH),
		"{{WRAP_OFFSET}}", strconv.Itoa(wrapOffset),
		"{{RAIL_HTML}}", railHTML,
		"{{RAIL_TITLE}}", railTitle,
		"{{START_DESC}}", dt(
			"输入任意网址在右侧并排预览，收起后会自动保留登录态与位置。",
			"Enter any URL to preview side-by-side. Login state and position are preserved when hidden.",
		),
		"{{URL_PLACEHOLDER}}", dt("github.com/... 或 localhost:3000", "github.com/... or localhost:3000"),
		"{{GO_LABEL}}", dt("前往", "Go"),
		"{{HINT_TEXT}}", dt(
			fmt.Sprintf("按 %sL 随时编辑网址 · 按 %sW 收起", mod, mod),
			fmt.Sprintf("Press %sL to edit URL · Press %sW to hide", mod, mod),
		),
		"{{TOKEN_JSON}}", string(tokenJSON),
		"{{IS_MAC}}", strconv.FormatBool(isMac),
	)
	return replacer.Replace(quickBrowserStartPageTemplate)
}

// buildQuickBrowserChromeBarHTML builds the standalone top toolbar (and
// collapsible multi-tab strip) loaded into the independent native chrome
// WKWebView on macOS, physically separated above the webpage WKWebView(s).
func buildQuickBrowserChromeBarHTML(isMac bool, appear desktopWindowAppearance, initialURL string) string {
	norm := normalizeQuickBrowserAppearance(appear)
	railH, mod := quickBrowserRailMetrics(isMac)
	darkAttr := ""
	if norm.Dark {
		darkAttr = ` data-theme="dark"`
	}
	initURLJSON, _ := json.Marshal(strings.TrimSpace(initialURL))
	defaultDispJSON, _ := json.Marshal(dt("随手看网页", "Quick Browser"))
	newTabTitleJSON, _ := json.Marshal(dt("新标签页", "New Tab"))
	closeTabTitleJSON, _ := json.Marshal(dt("关闭标签页", "Close tab"))
	replacer := strings.NewReplacer(
		"{{LANG_ATTR}}", string(currentDesktopLocale()),
		"{{DARK_ATTR}}", darkAttr,
		"{{SHELL_BG}}", norm.BackgroundColor,
		"{{RAIL_H}}", strconv.Itoa(railH),
		"{{MOD}}", mod,
		"{{NEW_TAB_LBL}}", dt("新建标签页", "New tab"),
		"{{BACK_LBL}}", dt("后退", "Back"),
		"{{FWD_LBL}}", dt("前进", "Forward"),
		"{{RELOAD_LBL}}", dt("刷新", "Reload"),
		"{{EDIT_URL_LBL}}", dt("点击编辑网址", "Click to edit URL"),
		"{{URL_INPUT_PH}}", dt("输入网址回车前往…", "Enter URL and press Enter…"),
		"{{COPY_LBL}}", dt("复制当前链接", "Copy current link"),
		"{{CHAT_LBL}}", dt("发回猫咖输入框", "Send to Clowder composer"),
		"{{DETACH_LBL}}", dt("拆成独立窗口", "Detach to standalone window"),
		"{{EXT_LBL}}", dt("在默认浏览器中打开", "Open in default browser"),
		"{{CLOSE_LBL}}", dt("收起窗口", "Hide window"),
		"{{INIT_URL_JSON}}", string(initURLJSON),
		"{{DEFAULT_DISP_JSON}}", string(defaultDispJSON),
		"{{NEW_TAB_TITLE_JSON}}", string(newTabTitleJSON),
		"{{CLOSE_TAB_TITLE_JSON}}", string(closeTabTitleJSON),
	)
	return replacer.Replace(quickBrowserChromeBarTemplate)
}

// buildQuickBrowserPageHelperJS is injected into each inner webpage WKWebView
// when the native split topbar is active: zero injected topbar DOM and zero
// padding-top hacks — only new-tab forwarding (target="_blank" / Cmd+click),
// quiet thin scrollbars, and SPA navigation state sync.
func buildQuickBrowserPageHelperJS(nonce string) string {
	tokenJSON, _ := json.Marshal(nonce)
	return strings.ReplaceAll(quickBrowserPageHelperTemplate, "{{TOKEN_JSON}}", string(tokenJSON))
}

func buildQuickBrowserOverlayJS(nonce string, isMac bool) string {
	tokenJSON, _ := json.Marshal(nonce)
	railH, mod := quickBrowserRailMetrics(isMac)
	modJSON, _ := json.Marshal(mod)
	replacer := strings.NewReplacer(
		"{{TOKEN_JSON}}", string(tokenJSON),
		"{{MOD_JSON}}", string(modJSON),
		"{{IS_MAC}}", strconv.FormatBool(isMac),
		"{{RAIL_H}}", strconv.Itoa(railH),
		"{{BACK_LBL_Q}}", fmt.Sprintf("%q", dt("后退", "Back")),
		"{{FWD_LBL_Q}}", fmt.Sprintf("%q", dt("前进", "Forward")),
		"{{RELOAD_LBL_Q}}", fmt.Sprintf("%q", dt("刷新", "Reload")),
		"{{EDIT_URL_LBL_Q}}", fmt.Sprintf("%q", dt("点击编辑网址", "Click to edit URL")),
		"{{COPY_LBL_Q}}", fmt.Sprintf("%q", dt("复制当前链接", "Copy current link")),
		"{{CHAT_LBL_Q}}", fmt.Sprintf("%q", dt("发回猫咖输入框", "Send to Clowder composer")),
		"{{EXT_LBL_Q}}", fmt.Sprintf("%q", dt("在默认浏览器中打开", "Open in default browser")),
		"{{CLOSE_LBL_Q}}", fmt.Sprintf("%q", dt("收起窗口", "Hide window")),
	)
	return replacer.Replace(quickBrowserOverlayTemplate)
}

func quickBrowserRailMetrics(isMac bool) (int, string) {
	if isMac {
		return quickBrowserMacRailH, "⌘"
	}
	return 36, "Ctrl+"
}
