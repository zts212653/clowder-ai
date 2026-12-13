export const tr = (zh, en) => globalThis.document?.documentElement?.lang.startsWith('en') ? en : zh;
export const probeReason = reason => reason === 'detect timeout'
  ? tr('检测超时，请重新检测或检查客户端配置', 'Detection timed out. Retry or check client settings.') : reason;
export const byId = id => document.getElementById(id);
export const words = value => [...new Set(value.split(/[，,\n]+/).map(v => v.trim()).filter(Boolean))];
export const format = value => typeof value === 'object' && value != null ? JSON.stringify(value) : String(value ?? '');
export const nameOf = item => item.name || item.label || item.id;
// Some providers report [namespace, model] as a JSON string. Keep this
// presentation-only. Native values remain available in the request and trace.
export function displayModel(value) {
  if (typeof value !== 'string' || !value.trimStart().startsWith('[')) return value;
  try {
    const pair = JSON.parse(value);
    if (Array.isArray(pair) && pair.length === 2 && pair.every(item => typeof item === 'string')) return pair.join(' / ');
  } catch {
    // A plain model identifier may begin with an opening bracket.
  }
  return value;
}

export const modelOf = item => item.model || item.defaultModel || '';
export const effective = item => [
  displayModel(modelOf(item)) || tr('模型未知', 'Unknown model'),
  item.effort || tr('强度未知', 'Unknown effort'),
].join(' · ');
export const identity = member => [
  member.avatar, (member.kind || member.provider) === member.name ? '' : member.kind || member.provider, member.name, effective(member),
].filter(Boolean).join(' · ');

export function quotaSummary(quota) {
  if (quota == null) return tr('客户端未上报额度', 'Quota not reported');
  const value = typeof quota === 'object' ? [
    quota.result, quota.remaining != null && tr('剩余 ', 'Remaining ') + quota.remaining,
    quota.used != null && tr('已用 ', 'Used ') + quota.used,
    quota.limit != null && tr('上限 ', 'Limit ') + quota.limit,
  ].filter(Boolean).join(' · ') : String(quota);
  return value ? tr('额度 · ', 'Quota · ') + value : tr('客户端未上报额度', 'Quota not reported');
}

export function el(tag, text, className) {
  const node = document.createElement(tag);
  if (text != null) node.textContent = text;
  if (className) node.className = className;
  return node;
}

export function button(text, onClick, className) {
  const b = el('button', text, className);
  b.type = 'button';
  b.onclick = onClick;
  return b;
}

export function field(label, input) {
  const row = el('label', null, 'field');
  row.append(el('span', label), input);
  return row;
}

export function entry(name, value = '', maxLength = 64, tag = 'input') {
  return Object.assign(el(tag), { name, value, maxLength, autocomplete: 'off' });
}

export function options(rows, value) {
  return rows.map(([id, label, disabled]) => Object.assign(el('option', label), {
    value: id, selected: id === value, disabled: !!disabled,
  }));
}

export function dropdown(label, rows, value) {
  const choice = el('select');
  choice.setAttribute('aria-label', label);
  choice.append(...options(rows, value));
  return choice;
}

export function check(label, value = false) {
  const item = el('label', null, 'tick');
  item.append(Object.assign(el('input'), { type: 'checkbox', checked: value }), label);
  return item;
}

export function modal(id, title) {
  const d = el('dialog', null, 'sheet');
  d.id = id;
  d.setAttribute('aria-label', title);
  const bar = el('div', null, 'bar');
  bar.append(el('h2', title), button(tr('关闭', 'Close'), () => d.close()));
  const error = el('div', null, 'issue');
  error.setAttribute('role', 'alert');
  const content = el('div', null, 'sheet-body');
  d.append(bar, error, content);
  document.body.append(d);
  d.onclose = () => d.remove();
  d.showModal();
  const fail = e => { error.textContent = e?.message || ''; };
  return { dialog: d, content, fail };
}

// Give feedback only on the action in flight. A late result cannot re-enable
// the replacement control after a re-render.
export async function doing(control, label, fn, fail) {
  if (control.disabled) return;
  fail();
  const restore = [...control.childNodes];
  control.disabled = true;
  control.setAttribute('aria-busy', 'true');
  control.textContent = label;
  try {
    await fn();
  } catch (error) {
    fail(error);
  } finally {
    control.disabled = false;
    control.removeAttribute('aria-busy');
    control.replaceChildren(...restore);
  }
}

let active;
export function closeMenu() {
  active?.close();
}

// Use a top-layer menu so it isn't clipped by a dialog, composer or sidebar.
export function popover(trigger, anchor = trigger, { up, width, name } = {}) {
  const same = active?.trigger === trigger;
  closeMenu();
  if (same) return null;
  const panel = el('div', null, 'flyout ' + (name || ''));
  panel.popover = 'manual';
  const controller = new AbortController();
  const opts = { signal: controller.signal, capture: true };
  const close = () => {
    if (controller.signal.aborted) return;
    controller.abort();
    panel.remove();
    trigger.setAttribute('aria-expanded', 'false');
    active = null;
  };
  const position = () => {
    if (!anchor.isConnected || !anchor.getClientRects().length) return close();
    const rect = anchor.getBoundingClientRect();
    const w = Math.min(width || rect.width, innerWidth - 20);
    const above = up ?? (innerHeight - rect.bottom < Math.min(rect.top, 240));
    Object.assign(panel.style, {
      width: w + 'px', left: Math.max(10, Math.min(rect.left, innerWidth - w - 10)) + 'px',
      maxHeight: Math.max(70, Math.min(420, (above ? rect.top : innerHeight - rect.bottom) - 16)) + 'px',
      top: above ? 'auto' : rect.bottom + 5 + 'px', bottom: above ? innerHeight - rect.top + 5 + 'px' : 'auto',
    });
  };
  active = { trigger, close };
  (anchor.closest('dialog') || document.body).append(panel);
  trigger.setAttribute('aria-expanded', 'true');
  panel.showPopover();
  position();
  const dismiss = event => {
    if (!panel.contains(event.target) && !anchor.contains(event.target) && !trigger.contains(event.target)) close();
  };
  window.addEventListener('resize', position, opts);
  document.addEventListener('scroll', position, opts);
  document.addEventListener('pointerdown', dismiss, opts);
  document.addEventListener('focusin', dismiss, opts);
  document.addEventListener('keydown', event => {
    if (event.key !== 'Escape' || event.isComposing) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    close();
    trigger.focus({ preventScroll: true });
  }, opts);
  anchor.closest('dialog')?.addEventListener('close', close, opts);
  return { panel, close, signal: controller.signal };
}

export function modelField(client, api, change, { inherited } = {}) {
  const wrap = el('div', null, 'model-options');
  const combo = el('div', null, 'model-box');
  let model = inherited ? inherited.override?.model || '' : modelOf(client);
  const input = entry('model', displayModel(model), 128);
  input.title = model;
  input.onfocus = () => { input.value = model; };
  input.onblur = () => { input.value = displayModel(model); };
  const hint = tr('使用默认', 'Use default');
  input.placeholder = inherited ? hint + ' · ' + (displayModel(inherited.model) || '?') : tr('模型', 'Model');
  input.setAttribute('aria-label', tr('模型', 'Model'));
  const toggle = button('⌄', () => open(toggle), 'model-toggle');
  toggle.setAttribute('aria-label', tr('选择模型', 'Choose model'));
  for (const node of [input, toggle]) node.setAttribute('aria-haspopup', 'listbox');
  const effort = dropdown(tr('思考强度', 'Reasoning effort'), [], '');
  effort.name = 'effort';
  // Clients that do not enumerate efforts still accept their native profile value.
  const custom = entry('customEffort', '', 64);
  custom.hidden = true;
  custom.placeholder = tr('输入客户端支持的思考档位', 'Enter a supported effort');
  custom.setAttribute('aria-label', custom.placeholder);
  const status = el('small', null, 'model-status');
  status.setAttribute('role', 'status');
  const quota = el('small', null, 'quota');
  combo.append(input, toggle);
  wrap.append(combo, effort, status, quota);
  if (inherited) wrap.append(custom);
  let models, efforts;
  function populate(data, selected) {
    models = [...new Set([model, modelOf(data), ...data.models || [], ...client.models || []].filter(Boolean))];
    efforts = [...new Set([selected, data.effort, ...data.efforts || [], ...client.efforts || []].filter(value => value && value !== '__manual__'))];
    const empty = inherited ? hint + ' · ' + (inherited.effort || '?') : tr('默认强度', 'Default effort');
    const rows = [['', empty], ...efforts.map(e => [e, e])];
    if (inherited) rows.push(['__manual__', tr('手动输入…', 'Enter manually…')]);
    effort.replaceChildren(...options(rows, selected));
    const remaining = data.quota ?? client.quota;
    quota.textContent = remaining != null ? quotaSummary(remaining) : '';
  }
  populate(client, inherited ? inherited.override?.effort || '' : client.effort || '');
  const value = () => ({ model, effort: custom.hidden ? effort.value : custom.value.trim() });
  input.oninput = () => {
    model = input.title = input.value.trim();
    change(value());
  };
  custom.oninput = () => change(value());
  effort.onchange = () => {
    custom.hidden = effort.value !== '__manual__';
    if (!custom.hidden) custom.focus();
    change(value());
  };
  input.onclick = () => open(input);
  input.onkeydown = event => {
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      if (input.getAttribute('aria-expanded') !== 'true') open(input);
      const list = document.querySelector('.model-list');
      list?.querySelector('button')?.focus();
    }
  };
  let revision = 0;
  async function open(trigger) {
    const fly = popover(trigger, combo, { name: 'model-list' });
    if (!fly) return;
    const { panel, close } = fly;
    panel.setAttribute('role', 'listbox');
    panel.setAttribute('aria-label', tr('可选模型', 'Models'));
    const draw = () => {
      const current = document.activeElement.closest('.model-list button')?.textContent;
      panel.replaceChildren(...['', ...models].map(item => {
        const option = button(displayModel(item) || hint, () => {
          model = input.title = item;
          input.value = displayModel(item);
          change(value());
          close();
          input.focus();
        });
        option.setAttribute('role', 'option');
        option.title = item;
        option.setAttribute('aria-selected', String(model === item));
        return option;
      }));
      if (current) [...panel.children].find(row => row.textContent === current)?.focus();
    };
    draw();
    const seq = ++revision;
    const params = new URLSearchParams({
      provider: client.provider || client.id, carrier: client.carrier || '', accountId: client.accountId || '',
    });
    status.textContent = tr('取模型中…', 'Loading models…');
    wrap.setAttribute('aria-busy', 'true');
    const data = await api('models?' + params).catch(error => ({ error: error.message }));
    if (seq !== revision) return;
    wrap.removeAttribute('aria-busy');
    status.textContent = data.error || '';
    if (data.error) return;
    populate(data, effort.value);
    if (panel.isConnected) draw();
  }
  return { wrap, value };
}
