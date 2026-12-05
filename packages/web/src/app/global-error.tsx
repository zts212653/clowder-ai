'use client';

import { useEffect } from 'react';

export default function GlobalError({ error }: { error: Error & { digest?: string } }) {
  useEffect(() => {
    console.error(`[clowder:renderer-fatal] ${error.stack ?? error.message}`);
  }, [error]);

  return (
    <html lang="zh-CN">
      <body style={{ colorScheme: 'light dark', fontFamily: 'system-ui, sans-serif' }}>
        <main role="alert" style={{ maxWidth: 460, margin: '18vh auto', padding: 24 }}>
          <h1>Clowder AI 界面加载失败</h1>
          <p>你可以重新加载当前界面，也可以返回首页。</p>
          <button type="button" onClick={() => window.location.reload()}>
            重新加载界面
          </button>{' '}
          <a href="/">返回首页</a>
          {error.digest && <p>错误编号 {error.digest}</p>}
        </main>
      </body>
    </html>
  );
}
