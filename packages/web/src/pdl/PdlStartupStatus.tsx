'use client';

export function PdlReloadButton() {
  return (
    <button type="button" style={{ padding: '8px 12px', font: 'inherit' }} onClick={() => window.location.reload()}>
      重新加载界面
    </button>
  );
}

export function PdlStartupStatus() {
  return (
    <div
      style={{
        position: 'fixed',
        inset: 0,
        display: 'flex',
        flexDirection: 'column',
        alignItems: 'center',
        justifyContent: 'center',
        gap: 12,
        padding: 24,
        background: 'Canvas',
        color: 'CanvasText',
        colorScheme: 'light dark',
        font: '16px system-ui, sans-serif',
      }}
    >
      <output>正在加载会话界面…</output>
      <PdlReloadButton />
    </div>
  );
}
