import { describe, expect, it } from 'vitest';
import { withQuery } from '../request-path';

describe('PDL request path query join', () => {
  it('keeps a path without params exactly as given', () => {
    expect(withQuery('/api/threads')).toBe('/api/threads');
    expect(withQuery('/api/threads', undefined)).toBe('/api/threads');
  });

  it('adds nothing for an empty param set, instead of a trailing question mark', () => {
    // A plugin frame GET with no params used to arrive as "/api/threads?".
    expect(withQuery('/api/threads', {})).toBe('/api/threads');
    expect(withQuery('/api/threads', {}).endsWith('?')).toBe(false);
  });

  it('appends params with a single question mark', () => {
    expect(withQuery('/api/threads', { limit: '10' })).toBe('/api/threads?limit=10');
  });

  it('keeps a query the caller already put in the path, verbatim', () => {
    // The shape the plugin frame bridge sends: path carries its own query.
    const path = '/api/plugins/official.paas-easter-egg/credential/paas-1?threadId=t1';
    expect(withQuery(path)).toBe(path);
    expect(withQuery(path, {})).toBe(path);
    expect(withQuery(path).endsWith('?')).toBe(false);
  });

  it('extends an existing query with & and escapes the extra params', () => {
    expect(withQuery('/api/x?a=1', { b: '2' })).toBe('/api/x?a=1&b=2');
    expect(withQuery('/api/x?a=1', { q: 'a b&c' })).toBe('/api/x?a=1&q=a+b%26c');
  });

  it('does not add a second question mark for a path with an empty query marker', () => {
    expect(withQuery('/api/x?', { b: '2' })).toBe('/api/x?b=2');
  });
});
