import { describe, expect, it } from 'vitest';
import { parsePreviewUrl, previewUrlMessage } from '../workspace/preview-url-utils';

describe('parsePreviewUrl', () => {
  it('parses simple localhost:PORT', () => {
    const result = parsePreviewUrl('localhost:5173');
    expect(result.valid).toBe(true);
    expect(result.port).toBe(5173);
    expect(result.path).toBe('/');
  });

  it('parses localhost:PORT/path', () => {
    const result = parsePreviewUrl('localhost:3000/dashboard');
    expect(result.valid).toBe(true);
    expect(result.port).toBe(3000);
    expect(result.path).toBe('/dashboard');
  });

  it('parses http://localhost:PORT/path', () => {
    const result = parsePreviewUrl('http://localhost:8080/app/test');
    expect(result.valid).toBe(true);
    expect(result.port).toBe(8080);
    expect(result.path).toBe('/app/test');
  });

  it('parses 127.0.0.1:PORT', () => {
    const result = parsePreviewUrl('127.0.0.1:4200');
    expect(result.valid).toBe(true);
    expect(result.port).toBe(4200);
  });

  it('rejects non-localhost URL', () => {
    const result = parsePreviewUrl('example.com:3000');
    expect(result.valid).toBe(false);
    expect(result.error).toMatch(/localhost/i);
  });

  it('rejects empty input', () => {
    const result = parsePreviewUrl('');
    expect(result.valid).toBe(false);
  });

  // P1: Detect Clowder AI Hub URL patterns
  it('warns when path contains /thread/ (Hub page URL)', () => {
    const result = parsePreviewUrl('localhost:3203/thread/thread_mmrp2gfn62d90yap');
    expect(result.valid).toBe(true);
    expect(result.warning).toMatch(/Clowder AI Hub/i);
  });

  it('warns when path starts with /api/ (Hub API URL)', () => {
    const result = parsePreviewUrl('localhost:3004/api/threads');
    expect(result.valid).toBe(true);
    expect(result.warning).toMatch(/Clowder AI/i);
  });

  it('warns when path starts with /api/preview (Hub preview endpoint)', () => {
    const result = parsePreviewUrl('http://localhost:3004/api/preview/status');
    expect(result.valid).toBe(true);
    expect(result.warning).toMatch(/Clowder AI/i);
  });

  it('does NOT warn for normal dev server paths', () => {
    const result = parsePreviewUrl('localhost:5173/dashboard');
    expect(result.valid).toBe(true);
    expect(result.warning).toBeUndefined();
  });

  it('does NOT warn for root path', () => {
    const result = parsePreviewUrl('localhost:3000');
    expect(result.valid).toBe(true);
    expect(result.warning).toBeUndefined();
  });

  // Page Preview also opens .html files inside the authorized workspace (Host re-validates every path).
  it('accepts a Windows absolute HTML path inside the workspace as a relative locator', () => {
    const roots = ['G:\\work\\demo'];
    for (const input of [
      'G:\\work\\demo\\docs\\foo.html',
      'G:/work/demo/docs/foo.html',
      'file:///G:/work/demo/docs/foo.html',
    ]) {
      const result = parsePreviewUrl(input, { workspaceRoots: roots });
      expect(result.valid).toBe(true);
      expect(result.filePath).toBe('docs/foo.html');
      expect(result.port).toBeUndefined();
    }
  });

  it('accepts a workspace-relative HTML path', () => {
    expect(parsePreviewUrl('docs/demo.htm').filePath).toBe('docs/demo.htm');
    expect(parsePreviewUrl('./index.html').filePath).toBe('index.html');
  });

  it('rejects an HTML path outside the authorized workspace with the Chinese message', () => {
    const result = parsePreviewUrl('G:\\outside\\demo.html', { workspaceRoots: ['G:\\work'] });
    expect(result.valid).toBe(false);
    expect(result.errorCode).toBe('workspace_file_outside');
    expect(result.error).toBe('仅支持预览当前已授权工作区内的 HTML 文件');
  });

  it('rejects non-HTML files and explains the HTML requirement', () => {
    const result = parsePreviewUrl('G:\\work\\demo.txt', { workspaceRoots: ['G:\\work'] });
    expect(result.valid).toBe(false);
    expect(result.errorCode).toBe('unsupported_file');
    expect(result.error).toBe('仅支持预览 `.html` 或 `.htm` 文件');
  });

  it('uses the Chinese invalid-address copy and offers an English variant for other locales', () => {
    expect(parsePreviewUrl('example.com:3000').error).toBe(
      '请输入有效的本地服务地址（如 `localhost:5173`）或当前工作区内的 `.html` 文件路径',
    );
    expect(previewUrlMessage('invalid_url', 'en')).toMatch(/localhost:5173/);
    expect(previewUrlMessage('workspace_file_outside', 'en')).toMatch(/authorized workspace/);
  });
});
