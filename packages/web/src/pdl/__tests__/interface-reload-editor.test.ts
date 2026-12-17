// @vitest-environment jsdom
import { afterEach, expect, it } from 'vitest';
import { hasOpenWorkspaceDocumentEditor } from '../interface-reload-editor';

afterEach(() => document.body.replaceChildren());

it('protects a mounted collaborative editor before it loads, including a hidden frame', () => {
  const frame = document.createElement('iframe');
  frame.src = '/workspace-document?worktreeId=one&path=folder%2Foffice+draft.DOCX';
  frame.hidden = true;
  document.body.append(frame);

  expect(hasOpenWorkspaceDocumentEditor(document)).toBe(true);

  frame.remove();
  expect(hasOpenWorkspaceDocumentEditor(document)).toBe(false);
});

it('allows reloading with document previews and unrelated document links', () => {
  document.body.innerHTML = `
    <iframe src="/workspace-document?worktreeId=one&path=deck.pptx"></iframe>
    <iframe src="/workspace-document?worktreeId=one&path=report.pdf"></iframe>
    <iframe src="/other?path=office.docx"></iframe>
    <a href="/workspace-document?path=office.docx">Document</a>
  `;

  expect(hasOpenWorkspaceDocumentEditor(document)).toBe(false);
});
