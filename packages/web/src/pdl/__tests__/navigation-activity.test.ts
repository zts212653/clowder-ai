// @vitest-environment node
import { readFileSync } from 'node:fs';
import { createContext, runInContext } from 'node:vm';
import { expect, it } from 'vitest';

const sources = [
  'library/feedback.js',
  'library/tabs.js',
  'themes/v2/components/v2/v2.js',
  'themes/v2/components/v2/v2c.js',
];

it.each(['default', 'v2'])('renders plugin activity and legacy badges in %s navigation', (theme) => {
  const values = {
    unread: { kind: 'unread', label: 'Scan complete' },
    busy: { kind: 'busy', label: 'Scanning' },
    unknown: { kind: 'future', label: 'Future state' },
    count: 7,
  };
  // Evaluate the shipped renderers, providing the navigation slots and the resolved plugin badge values.
  const context = createContext({
    PDL_SLOTS: { 'nav.cafe': { display: 'row' }, 'rail.top': { display: 'icon' } },
    BADGES: Object.fromEntries(Object.entries(values).map(([key, value]) => [key, () => value])),
    pdlEntry: (id: string) => ({ title: 'Activity example', badge: id, icon: 'box' }),
    pdlCur: () => false,
    pdlWhen: () => true,
    pdlNodeHidden: () => false,
    actAttrs: () => '',
    icon: () => '',
    h: String,
    navRow: ({ attrs, label, trail }: { attrs: string; label: string; trail: string }) =>
      '<button' + attrs + '>' + label + trail + '</button>',
    pvDeep: (props: { label: { lit: string } }) => ({ ...props, label: props.label.lit }),
    PDL_COMPONENTS: {},
    PDL_BLOCKS: {},
    PDL_VIEWS: {},
    PV_DRAW: {},
    LIB_CATALOG: {},
    POPUPS: {},
    APP_CLASS: [],
    ENGINE_PARTS: {},
    A: {},
    S: {},
    VM: {},
    TAB_OPS: {},
    RT_CLOSED: [],
    EDGE_DRAG: [],
    document: { addEventListener() {} },
    store: { get: (_key: string, fallback: unknown) => fallback },
    onRender() {},
    onStart() {},
  });
  for (const file of theme === 'v2' ? sources : sources.slice(0, 2)) {
    const filename = 'public/pdl/' + file;
    runInContext(readFileSync(filename, 'utf8'), context, { filename });
  }

  for (const slot of ['nav.cafe', 'rail.top']) {
    const render = (kind: keyof typeof values) =>
      runInContext('pdlItem(' + JSON.stringify(kind) + ', ' + JSON.stringify(slot) + ')', context) as string;
    for (const kind of ['unread', 'busy'] as const) {
      const html = render(kind);
      const label = 'Activity example · ' + values[kind].label;
      expect(html).toContain('data-rail-activity="' + kind + '" aria-hidden="true"');
      expect(html).toContain('aria-label="' + label + '"');
      expect(html).toContain('data-tip="' + label + '"');
      expect(html).not.toContain('[object Object]');
    }
    const unknown = render('unknown');
    expect(unknown).not.toContain('[object Object]');
    expect(unknown).not.toContain('data-rail-activity');
    expect(render('count')).toContain('>7</span>');
  }
});
