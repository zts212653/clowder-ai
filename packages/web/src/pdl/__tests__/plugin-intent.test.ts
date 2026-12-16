import { readFileSync } from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { pluginPdlSchema } from '@cat-cafe/shared';
import { describe, expect, it } from 'vitest';

// The Host's neutral intent mechanism: a plugin declares `intents.<name>.open`,
// the Host resolves the enabled declarer by name only, hands it a bounded flat
// prefill object, and the plugin claims that object once. No Host source names
// a plugin id or an intent variant.

const PDL_DIR = path.resolve(process.cwd(), 'public/pdl');

const intentFragment = (ns: string, node: string, popup: string) => ({
  ns,
  intents: { issueReport: { open: { node, as: 'float' } } },
  popups: { [popup]: { at: 'center', focus: true } },
  views: {
    [node]: {
      type: 'frame',
      popup,
      html: { request: 'panel' },
      title: 'Feedback',
    },
  },
  requests: { panel: { path: 'panel' } },
});

function bootEngine() {
  const loadOrder = JSON.parse(readFileSync(path.join(PDL_DIR, 'load-order.json'), 'utf8')) as {
    scripts: string[];
  };
  const sandbox: Record<string, unknown> = {
    window,
    document,
    NodeFilter: window.NodeFilter,
    Element: window.Element,
    HTMLElement: window.HTMLElement,
    Node: window.Node,
    URL,
    localStorage,
    console,
    setTimeout,
    clearTimeout,
    requestAnimationFrame: (cb: FrameRequestCallback) => setTimeout(() => cb(0), 0),
    cancelAnimationFrame: clearTimeout,
    ResizeObserver: window.ResizeObserver,
    MutationObserver: window.MutationObserver,
    getComputedStyle: window.getComputedStyle.bind(window),
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
  };
  sandbox.globalThis = sandbox;
  sandbox.self = sandbox;
  const ctx = vm.createContext(sandbox);
  for (const script of loadOrder.scripts) {
    const full = path.join(PDL_DIR, script);
    vm.runInContext(readFileSync(full, 'utf8'), ctx, { filename: full });
  }
  // The renderers are not under test: count opens instead of painting the shell.
  return {
    ctx,
    run<T>(code: string): T {
      return vm.runInContext(code, ctx) as T;
    },
  };
}

function registerFixtureIntent(
  engine: ReturnType<typeof bootEngine>,
  pluginId: string,
  ns: string,
  node: string,
  popup: string,
) {
  engine.run(
    `pdlRegister(${JSON.stringify(intentFragment(ns, node, popup))}, ${JSON.stringify(pluginId)}, {}, function () {});`,
  );
}

describe('plugin PDL intent declaration', () => {
  it('accepts a neutral intent declaration', () => {
    const parsed = pluginPdlSchema.safeParse({
      ns: 'feedback',
      intents: { issueReport: { open: { node: 'feedback.panel', as: 'float' } } },
    });
    expect(parsed.success).toBe(true);
  });

  it('rejects a declaration without a view to open', () => {
    expect(pluginPdlSchema.safeParse({ intents: { issueReport: {} } }).success).toBe(false);
    expect(pluginPdlSchema.safeParse({ intents: { issueReport: { open: {} } } }).success).toBe(false);
    expect(
      pluginPdlSchema.safeParse({ intents: { issueReport: { open: { node: 'x', as: 'overlay' } } } }).success,
    ).toBe(false);
  });
});

describe('host intent dispatch', () => {
  it('opens the public-variant panel and hands over a bounded prefill once', () => {
    const engine = bootEngine();
    engine.run(
      `S.plug = {}; S.popOn = {}; S.plugins = { 'official.feedback': { installed: true, on: true } }; render = function () { renderCount++; }; pdlIntentAvailable = pdlIntentAvailable; var renderCount = 0;`,
    );
    registerFixtureIntent(engine, 'official.feedback', 'feedback', 'feedback.panel', 'feedback');
    expect(engine.run(`pdlIntentAvailable('issueReport')`)).toBe(true);
    const payload = {
      source: 'auto-diagnostic',
      issueId: 'fi_card',
      threadId: 'thread-1',
      title: '检测到异常 · API 配额超限',
      summary: '额度会用尽。',
      hint: '切换账号后再试。',
      detailsMarkdown: '**错误码**：`quota_exceeded`',
      ignoredObject: { nested: true },
      'bad-key': 'dropped',
      long: 'x'.repeat(5000),
      count: 3,
      urgent: true,
    };
    expect(engine.run(`A.openPluginIntent(${JSON.stringify({ name: 'issueReport', payload })})`)).toBe(true);
    expect(engine.run(`S.popOn['feedback']`)).toBe(true);
    expect(engine.run(`renderCount`)).toBeGreaterThan(0);
    const held = engine.run<Record<string, unknown>>(`S.plug['official.feedback']['intent.issueReport']`);
    expect(held).toMatchObject({
      source: 'auto-diagnostic',
      issueId: 'fi_card',
      threadId: 'thread-1',
      count: 3,
      urgent: true,
    });
    expect(String(held.long)).toHaveLength(4000);
    expect(held.ignoredObject).toBeUndefined();
    expect(held['bad-key']).toBeUndefined();
    expect(engine.run(`pdlIntentClaim('official.feedback', 'issueReport')`)).toEqual(held);
    expect(engine.run(`pdlIntentClaim('official.feedback', 'issueReport')`)).toBeNull();
    expect(engine.run(`S.plug['official.feedback']['intent.issueReport']`)).toBeUndefined();
  });

  it('opens the intern-variant panel when that is the installed declarer', () => {
    const engine = bootEngine();
    engine.run(
      `S.plug = {}; S.popOn = {}; S.plugins = { 'official.feedback-intern': { installed: true, on: true } }; render = function () {};`,
    );
    registerFixtureIntent(
      engine,
      'official.feedback-intern',
      'feedbackIntern',
      'feedbackIntern.panel',
      'feedbackIntern',
    );
    const hit = engine.run<{ plugin: string; node: string } | null>(`pdlIntentDecl('issueReport')`);
    expect(hit).toMatchObject({ plugin: 'official.feedback-intern' });
    expect(
      engine.run(`A.openPluginIntent(${JSON.stringify({ name: 'issueReport', payload: { title: '内网反馈' } })})`),
    ).toBe(true);
    expect(engine.run(`S.popOn['feedbackIntern']`)).toBe(true);
    expect(engine.run(`S.plug['official.feedback-intern']['intent.issueReport'].title`)).toBe('内网反馈');
  });

  it('does nothing, without throwing, when no installed plugin declares the intent', () => {
    const engine = bootEngine();
    engine.run(`S.plug = {}; S.popOn = {}; S.plugins = {}; render = function () {};`);
    expect(engine.run(`pdlIntentAvailable('issueReport')`)).toBe(false);
    expect(engine.run(`A.openPluginIntent({ name: 'issueReport', payload: { issueId: 'fi' } })`)).toBe(false);
    expect(engine.run(`S.popOn`)).toEqual({});
    // A claim from a frame whose plugin never declared the intent is refused.
    expect(engine.run(`pdlIntentClaim('official.feedback', 'issueReport')`)).toBeNull();
  });

  it('ignores a disabled declarer', () => {
    const engine = bootEngine();
    engine.run(
      `S.plug = {}; S.popOn = {}; S.plugins = { 'official.feedback': { installed: true, on: true } }; render = function () {};`,
    );
    registerFixtureIntent(engine, 'official.feedback', 'feedback', 'feedback.panel', 'feedback');
    engine.run(`S.plugins['official.feedback'].on = false;`);
    expect(engine.run(`pdlIntentAvailable('issueReport')`)).toBe(false);
    expect(engine.run(`A.openPluginIntent(${JSON.stringify({ name: 'issueReport', payload: {} })})`)).toBe(false);
  });
});
