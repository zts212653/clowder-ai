import { button, doing, el, entry, popover, tr } from './controls.js';
import { panelSource } from './frame-channel.js';

// Resolve only the declarative bindings validated for a trigger popover.
export function requestFields(spec, row, composer, state) {
  const query = new URLSearchParams();
  for (const [key, ref] of Object.entries(spec.query)) query.set(key, state[ref.slice(6)] ?? '');
  const body = Object.fromEntries(Object.entries(spec.body).map(([key, ref]) =>
    [key, ref === 'host:composer.text' ? composer : row[ref.slice(1)]]));
  return { query, body };
}

export function openTrigger(panel, trigger, threadId, composer) {
  const fly = popover(trigger, trigger, { width: 390, up: true, name: 'plugin-pop' });
  if (!fly) return;
  const root = fly.panel;
  const { view, requests } = panel;
  const blocks = view.blocks[0].blocks;
  const search = blocks.find(item => item.type === 'search');
  const list = blocks.find(item => item.type === 'list');
  const toolbars = blocks.filter(item => item.type === 'toolbar');
  const dictionary = panel.i18n[document.documentElement.lang.startsWith('en') ? 'en' : 'zh'];
  const label = key => dictionary[key?.split('.').at(-1)] || '';
  const state = { page: 1 };
  const field = entry('q', '', 512, 'input');
  field.type = 'search';
  field.placeholder = label(search.placeholder);
  field.id = search.id;
  field.setAttribute('aria-label', field.placeholder);
  const results = el('div', null, 'plugin-results');
  const footer = el('div', null, 'tools');
  const editor = el('div', null, 'inline-editor');
  const status = el('small');
  status.setAttribute('role', 'status');
  root.setAttribute('aria-label', label(view.blocks[0].label));
  root.dataset.plugin = panel.id;
  root.append(field, status, results, editor, footer);
  const fail = error => { status.textContent = error?.message || ''; };
  field.focus();

  async function call(name, row = {}) {
    const op = Object.hasOwn(requests, name) && requests[name];
    if (!op || fly.signal.aborted) throw Error(tr('入口已失效', 'Panel is unavailable'));
    const { query, body } = requestFields(op, row, composer.text(), state);
    const url = panelSource(panel, threadId, op.path) + (query.size ? '&' + query : '');
    const response = await fetch(url, {
      method: op.method, signal: AbortSignal.any([fly.signal, AbortSignal.timeout(15000)]),
      ...(op.method !== 'GET' && { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
    });
    const data = await response.json();
    if (!response.ok) throw Error(data.error || label(view.error));
    return data;
  }

  const action = (text, doIt) => {
    const b = button(text, () => doing(b, '…', doIt, fail));
    return b;
  };

  async function invoke(name, row) {
    const result = await call(name, row);
    if (fly.signal.aborted) return;
    if (result.act === 'insert' && result.args?.into === 'chat-input') {
      composer.insert(result.args.text);
      fly.close();
      return;
    }
    editor.replaceChildren();
    state.page = 1;
    await refresh();
  }

  function edit(name, title, row = {}) {
    const text = entry('text', row.text || '', 100000, 'textarea');
    text.rows = 3;
    text.setAttribute('aria-label', title);
    const save = action(tr('保存', 'Save'), async () => {
      if (!text.value.trim()) throw Error(tr('请输入内容', 'Enter text'));
      await invoke(name, { ...row, text: text.value });
    });
    save.className = 'accent';
    editor.replaceChildren(el('strong', title), text, save, button(tr('取消', 'Cancel'), () => {
      editor.replaceChildren();
      field.focus();
    }));
    text.focus();
  }

  let revision = 0;
  async function refresh() {
    const seq = ++revision;
    status.textContent = label(view.loading);
    const source = list.from.split('.')[1];
    const data = await call(view.sources[source]);
    if (seq !== revision || fly.signal.aborted) return;
    status.textContent = data.items.length ? '' : label(list.empty);
    const editKey = Object.keys(requests).find(name => {
      const op = requests[name];
      const values = Object.values(op.body);
      return op.method === 'POST' && values.includes('@id') && values.includes('@text');
    });
    results.replaceChildren(...data.items.map(row => {
      const line = el('div', null, 'plugin-row');
      const args = list.row.args;
      const item = action(row[list.row.title.text.slice(1)], () => invoke(args.request, row));
      item.title = item.textContent;
      line.append(item);
      if (editKey) {
        const title = dictionary[editKey] || tr('编辑', 'Edit');
        line.append(button(title, () => edit(editKey, title, row)));
      }
      for (const { control } of list.row.cols || []) {
        const id = control.args.request;
        if (requests[id]?.method === 'DELETE') line.append(action(label(control.label), () => invoke(id, row)));
      }
      return line;
    }));
    footer.replaceChildren();
    for (const bar of toolbars) {
      if (bar.when && !data.paged) continue;
      for (const item of bar.items) {
        if (item.when && !composer.text()) continue;
        const text = label(item.label);
        if (item.type === 'text') {
          footer.append(el('small', data.page + ' / ' + data.totalPages));
        } else if (item.act === 'plugSet') {
          const next = data[item.args.v.split('.').at(-1)];
          const b = action(text, () => { state[item.args.k] = next; return refresh(); });
          b.disabled = !!data[item.disabled.split('.').at(-1)];
          footer.append(b);
        } else if (item.act === 'dialog') {
          const dialog = panel.dialogs['dlg.' + item.args.kind];
          footer.append(button(text, () => edit(dialog.okArgs.request, label(dialog.title))));
        } else if (item.act === 'plugin') {
          footer.append(action(text, () => invoke(item.args.request)));
        }
      }
    }
  }
  field.oninput = () => {
    state[search.args.k] = field.value;
    state.page = 1;
    refresh().catch(fail);
  };
  refresh().catch(fail);
}
