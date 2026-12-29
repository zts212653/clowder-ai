import "@fontsource-variable/noto-sans-mono";
import { StrictMode, Suspense, lazy, useEffect, useState, useSyncExternalStore } from "react";
import { createRoot } from "react-dom/client";
import "./styles/tokens.css";
import "./styles/primitives.css";
import "./styles/layout.css";
import { ResetProgress } from "./components/general/FactoryResetModal";
import { App } from "./App";
import { ErrorBoundary } from "./components/ErrorBoundary";
import "./styles/markdown.css";
import "./styles/hljs.css";
import "./styles/works.css";
import "./styles/staticStatus.css";
import "./styles/mute.css";
import { installGlobalErrorHandlers } from "./lib/clientError";
import { installImeKeyGate } from "./lib/ime";
import { readCachedLocale, syncDocumentLang, tr } from "./lib/i18n";
import { relayClient } from "./lib/relayClient";
import { initFonts } from "./lib/fontPrefs";
import { readCachedUIStyle } from "./lib/uiStyle";

import { desktopBridgeFetch, getDesktopBridgeInfo } from "./lib/desktopBridge";
import { clearResetStorage } from "./lib/factoryReset";
import { onResetAccepted } from "./lib/factoryReset";
import {
  closeIcedAmericanoEasterEgg,
  getIcedAmericanoState,
  subscribeIcedAmericanoState,
} from "./lib/icedAmericanoEasterEgg";

const MobileRelayApp = lazy(() =>
  import("./components/mobile/MobileRelayApp").then((m) => ({ default: m.MobileRelayApp })),
);
const IcedAmericanoEasterEgg = lazy(() =>
  import("./components/IcedAmericanoEasterEgg").then((m) => ({
    default: m.IcedAmericanoEasterEgg,
  })),
);

function IcedAmericanoEasterEggHost() {
  const state = useSyncExternalStore(
    subscribeIcedAmericanoState,
    getIcedAmericanoState,
    getIcedAmericanoState,
  );
  if (!state.open) return null;
  return (
    <Suspense fallback={null}>
      <IcedAmericanoEasterEgg session={state.session} onClose={closeIcedAmericanoEasterEgg} />
    </Suspense>
  );
}

function RootEntry() {
  const [boot, setBoot] = useState<{
    ready: boolean;
    relayShell: boolean;
    pairError?: string;
  }>({ ready: false, relayShell: false });
  const relaySnap = useSyncExternalStore(
    (cb) => relayClient.subscribe(cb),
    () => relayClient.getSnapshot(),
  );

  useEffect(() => {
    let active = true;
    void relayClient
      .bootstrap()
      .then((res) => {
        if (active) setBoot({ ready: true, relayShell: res.relayShell, pairError: res.pairError });
      })
      .catch(() => {
        if (active) setBoot({ ready: true, relayShell: false });
      });
    return () => {
      active = false;
    };
  }, []);

  if (!boot.ready) {
    return null;
  }
  if (boot.relayShell) {
    return (
      <Suspense fallback={null}>
        <MobileRelayApp initialPairError={boot.pairError} />
      </Suspense>
    );
  }
  return <App key={relaySnap.activeHostId || "__local__"} />;
}

async function bootstrap() {
  if (getDesktopBridgeInfo()?.freshReset && ["127.0.0.1", "localhost", "[::1]"].includes(location.hostname)) {
    const res = await desktopBridgeFetch("/system/fresh-reset", { method: "POST" });
    if (!res?.ok || (await res.json()).freshReset !== true) throw new Error("Reset verification failed");
    await clearResetStorage(localStorage, sessionStorage, indexedDB);
  }
  initFonts();
  document.documentElement.dataset.uiStyle = readCachedUIStyle();
  syncDocumentLang(readCachedLocale("local").resolvedLocale);
  installGlobalErrorHandlers();
  installImeKeyGate();
  if (
    import.meta.env.DEV ||
    window.location.search.includes("layout-audit") ||
    window.location.search.includes("stress=long")
  ) {
    void import("./lib/layoutAudit").then((m) => m.initLayoutAudit());
  }
  const root = createRoot(document.getElementById("root")!);
  onResetAccepted((pid, dir, locale) => root.render(<ResetProgress pid={pid} dir={dir} locale={locale} />));
  root.render(
    <StrictMode>
      <ErrorBoundary>
        <RootEntry />
        <IcedAmericanoEasterEggHost />
      </ErrorBoundary>
    </StrictMode>,
  );
}

void bootstrap().catch(error => {
  document.getElementById("root")!.textContent = tr("启动失败，请重新启动应用。", "Startup failed. Please restart the app.") + String(error);
});
