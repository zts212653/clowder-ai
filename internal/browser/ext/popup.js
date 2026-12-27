const dot = document.getElementById("dot");
const statusText = document.getElementById("statusText");
const pageTitle = document.getElementById("pageTitle");
const selPreview = document.getElementById("selPreview");
const noteInput = document.getElementById("noteInput");
const captureBtn = document.getElementById("captureBtn");
const feedback = document.getElementById("feedback");
const meta = document.getElementById("meta");
const keepBtn = document.getElementById("keepBtn");
const cleanBtn = document.getElementById("cleanBtn");
const reconnectBtn = document.getElementById("reconnectBtn");

let lastState = null;
let sending = false;

function showFeedback(text, isErr = false) {
  feedback.textContent = text;
  feedback.className = isErr ? "feedback err" : "feedback";
  feedback.classList.toggle("hidden", !text);
}

function updateCaptureButton() {
  const s = lastState;
  const hasNote = Boolean(noteInput.value.trim());
  const capturable = Boolean(s?.activeTab?.capturable);
  const hasSelection = Boolean(s?.activeTab?.selection);
  captureBtn.disabled = sending || !s?.connected || (!capturable && !hasNote);
  if (sending) {
    captureBtn.textContent = "正在收进见闻…";
  } else if (hasSelection) {
    captureBtn.textContent = "将选中段落收进见闻";
  } else if (capturable) {
    captureBtn.textContent = "收进猫咖见闻";
  } else {
    captureBtn.textContent = "记入猫咖见闻";
  }
}

function render(s) {
  if (!s) return;
  lastState = s;
  dot.className = s.connected ? "dot on" : "dot";
  statusText.textContent = s.connected ? "已连接" : "未连接";

  const tab = s.activeTab || {};
  if (tab.capturable && (tab.title || tab.url)) {
    pageTitle.textContent = tab.title || tab.url;
    pageTitle.title = tab.url || tab.title;
    pageTitle.classList.remove("hidden");
  } else {
    pageTitle.classList.add("hidden");
  }

  if (tab.selection) {
    selPreview.textContent = `已选中：「${tab.selection}」`;
    selPreview.classList.remove("hidden");
  } else {
    selPreview.classList.add("hidden");
  }

  if (s.connected) {
    meta.textContent =
      s.managedCount > 0
        ? `当前托管 ${s.managedCount} 个 Agent 标签页，空闲超时或会话结束会自动关闭。`
        : "已就绪 · 右键网页或按 Alt+Shift+C 也可一键收进见闻。";
  } else {
    meta.textContent = `未连接到本机猫咖服务（${s.gateway || "127.0.0.1:3030"}）。请确认 clowder 正在运行。`;
  }
  keepBtn.classList.toggle("hidden", !s.activeManaged);
  cleanBtn.disabled = !s.managedCount;
  cleanBtn.textContent = s.managedCount > 0 ? `清空全部 Agent 标签页（${s.managedCount}）` : "清空全部 Agent 标签页";
  reconnectBtn.classList.toggle("hidden", s.connected);
  updateCaptureButton();
}

function submitCapture() {
  if (captureBtn.disabled || sending) return;
  sending = true;
  showFeedback("");
  updateCaptureButton();
  const { activeTabId, activeTab } = lastState;
  chrome.runtime.sendMessage({
    type: "popup_capture", note: noteInput.value, tabId: activeTabId,
    url: activeTab.url, selection: activeTab.selection,
  }, (res) => {
    sending = false;
    if (chrome.runtime.lastError) {
      showFeedback(chrome.runtime.lastError.message || "发送失败", true);
    } else if (res?.ok) {
      noteInput.value = "";
      showFeedback(res.deduplicated ? "刚才已收进见闻，无需重复。" : "已收进猫咖见闻，稍后在后台消化。");
    } else {
      showFeedback(res?.error || "保存见闻失败，请重试", true);
    }
    updateCaptureButton();
  });
}

function refresh() {
  chrome.runtime.sendMessage({ type: "popup_status" }, render);
}

noteInput.addEventListener("input", updateCaptureButton);
noteInput.addEventListener("keydown", (e) => {
  if (e.key === "Enter" && !e.isComposing) {
    e.preventDefault();
    submitCapture();
  }
});
captureBtn.addEventListener("click", submitCapture);

keepBtn.addEventListener("click", () => {
  chrome.runtime.sendMessage({ type: "popup_keep_active" }, () => refresh());
});

cleanBtn.addEventListener("click", () => {
  chrome.runtime.sendMessage({ type: "popup_clean_all" }, () => refresh());
});

reconnectBtn.addEventListener("click", () => {
  chrome.runtime.sendMessage({ type: "popup_reconnect" }, () => setTimeout(refresh, 400));
});

refresh();
