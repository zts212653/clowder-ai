const dot = document.getElementById("dot");
const statusText = document.getElementById("statusText");
const meta = document.getElementById("meta");
const keepBtn = document.getElementById("keepBtn");
const cleanBtn = document.getElementById("cleanBtn");
const reconnectBtn = document.getElementById("reconnectBtn");

function render(s) {
  if (!s) return;
  dot.className = s.connected ? "dot on" : "dot";
  statusText.textContent = s.connected ? "已连接" : "未连接";
  if (s.connected) {
    meta.textContent =
      s.managedCount > 0
        ? `当前托管 ${s.managedCount} 个 Agent 标签页，空闲超时或会话结束会自动关闭。`
        : "已就绪。Agent 打开的页面会归入 Clowder 标签组并自动回收。";
  } else {
    meta.textContent = `未连接到本机猫咖服务（${s.gateway || "127.0.0.1:3030"}）。请确认 clowder 正在运行。`;
  }
  keepBtn.classList.toggle("hidden", !s.activeManaged);
  cleanBtn.disabled = !s.managedCount;
  cleanBtn.textContent = s.managedCount > 0 ? `清空全部 Agent 标签页（${s.managedCount}）` : "清空全部 Agent 标签页";
  reconnectBtn.classList.toggle("hidden", s.connected);
}

function refresh() {
  chrome.runtime.sendMessage({ type: "popup_status" }, render);
}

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
