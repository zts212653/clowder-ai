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
          display: 'grid',
          placeItems: 'center',
          padding: 24,
          background: 'light-dark(#fffbf6, #181715)',
          color: 'light-dark(#141413, #faf9f5)',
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
