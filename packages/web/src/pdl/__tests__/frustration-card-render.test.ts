import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { describe, expect, it } from 'vitest';
import { parse as parseYaml } from 'yaml';

// Render the shipped PDL fragments with the shipped engine. The card template is
// shared by every owner card, so this pins both the frustration contract and the
// generic proposal path (a fold for other cards, a direct hint + folded
// diagnostics for frustration).

const PDL_DIR = path.resolve(process.cwd(), 'public/pdl');
const THEME_DIR = path.join(PDL_DIR, 'themes/default');

interface Context {
  pvBlocks: (blocks: unknown, scope: unknown, root: unknown) => string;
  PDL_FRAGS: Record<string, unknown>;
  tc: (...args: unknown[]) => string;
  S: Record<string, unknown>;
}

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
  const ctx = vm.createContext(sandbox) as unknown as Context & Record<string, unknown>;
  for (const script of loadOrder.scripts) {
    const full = path.join(PDL_DIR, script);
    vm.runInContext(readFileSync(full, 'utf8'), ctx, { filename: full });
  }
  for (const lang of ['zh', 'en'] as const) {
    const dir = path.join(THEME_DIR, 'i18n', lang);
    for (const file of readdirSync(dir).filter((name) => name.endsWith('.json'))) {
      (sandbox as Record<string, unknown>).__i18n = JSON.parse(readFileSync(path.join(dir, file), 'utf8'));
      vm.runInContext(`defineI18n(${JSON.stringify(lang)}, __i18n);`, ctx);
    }
  }
  const theme = parseYaml(readFileSync(path.join(THEME_DIR, 'theme.yaml'), 'utf8')) as {
    pdl: Record<string, unknown>;
  };
  const { pdl, ...manifest } = theme;
  (sandbox as Record<string, unknown>).__pdl = pdl;
  (sandbox as Record<string, unknown>).__manifest = manifest;
  vm.runInContext(`S.lang = 'zh'; pdlThemeLoad(__pdl, __manifest);`, ctx);
  return ctx;
}

function render(ctx: Context, expression: string) {
  const host = document.createElement('div');
  host.innerHTML = vm.runInContext(expression, ctx as unknown as Parameters<typeof vm.runInContext>[1]) as string;
  return host;
}

const frustrationCard = {
  ownerKind: 'frustration',
  ownerFrustration: true,
  titleIcon: 'alert',
  titleTone: 'warn',
  tone: 'warn',
  title: '检测到异常 · API 配额超限',
  first: '额度会在下一次窗口重置；想马上继续，可以在 设置 › 账户 里切换到其它账号。',
  directHint: true,
  firstKey: 'm1:owner',
  detailsTitle: '查看上下文（2 条）',
  detailsKey: 'm1:owner:ctx',
  contextCount: 2,
  details: '**错误码**：`quota_exceeded`\n\n**最近对话**\n- 你：怎么没反应？\n- 成员：我再看一下。',
  decisions: [
    { mid: 'm1', v: 'skip', id: '', offerId: '', sourceMessageRevision: '' },
    { mid: 'm1', v: 'false-positive', id: '', offerId: '', sourceMessageRevision: '' },
    { mid: 'm1', v: 'confirm', id: 'frustration-m1', offerId: '', sourceMessageRevision: '' },
  ],
  canConfirm: true,
  confirmLabel: '记录问题',
  noticeText: '',
  result: null,
};

const proposalCard = {
  ownerKind: 'custody',
  title: 'Wants to continue',
  first: 'The first message to this conversation.',
  firstKey: 'm2:owner',
  decisions: [],
  result: null,
};

describe('frustration card PDL fragments', () => {
  it('renders the actionable hint on the first screen and folds the diagnostics behind one left-aligned row', () => {
    const ctx = bootEngine();
    const host = render(
      ctx,
      `(() => {
      const scope = ${JSON.stringify({ kind: 'proposal', mid: 'm1', card: frustrationCard })};
      return pvBlocks(PDL_FRAGS.CARD_FOLD.blocks, scope, scope);
    })()`,
    );
    const text = host.textContent ?? '';
    expect(text).toContain('额度会在下一次窗口重置');
    expect(text).toContain('查看上下文（2 条）');
    expect(text).not.toContain('我注意到刚才可能出了问题');
    // No collapsed "fold" caret for the hint: it is visible immediately.
    expect(host.querySelector('[data-fold="bottom"]')).toBeNull();
    expect(host.querySelector('.fold-tg')).toBeNull();
    // Diagnostics live in a disclosure, not in a second paragraph on the first screen.
    const summary = host.querySelector('.ws-fold-h')?.textContent ?? '';
    expect(summary).toContain('查看上下文（2 条）');
    expect(text).not.toContain('quota_exceeded');
    expect(host.querySelector('.ws-fold')?.getAttribute('data-open')).not.toBe('true');
  });

  it('keeps the generic proposal card fold for non-frustration owners', () => {
    const ctx = bootEngine();
    const host = render(
      ctx,
      `(() => {
      const scope = ${JSON.stringify({ kind: 'proposal', mid: 'm2', card: proposalCard })};
      return pvBlocks(PDL_FRAGS.CARD_FOLD.blocks, scope, scope);
    })()`,
    );
    expect(host.querySelector('.fold')).not.toBeNull();
    expect(host.querySelector('.ws-fold')).toBeNull();
  });

  it('keeps the old folded body for cards persisted before the details meta existed', () => {
    const ctx = bootEngine();
    const legacy = {
      ...frustrationCard,
      directHint: false,
      contextCount: 0,
      details: '',
      detailsTitle: '',
    };
    const host = render(
      ctx,
      `(() => {
      const scope = ${JSON.stringify({ kind: 'proposal', mid: 'm3', card: legacy })};
      return pvBlocks(PDL_FRAGS.CARD_FOLD.blocks, scope, scope);
    })()`,
    );
    expect(host.querySelector('.fold')).not.toBeNull();
    expect(host.querySelector('.ws-fold')).toBeNull();
  });

  it('draws the headline status icon and the short title', () => {
    const ctx = bootEngine();
    const host = render(
      ctx,
      `(() => {
      const scope = ${JSON.stringify({ kind: 'proposal', mid: 'm1', card: frustrationCard })};
      return pvBlocks([PDL_FRAGS.CARD_TITLE], scope, scope);
    })()`,
    );
    const title = host.querySelector('.vw-card-t')?.textContent ?? '';
    expect(title).toContain('检测到异常 · API 配额超限');
    expect(host.querySelector('.vw-card-t .vw-ic')).not.toBeNull();
  });

  it('renders one conventional button bar with no stray add-field "+" and no truncated label', () => {
    const ctx = bootEngine();
    const host = render(
      ctx,
      `(() => {
      const scope = ${JSON.stringify({ kind: 'proposal', mid: 'm1', card: frustrationCard })};
      return pvBlocks(PDL_FRAGS.PROPOSAL_OPERATIONS, scope, scope);
    })()`,
    );
    expect(host.querySelector('.field-add')).toBeNull();
    expect(host.querySelector('[data-add-field]')).toBeNull();
    expect(host.innerHTML).not.toContain('hub.importProject.description');
    const buttons = [...host.querySelectorAll('button')].map((button) => button.textContent?.trim());
    expect(buttons).toContain('记录问题');
    expect(buttons).toContain('忽略');
    expect(buttons).toContain('误报');
    const primary = [...host.querySelectorAll('button')].find((button) => button.textContent?.trim() === '记录问题');
    expect(primary?.hasAttribute('data-primary')).toBe(true);
    // The primary action sits after the spacer; secondary actions stay on the left.
    const toolbar = host.querySelector('.toolbar');
    const order = [...(toolbar?.children ?? [])].map((child) =>
      child.classList.contains('grow') ? 'grow' : child.hasAttribute('data-primary') ? 'primary' : child.className,
    );
    expect(order.indexOf('grow')).toBeGreaterThan(-1);
    expect(order.indexOf('grow')).toBeLessThan(order.indexOf('primary'));
  });
});
