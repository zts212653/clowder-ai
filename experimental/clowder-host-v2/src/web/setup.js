import { byId, probeReason, button, doing, dropdown, effective, el, entry, modal, modelField, nameOf, tr } from './controls.js';

// Selections are keyed by client ID, never by a label, response order or carrier.
export function choices(providers, saved = []) {
  const ids = new Set(providers.map(p => p.id));
  if (ids.size !== providers.length) throw Error(tr('客户端 ID 冲突', 'Duplicate client ID'));
  const prior = new Map(saved.map(row => [row.provider, row]));
  const ordered = [...new Set([...prior.keys(), ...ids])].filter(id => ids.has(id));
  return ordered.map(id => ({ provider: id, checked: true, name: '', ...prior.get(id) }));
}

export function swapChoice(rows, i, j) {
  const a = rows[i], b = rows[j];
  rows[i] = { ...b, name: a.name, checked: a.checked };
  rows[j] = { ...a, name: b.name, checked: b.checked };
}

export function accountsFor(p) {
  const accounts = p.accounts?.length ? p.accounts : [p];
  return accounts.map(a => {
    const selected = accountKey(a) === accountKey(p);
    return {
      ...p, ...a, id: p.id, accountId: a.accountId || p.accountId || '',
      carrier: a.carrier || p.carrier, available: a.available ?? p.available,
      model: selected ? p.model || a.model : a.model,
      defaultModel: selected ? p.defaultModel : a.defaultModel, effort: selected ? p.effort || a.effort : a.effort,
    };
  });
}

export const accountKey = account => JSON.stringify([account.carrier, account.accountId || '']);

export function chooseProfile(p, prev) {
  const accounts = accountsFor(p);
  const preferred = a => a.carrier === p.carrier && (a.accountId || '') === (p.accountId || '');
  return accounts.find(a => accountKey(a) === accountKey(prev)) ||
    accounts.find(a => preferred(a) && a.available) || accounts.find(a => a.available) || accounts[0];
}

export function accountSelect(provider, account, changed) {
  const accounts = accountsFor(provider);
  const rows = accounts.map(a => [accountKey(a),
    [a.carrier, a.label, a.accountId].filter(Boolean).join(' · '), !a.available]);
  const picker = dropdown(tr('载体和账号', 'Carrier and account'), rows, accountKey(account));
  picker.name = 'accountId';
  picker.onchange = () => changed(accounts.find(a => accountKey(a) === picker.value));
  return picker;
}

export function withDefaults(thread, providers) {
  if (!thread || thread.role !== 'owner') return thread;
  const merge = member => {
    const provider = providers.find(item => item.id === member.provider);
    const match = provider && accountsFor(provider).find(a =>
      (member.carrier === 'auto' || a.carrier === member.carrier) && (a.accountId || 'native') === member.accountId);
    if (!match) return member;
    // A resolved empty default is distinct from a raw member awaiting account resolution.
    return { ...member, model: member.model || match.model || match.defaultModel || '', effort: member.effort || match.effort || '' };
  };
  return { ...thread, members: thread.members.map(merge), roster: thread.roster?.map(merge) };
}

export function seat(client, row) {
  const account = chooseProfile(client, row);
  return {
    id: client.id, provider: client.id, carrier: account.carrier, accountId: account.accountId || undefined,
    name: row.name.trim() || nameOf(client), kind: row.kind || nameOf(client),
    model: row.model || undefined, effort: row.effort || undefined,
  };
}

export function bindSetup({ api, storage, getProviders, probe, configure, command, showError, t }) {
  const form = byId('setup');
  const name = byId('name');
  const root = byId('providers');
  const submit = byId('create');
  let draft = JSON.parse(storage.getItem('setup') || '{}');
  name.value = draft.name || '';
  const save = () => {
    draft.name = name.value;
    draft.requestId = crypto.randomUUID();
    storage.setItem('setup', JSON.stringify(draft));
  };
  name.oninput = save;
  const start = byId('probe');
  start.onclick = () => doing(start, t('loading'), () => probe(), showError);
  byId('demo').onclick = demo;

  function draw() {
    const providers = getProviders();
    const ready = providers.filter(p => p.available);
    byId('probe-summary').textContent = tr('已就绪 ', 'Ready ') + ready.length + ' / ' + providers.length;
    byId('choices').hidden = !providers.length;
    // Keep saved choices for clients that have not finished registering at boot.
    if (!providers.length) {
      root.replaceChildren();
      return;
    }
    const before = draft.rows || [];
    const rows = choices(providers, before);
    draft.rows = [...rows, ...before.filter(s => !rows.some(r => r.provider === s.provider))];
    const duplicates = new Set(providers.filter(p => providers.some(other =>
      other.id !== p.id && nameOf(other) === nameOf(p))).map(p => p.id));
    const title = p => nameOf(p) + (duplicates.has(p.id) ? ' · ' + p.id : '');
    root.replaceChildren(...rows.map((row, i) => {
      const p = providers.find(item => item.id === row.provider);
      const account = chooseProfile(p, row);
      const card = el('div', null, 'client');
      Object.assign(card.dataset, { id: p.id, provider: p.id, status: p.status || '', plugin: p.pluginId || '' });
      const check = Object.assign(el('input'), {
        type: 'checkbox', value: p.id, disabled: !p.available || !account.available,
        checked: !!(p.available && account.available && row.checked),
      });
      check.setAttribute('aria-label', tr('邀请 ', 'Invite ') + title(p));
      check.onchange = () => { row.checked = check.checked; save(); };
      const select = dropdown(tr('客户端 ', 'Client ') + (i + 1),
        providers.map(candidate => [candidate.id, title(candidate), !candidate.available]), p.id);
      select.name = 'provider';
      select.disabled = !p.available;
      select.onchange = () => {
        const j = rows.findIndex(r => r.provider === select.value);
        if (j === i || j === -1) return;
        swapChoice(draft.rows, i, j);
        save();
        draw();
        root.children[i].querySelector('select').focus();
      };
      card.append(check, select);
      if (!p.available) {
        const detail = el('span', p.probing ? t('loading') : probeReason(p.reason) || t('missing'), 'probe-reason');
        detail.title = detail.textContent;
        card.append(detail);
        if (!p.probing) {
          const cta = button(tr('去配置', 'Configure'), () => configure(p));
          cta.dataset.pluginId = p.pluginId || '';
          card.append(cta);
        }
        return card;
      }
      const nickname = entry('name', row.name, 40);
      nickname.placeholder = nameOf(p);
      nickname.setAttribute('aria-label', nameOf(p) + t('userName'));
      nickname.oninput = () => { row.name = nickname.value; save(); };
      const subtitle = el('small', null, 'effective');
      const assign = data => {
        Object.assign(row, data);
        save();
        summary();
      };
      const picker = accountSelect(p, account, next => {
        assign({ carrier: next.carrier, accountId: next.accountId, model: '', effort: '' });
        draw();
      });
      const summary = () => {
        subtitle.textContent = effective({ ...account, model: row.model || account.model, effort: row.effort || account.effort });
        subtitle.title = subtitle.textContent;
      };
      summary();
      const config = el('details');
      const toggle = el('summary', tr('账号', 'Account'));
      config.append(toggle, picker);
      const editor = modelField({ ...account, model: row.model || account.model, effort: row.effort || account.effort }, api, assign);
      card.append(nickname, editor.wrap, config, subtitle);
      return card;
    }));
  }

  form.onsubmit = event => {
    event.preventDefault();
    if (submit.disabled) return;
    if (!name.value.trim()) return showError(Error(t('notNamed')));
    const members = [...root.querySelectorAll('input[type=checkbox]:checked')].map(check => {
      const client = getProviders().find(p => p.id === check.value);
      return seat(client, draft.rows.find(row => row.provider === client.id));
    });
    if (!draft.requestId || draft.name !== name.value) save();
    doing(submit, tr('创建中…', 'Creating…'), async () => {
      await command('project.create', {
        name: name.value.trim(), members, threadName: t('thread'), requestId: draft.requestId,
      });
      name.value = '';
      storage.removeItem('setup');
      draft = {};
      draw();
    }, showError);
  };
  return { draw };
}

function demo() {
  const { dialog, content } = modal('demo-dialog', tr('多 Agent 协作演示', 'Multi-agent collaboration demo'));
  const frames = [
    [tr('我', 'You'), tr('@all 周末去哪里散步？', '@all Where should we walk this weekend?')],
    [tr('团子', 'Mochi'), tr('河畔公园的林荫道吧，午后也很凉快。', 'The riverside park has a shady path even in the afternoon.')],
    [tr('小麦', 'Wheat'), tr('公园东门有地铁站，可以从那里出发，再沿河往西。', 'Meet at the east gate metro stop and walk west along the river.')],
  ];
  const stage = el('div');
  stage.id = 'demo-stage';
  stage.setAttribute('aria-live', 'polite');
  let timer;
  const play = () => {
    clearTimeout(timer);
    stage.replaceChildren();
    const step = i => {
      const row = el('article');
      row.append(el('strong', frames[i][0]), el('p', frames[i][1]));
      stage.dataset.step = String(i);
      stage.append(row);
      if (i + 1 < frames.length) timer = setTimeout(() => step(i + 1), 1800);
    };
    step(0);
  };
  const replay = button(tr('重新观看', 'Replay'), play);
  replay.id = 'replay';
  content.append(el('p', tr('示例预览，不会发送消息或创建项目。', 'Example only. No messages or projects are created.')), stage, replay);
  dialog.addEventListener('close', () => clearTimeout(timer));
  play();
}
