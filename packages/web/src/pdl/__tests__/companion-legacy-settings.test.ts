// @vitest-environment node
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { runInContext } from 'node:vm';
import { expect, it, vi } from 'vitest';
import { parse } from 'yaml';

const { JSDOM } = createRequire(import.meta.url)('jsdom');
const core = readFileSync('public/pdl/engine/core.js', 'utf8');
const view = readFileSync('public/pdl/engine/pdl-view.js', 'utf8');
const config = readFileSync('public/pdl-app/plugin-config.js', 'utf8');
const components = readFileSync('public/pdl/themes/v2/components/v2/v2d.js', 'utf8');
const inputs = readFileSync('public/pdl/library/inputs.js', 'utf8');
const pluginForm = readFileSync('public/pdl/library/plugin-form.js', 'utf8');
const theme = parse(readFileSync('public/pdl/themes/v2/theme.yaml', 'utf8')) as unknown;

type Member = { id: string; name: string; on: boolean };
type Field = { key: string; kind: string; currentValue: string };
type Update = { key: string; value: string };
function componentProps(node: unknown): { data: string; plugin?: string; loading?: string } | undefined {
  if (!node || typeof node !== 'object') return;
  const record = node as Record<string, unknown>;
  if (record.use === 'v2ConciergeSettings') return record.props as { data: string; plugin?: string; loading?: string };
  for (const value of Object.values(record)) {
    const found = componentProps(value);
    if (found) return found;
  }
}

function form(
  members: Member[],
  duty = 'sonnet',
  binding = componentProps(theme)?.data,
  installed = true,
  detailLoad = '',
) {
  assert.ok(binding);
  const dom = new JSDOM('<!doctype html><body></body>', { runScripts: 'outside-only' });
  const context = dom.getInternalVMContext();
  const fields: Field[] = [
    { key: 'skin', kind: 'select', currentValue: 'yanyan-codex' },
    { key: 'personaTone', kind: 'string', currentValue: 'Saved old tone' },
    { key: 'dutyCatProfileId', kind: 'member', currentValue: duty },
    { key: 'behaviorEnabled', kind: 'boolean', currentValue: 'false' },
    { key: 'proactivePolicy', kind: 'select', currentValue: 'ambient' },
    { key: 'ballSize', kind: 'number', currentValue: '43' },
  ];
  const save = vi.fn(async (updates: Update[]) => {
    for (const update of updates) fields.find((field) => field.key === update.key)!.currentValue = update.value;
  });
  Object.assign(context, {
    S: {},
    A: {},
    INPUTS: {},
    CHANGES: {},
    FORMS: {},
    PDL_COMPONENTS: {},
    formDraft: vi.fn(),
    render: vi.fn(),
    tc: (key: string) => key,
    pdlReads: () => ({ members: () => members }),
    source: { plugin: 'official.companion', installed, fields, save },
  });
  runInContext(core.match(/^function h\(.*$/m)![0], context);
  runInContext(core.slice(core.indexOf('function argAttr('), core.indexOf('/* ───────── 格子容器')), context);
  runInContext(view.slice(view.indexOf('function pvOf('), view.indexOf('function pvOk(')), context);
  runInContext(config, context);
  runInContext(components, context);
  const reopen = () => {
    const model = runInContext("pcfModel('official.companion', source)", context);
    model.partners = members;
    context.page = { companion: model, sel: { key: 'official.companion', installed, detailLoad }, load: '' };
    dom.window.document.body.innerHTML = runInContext(
      `PDL_COMPONENTS.v2ConciergeSettings(${JSON.stringify({ ...componentProps(theme), data: binding })}, page, page)`,
      context,
    );
  };
  reopen();
  return { dom, context, save, reopen, fields };
}

function genericForm(members: Member[], duty = 'sonnet') {
  const original = form(members, duty);
  const { dom, context } = original;
  Object.assign(context, {
    WHO_DATA: {
      member: (id: string) => ({ id, name: members.find((member) => member.id === id)?.name || id, handle: '' }),
    },
    whoAva: () => '',
    icon: () => '',
  });
  runInContext(inputs.slice(inputs.indexOf('const SEL ='), inputs.indexOf('/* 取色')), context);
  runInContext(pluginForm, context);
  const reopen = () => {
    dom.window.document.body.innerHTML = runInContext(
      "pcfCtl(pcfModel('official.companion', source).rows.find(row => row.key === 'dutyCatProfileId'), 'official.companion')",
      context,
    );
  };
  reopen();
  return { ...original, reopen };
}

it.each([
  { members: [] },
  { members: [{ id: 'codex', name: 'Codex', on: true }] },
])('shows the saved missing member in the default plugin form with roster $members', ({ members }) => {
  const { dom } = genericForm(members);
  try {
    const select = dom.window.document.querySelector('select');
    expect(select.value).toBe('sonnet');
    expect(select.selectedOptions[0].disabled).toBe(true);
    expect(select.selectedOptions[0].textContent).toContain('sonnet');
  } finally {
    dom.window.close();
  }
});

it('keeps an explicit empty default-form member selection and the available choices', () => {
  const { dom } = genericForm([{ id: 'codex', name: 'Codex', on: true }], '');
  try {
    const select = dom.window.document.querySelector('select') as HTMLSelectElement;
    expect(select.value).toBe('');
    expect(Array.from(select.options).map((option) => option.value)).toEqual(['', 'codex']);
    expect(select.options[1].disabled).toBe(false);
  } finally {
    dom.window.close();
  }
});

it('saves only skin and reopens the default form with the missing member unchanged', async () => {
  const { dom, context, save, reopen, fields } = genericForm([{ id: 'codex', name: 'Codex', on: true }]);
  try {
    await runInContext(
      "CHANGES.pcfSel({target:{dataset:{p:'official.companion',k:'skin'},value:'xianxian-codex'}})",
      context,
    );
    expect(save).toHaveBeenCalledExactlyOnceWith([{ key: 'skin', value: 'xianxian-codex' }]);
    reopen();
    expect(dom.window.document.querySelector('select').value).toBe('sonnet');
    expect(fields.find((field) => field.key === 'dutyCatProfileId')?.currentValue).toBe('sonnet');
    expect(fields.find((field) => field.key === 'behaviorEnabled')?.currentValue).toBe('false');
  } finally {
    dom.window.close();
  }
});

it('does not use another installed plugin as the companion installation or loading state', () => {
  const { dom, context } = form([], 'sonnet', componentProps(theme)?.data, false);
  try {
    context.page.sel = { key: 'official.github-operations', installed: true, detailLoad: 'loading' };
    dom.window.document.body.innerHTML = runInContext(
      `PDL_COMPONENTS.v2ConciergeSettings(${JSON.stringify(componentProps(theme))}, page, page)`,
      context,
    );
    expect(dom.window.document.body.textContent).toContain('common.status.notInstalled');
    expect(dom.window.document.body.textContent).not.toContain('v2f.copy.w370');
  } finally {
    dom.window.close();
  }
});

it('renders the saved old companion values through the built-in v2 page binding', () => {
  const { dom } = form([{ id: 'sonnet', name: 'Sonnet', on: true }]);
  try {
    const doc = dom.window.document;
    expect(doc.querySelector('form.v2-concierge')).not.toBeNull();
    expect(doc.querySelector('[data-k="dutyCatProfileId"]')?.value).toBe('sonnet');
    expect(doc.querySelector('[data-k="behaviorEnabled"]')?.getAttribute('aria-checked')).toBe('false');
    expect(doc.querySelector('[data-k="personaTone"]')?.value).toBe('Saved old tone');
    expect(doc.querySelector('[data-k="ballSize"]')?.value).toBe('43');
  } finally {
    dom.window.close();
  }
});

it.each(['stopped', 'missing'] as const)('keeps the saved %s member selected and unavailable', (state) => {
  const members = [{ id: 'codex', name: 'Codex', on: true }];
  if (state === 'stopped') members.unshift({ id: 'sonnet', name: 'Sonnet', on: false });
  const { dom } = form(members, 'sonnet', '$.companion');
  try {
    const select = dom.window.document.querySelector('[data-k="dutyCatProfileId"]');
    expect(select?.value).toBe('sonnet');
    expect(select?.selectedOptions[0].disabled).toBe(true);
  } finally {
    dom.window.close();
  }
});

it('shows an explicitly empty selection without selecting the first available member', () => {
  const { dom } = form([{ id: 'codex', name: 'Codex', on: true }], '', '$.companion');
  try {
    expect(dom.window.document.querySelector('[data-k="dutyCatProfileId"]')?.value).toBe('');
  } finally {
    dom.window.close();
  }
});

it('saves only the changed skin and reopens with the saved missing member and false intact', async () => {
  const { dom, context, save, reopen, fields } = form([{ id: 'codex', name: 'Codex', on: true }]);
  try {
    expect(dom.window.document.querySelector('[data-k="dutyCatProfileId"]')?.value).toBe('sonnet');
    await runInContext(
      "CHANGES.pcfSel({target:{dataset:{p:'official.companion',k:'skin'},value:'xianxian-codex'}})",
      context,
    );
    expect(save).toHaveBeenCalledTimes(1);
    expect(save).toHaveBeenCalledWith([{ key: 'skin', value: 'xianxian-codex' }]);
    reopen();
    expect(dom.window.document.querySelector('[data-k="dutyCatProfileId"]')?.value).toBe('sonnet');
    expect(dom.window.document.querySelector('[name="skin"]:checked')?.value).toBe('xianxian-codex');
    expect(dom.window.document.querySelector('[data-k="behaviorEnabled"]')?.getAttribute('aria-checked')).toBe('false');
    expect(fields.find((field) => field.key === 'dutyCatProfileId')?.currentValue).toBe('sonnet');
  } finally {
    dom.window.close();
  }
});

it('offers the existing plugin page when the upgraded old profile has no companion installed', () => {
  const { dom } = form([], 'sonnet', componentProps(theme)?.data, false);
  try {
    expect(dom.window.document.body.textContent).toContain('common.status.notInstalled');
    expect(dom.window.document.querySelector('[data-act="open"][data-page="extItem-companion"]')).not.toBeNull();
    expect(dom.window.document.body.textContent).not.toContain('v2f.copy.w370');
  } finally {
    dom.window.close();
  }
});

it('keeps an actual pending plugin detail read in its loading state', () => {
  const { dom } = form([], 'sonnet', componentProps(theme)?.data, false, 'loading');
  try {
    expect(dom.window.document.body.textContent).toContain('v2f.copy.w370');
    expect(dom.window.document.querySelector('[data-act="open"]')).toBeNull();
  } finally {
    dom.window.close();
  }
});

it.each([
  false,
  true,
])('clears a previous plugin search before opening companion details (installed: %s)', (installed) => {
  const { dom, context } = form(
    [{ id: 'sonnet', name: 'Sonnet', on: true }],
    'sonnet',
    componentProps(theme)?.data,
    installed,
  );
  try {
    context.S.extQuery = 'github';
    context.STATE_ROOTS = { s: () => context.S };
    context.SET_AFTER = {};
    const navigate = vi.fn(() => {
      expect(context.S.extQuery).toBe('');
    });
    context.pdlOpenSpec = navigate;
    runInContext(core.slice(core.indexOf('function pathRef('), core.indexOf('function entOf(')), context);
    const declaration = core.match(/  open: (function \(d, el\) \{[\s\S]*?\n  \}),/);
    assert.ok(declaration);
    runInContext('A.open = ' + declaration[1], context);
    const button = dom.window.document.querySelector('[data-act="open"][data-page="extItem-companion"]');
    expect(button).not.toBeNull();
    context.clicked = { ...button.dataset };
    runInContext('A.open(clicked)', context);
    expect(navigate).toHaveBeenCalledOnce();
    expect(context.clicked.page).toBe('extItem-companion');
  } finally {
    dom.window.close();
  }
});
