export function PdlStartupStatus() {
  return (
    <div
      role="status"
      style={{
        position: 'fixed',
        inset: 0,
        display: 'grid',
        placeItems: 'center',
        padding: 24,
        background: 'Canvas',
        color: 'CanvasText',
        colorScheme: 'light dark',
        font: '16px system-ui, sans-serif',
      }}
    >
      正在加载会话界面…
    </div>
  );
}
