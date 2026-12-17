'use client';

import { useEffect, useRef, useState } from 'react';
import { createBrowserUuid } from '@/utils/browser-uuid';

export default function GlobalError({ error }: { error: Error & { digest?: string } }) {
  const reportedError = useRef<Error>();
  const [reference, setReference] = useState<{ error: Error; id: string }>();
  useEffect(() => {
    if (reportedError.current === error) return;
    reportedError.current = error;
    const id = error.digest || `REACT-${createBrowserUuid()}`;
    console.error(`[clowder:renderer-fatal] ${id} ${error.stack ?? error.message}`);
    setReference({ error, id });
  }, [error]);
  const id = error.digest || (reference?.error === error ? reference.id : undefined);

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
          {id && <p>错误编号 {id}</p>}
        </main>
      </body>
    </html>
  );
}
