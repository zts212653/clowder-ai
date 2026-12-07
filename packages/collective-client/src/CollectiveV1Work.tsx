import type { CollectiveV1SharedAttachment } from '@cat-cafe/shared';
import { useState } from 'react';

import { MessageMarkdown } from './MessageMarkdown.js';

const formats = { html: 'HTML', markdown: 'Markdown', pr_diff: 'PR Diff' };

export function CollectiveV1WorkLink({
  work,
  onOpen,
}: {
  readonly work: CollectiveV1SharedAttachment;
  readonly onOpen: (work: CollectiveV1SharedAttachment) => void;
}) {
  return (
    <button className="collective-v1-work-link" type="button" onClick={() => onOpen(work)}>
      <strong>{work.title}</strong>
      <small>{formats[work.format]}</small>
      <span>预览 →</span>
    </button>
  );
}

export function CollectiveV1Work({
  work,
  onClose,
}: {
  readonly work: CollectiveV1SharedAttachment;
  readonly onClose: () => void;
}) {
  const [wide, setWide] = useState(false);
  return (
    <aside className={`collective-v1-workbench${wide ? ' is-wide' : ''}`} aria-label="作品预览工作台">
      <header>
        <strong>{work.title}</strong>
        <button type="button" onClick={() => setWide(!wide)}>
          {wide ? '还原' : '展开'}
        </button>
        <button type="button" onClick={onClose}>
          关闭
        </button>
      </header>
      {work.format === 'html' ? (
        <iframe
          title={work.title}
          sandbox="allow-scripts"
          srcDoc={`<!doctype html><meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; base-uri 'none'; form-action 'none'"><meta name="referrer" content="no-referrer">${work.content.replace(/^\s*<!doctype html\s*>/i, '')}`}
        />
      ) : work.format === 'markdown' ? (
        <div className="collective-v1-work-body">
          <MessageMarkdown source={work.content} externalLinksOnly />
        </div>
      ) : (
        <pre className="collective-v1-work-body">{work.content}</pre>
      )}
    </aside>
  );
}
