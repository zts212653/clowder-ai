'use client';

export function PdlReloadButton() {
  return (
    <button
      type="button"
      style={{
        padding: '8px 12px',
        font: 'inherit',
        color: 'inherit',
        background: 'transparent',
        border: '1px solid color-mix(in srgb, currentColor 45%, transparent)',
        borderRadius: 6,
        cursor: 'pointer',
      }}
      onClick={() => window.location.reload()}
    >
      重新加载界面
    </button>
  );
}

export function PdlStartupStatus() {
  return (
    <>
      <style>{`
        .pdl-startup-status { color-scheme: light dark; }
        :root[data-theme=light] .pdl-startup-status { color-scheme: light; }
        :root[data-theme=dark] .pdl-startup-status { color-scheme: dark; }
      `}</style>
      <div
        className="pdl-startup-status"
        style={{
          position: 'fixed',
          inset: 0,
          zIndex: 50,
          display: 'grid',
          placeItems: 'center',
          padding: 24,
          background: 'light-dark(#ffffff, #151517)',
          color: 'light-dark(#0f1115, #f9fafb)',
          font: '14px/1.55 Inter, "Segoe UI", "Noto Sans CJK SC", sans-serif',
        }}
      >
        <div style={{ width: 'min(100%, 300px)' }}>
          <h1 style={{ margin: '0 0 12px', font: '400 28px/1.2 "Source Serif 4", Georgia, serif' }}>正在打开工作区</h1>
          <output>正在加载会话界面…</output>
          <div style={{ marginTop: 16 }}>
            <PdlReloadButton />
          </div>
        </div>
      </div>
    </>
  );
}

export function PdlStartupFailure({ errorId }: { errorId: string }) {
  return (
    <>
      <style>{`
        .pdl-startup-status { color-scheme: light dark; }
        :root[data-theme=light] .pdl-startup-status { color-scheme: light; }
        :root[data-theme=dark] .pdl-startup-status { color-scheme: dark; }
      `}</style>
      <main
        className="pdl-startup-status"
        style={{
          position: 'fixed',
          inset: 0,
          zIndex: 50,
          display: 'grid',
          placeItems: 'center',
          overflow: 'auto',
          padding: 24,
          background: 'light-dark(#ffffff, #151517)',
          color: 'light-dark(#0f1115, #f9fafb)',
          font: '14px/1.55 Inter, "Segoe UI", "Noto Sans CJK SC", sans-serif',
        }}
      >
        <section
          role="alert"
          aria-labelledby="pdl-startup-heading"
          style={{ width: 'min(100%, 384px)', display: 'grid', gap: 16 }}
        >
          <h1 id="pdl-startup-heading" style={{ margin: 0, fontSize: 20, fontWeight: 600 }}>
            会话界面加载失败
          </h1>
          <p style={{ margin: 0, fontSize: 14, color: 'light-dark(#3c3c3d, #cfd3d6)' }}>重新加载后将回到当前页面。</p>
          <div style={{ justifySelf: 'start' }}>
            <PdlReloadButton />
          </div>
          <p
            style={{
              margin: 0,
              wordBreak: 'break-all',
              fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace',
              fontSize: 12,
              color: 'light-dark(#61666b, #adb2b8)',
            }}
          >
            错误编号 {errorId}
          </p>
        </section>
      </main>
    </>
  );
}
