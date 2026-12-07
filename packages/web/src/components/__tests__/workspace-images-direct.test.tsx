// @vitest-environment jsdom
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { MarkdownContent } from '@/components/MarkdownContent';

vi.mock('@/utils/api-client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/utils/api-client')>()),
  API_URL: 'http://localhost:3132',
}));

const RAW = '/api/workspace/file/raw?worktreeId=fixture&path=image.png';

describe('workspace images use the authenticated API origin', () => {
  it('loads a chat Markdown image directly from the API', () => {
    const html = renderToStaticMarkup(<MarkdownContent content={`![image](${RAW})`} />);
    expect(html).toContain(`src="http://localhost:3132${RAW.replace('&', '&amp;')}"`);
  });
});
