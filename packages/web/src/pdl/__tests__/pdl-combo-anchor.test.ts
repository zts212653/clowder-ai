// @vitest-environment node
import { readFileSync } from 'node:fs';
import { createContext, runInContext } from 'node:vm';
import { expect, it } from 'vitest';

function boot() {
  const store: Record<string, Record<string, unknown>> = {};
  const listeners: Record<string, (event: unknown) => void> = {};
  let anchored: unknown = null;
  const context = createContext({
    A: {},
    S: {},
    INPUTS: {},
    CHANGES: {},
    COMBO: {},
    KEY_FNS: [],
    PAINT_SYNC: [],
    PDL_COMPONENTS: {},
    ENGINE_PARTS: {},
    LIB_CATALOG: {},
    onRender: () => {},
    treeMatch: () => {},
    CustomEvent,
    h: (value: unknown) => String(value ?? ''),
    menuAnchor: (el: unknown) => {
      anchored = el;
    },
    render: () => {},
    actFn: () => () => {},
    tc: (key: string) => key,
    pvText: (value: unknown) => String(value ?? ''),
    document: {
      getElementById: (id: string) => store[id] ?? null,
      addEventListener: (name: string, fn: (event: unknown) => void) => {
        listeners[name] = fn;
      },
    },
  });
  runInContext(readFileSync('public/pdl/library/inputs.js', 'utf8'), context);
  return { context, store, listeners, anchored: () => anchored };
}

it('anchors the candidate menu to the whole combo box, not the narrow trailing button', () => {
  const { context, store, anchored } = boot();
  store['f-model'] = { value: 'current', dataset: {} };
  const combo = { className: 'combo' };
  const trigger = { closest: (selector: string) => (selector === '.combo' ? combo : null) };
  (context as Record<string, unknown>).trigger = trigger;
  runInContext("A.comboOpen({for:'f-model'}, trigger)", context);
  expect(anchored()).toBe(combo);
});

it('opens the candidates when the input text (not just the arrow) is clicked', () => {
  const { context, store, listeners, anchored } = boot();
  const combo = { className: 'combo' };
  const input = {
    id: 'f-model',
    value: '',
    dataset: {},
    disabled: false,
    readOnly: false,
    closest: (selector: string) =>
      selector === '.combo > :is(input, textarea)' ? input : selector === '.combo' ? combo : null,
  };
  store['f-model'] = input;
  const target = {
    closest: (selector: string) =>
      selector === '.combo > :is(input, textarea)' ? input : selector === '.combo' ? combo : null,
  };
  runInContext("COMBO['f-model'] = [{v:'m', label:'Model'}]", context);
  listeners.click({ target });
  expect(anchored()).toBe(combo);
  const menu = runInContext('S.menu', context) as { sel: string; items: unknown[] };
  expect(menu.sel).toBe('f-model');
  expect(menu.items).toHaveLength(1);
});
