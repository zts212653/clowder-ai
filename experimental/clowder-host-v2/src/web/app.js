import { startPDL, applyAppearance, mountPanels, pdlButton } from './bindings.js';
import { openArtifact, openPanel, closePanel, syncPanelTheme } from './panel.js';
import { bindRoom } from './room.js';

const byId = id => document.getElementById(id);
const t = key => tc('v2.' + key);
const projectTag = project => project.name + ' · ' + project.id.slice(0, 6);
const form = byId('thread-form');
const dialog = byId('thread-dialog');
let model, room, health, providers = [], panels = [];
let generation = 0, selected = '', checking, connected = false;
const keyFor = name => 'clowder:v2:' + model.userId + ':' + name;
const storage = {
  getItem: key => localStorage.getItem(keyFor(key)),
  setItem: (key, value) => localStorage.setItem(keyFor(key), value),
  removeItem: key => localStorage.removeItem(keyFor(key)),
};

function showError(error) {
  byId('error').textContent = error?.message || '';
  byId('error').hidden = !error;
}

async function api(path, input) {
  const options = input ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(input) } : {};
  const response = await fetch('/api/' + path, { ...options, signal: AbortSignal.timeout(15000) });
  const data = await response.json();
  if (!response.ok) throw Object.assign(Error(data.error || t('unavailable')), { status: response.status });
  return data;
}

function element(tag, label) {
  const el = document.createElement(tag);
  el.textContent = label;
  return el;
}

function showChoices() {
  const list = byId('providers');
  const before = new Map([...list.children].map(row => [row.dataset.id, row]));
  const ready = providers.some(p => p.available);
  const pending = providers.some(p => p.probing);
  byId('hint').textContent = t(ready ? 'about' : pending ? 'loading' : 'intro');
  byId('choices').hidden = !ready;
  list.replaceChildren(...providers.map(item => {
    const previous = before.get(item.id);
    const row = document.createElement('div');
    row.dataset.id = item.id;
    const label = document.createElement('label');
    const check = document.createElement('input');
    check.type = 'checkbox';
    check.disabled = !item.available;
    check.checked = item.available && (previous?.querySelector('input:enabled')?.checked ?? true);
    label.append(check, item.name);
    row.append(label);
    if (item.available) {
      const field = document.createElement('input');
      field.placeholder = item.name;
      field.value = previous?.querySelector('input:not([type=checkbox])')?.value ?? '';
      field.maxLength = 40;
      field.setAttribute('aria-label', item.name + t('userName'));
      row.append(field);
    } else row.append(element('span', item.probing ? t('loading') : item.reason || t('missing')));
    return row;
  }));
  const db = 'SQLite ' + health.sqliteVersion + ' · ' + health.journalMode.toUpperCase();
  byId('health-summary').textContent = db;
  byId('health').replaceChildren(...[
    ['host', 'Node ' + health.node + ' · ABI ' + health.abi],
    ['ledger', db], ['integrity', health.integrity], ['plugins', health.plugins],
    ['client', providers.filter(item => item.available).length + ' / ' + providers.length],
    ['theme', document.documentElement.dataset.pdlTheme], ['projects', model.projects.length],
  ].flatMap(([label, value]) => [element('dt', t(label)), element('dd', value)]));
  byId('issues').replaceChildren(...providers.filter(item => !item.available).map(item =>
    element('li', item.name + ' · ' + (item.probing ? t('loading') : item.reason || t('missing')))));
  byId('repair-hint').textContent = t(ready ? 'healthy' : 'noProvider');
}

function connection(online) {
  connected = online;
  byId('connection').textContent = t(online ? 'online' : 'offline');
  byId('connection').classList.toggle('online', online);
}

function labelButton(el, label, glyph = el.dataset.icon) {
  el.textContent = label;
  if (glyph) el.insertAdjacentHTML('afterbegin', icon(glyph));
}

function relabel(fallback) {
  applyAppearance();
  const en = S.lang === 'en';
  document.querySelectorAll('[data-t]').forEach(el => labelButton(el, tc(el.dataset.t)));
  document.querySelectorAll('[data-aria]').forEach(el => el.setAttribute('aria-label', tc(el.dataset.aria)));
  document.querySelectorAll('[data-placeholder]').forEach(el => el.placeholder = tc(el.dataset.placeholder));
  byId('notice').hidden = !fallback;
  if (fallback) byId('notice').textContent = t('fallback');
  labelButton(byId('language'), en ? '中文' : 'English');
  const dark = S.tweaks.theme === 'dark';
  labelButton(byId('theme'), t(dark ? 'light' : 'dark'), dark ? 'sun' : 'moon');
  syncPanelTheme();
  connection(connected);
}

function welcome(withMembers) {
  const block = PDL_VIEWS['chat.welcome'].blocks.find(b => b.variant === 'hero').blocks.find(b => b.type === 'head');
  const empty = document.createElement('div');
  empty.className = 'empty';
  empty.dataset.view = 'chat.welcome';
  empty.innerHTML = pvBlocks([block], {}, {});
  empty.append(element('p', t(withMembers ? 'chatHint' : 'empty')));
  return empty;
}

function showPanels() {
  mountPanels(panels, panel => {
    if (model.thread?.role === 'owner') openPanel(model.thread.id, panel);
  }, showError);
  room.setCommands(panels);
}

async function inspect(reload = false) {
  clearTimeout(checking);
  const [stats, clients, current] = await Promise.all([api('health'), api('providers'), api('panels')]);
  health = stats;
  providers = clients.filter(provider => provider.carrier !== 'mcp');
  if (reload || JSON.stringify(current) !== JSON.stringify(panels)) {
    closePanel();
    panels = current;
    showPanels();
    updateAccess();
  }
  showChoices();
  if (providers.some(item => item.probing)) checking = setTimeout(() => inspect().catch(showError), 800);
}

function toggleNav(open) {
  byId('sidebar').toggleAttribute('data-open', open);
  byId('toggle-nav').setAttribute('aria-expanded', String(open));
}

function showNavigation() {
  const list = byId('projects');
  if (!model.projects.length) return list.replaceChildren(element('p', t('none')));
  list.replaceChildren(...model.projects.map(project => {
    const section = document.createElement('section');
    const first = project.threads[0];
    const title = pdlButton('', 'folder', () => select(first.id));
    title.dataset.project = project.id;
    title.title = projectTag(project);
    title.append(element('span', project.name), element('small', project.id.slice(0, 6)));
    section.append(title);
    for (const thread of project.threads) {
      const btn = pdlButton('', 'chat', () => select(thread.id));
      btn.dataset.thread = thread.id;
      btn.title = thread.name + ' · ' + thread.id.slice(0, 6);
      btn.append(element('span', thread.name));
      if (thread.role !== 'owner') btn.append(element('small', t('readOnly')));
      if (thread.id === model.thread?.id) btn.setAttribute('aria-current', 'page');
      section.append(btn);
    }
    return section;
  }));
}

function updateAccess() {
  const writable = model.thread?.role === 'owner';
  document.querySelectorAll('[data-mount]').forEach(button => {
    button.disabled = !writable;
    button.title = writable ? button.textContent : t(model.thread ? 'readOnly' : 'requiresThread');
  });
  byId('new-thread').hidden = byId('compose').hidden = !writable;
  byId('read-only').hidden = writable;
}

function paint(navigation) {
  if (navigation) showNavigation();
  byId('home').hidden = !!model.thread;
  byId('chat').hidden = !model.thread;
  updateAccess();
  if (!model.thread) {
    byId('project-title').textContent = '';
    room.clear();
    return;
  }
  const project = model.projects.find(p => p.id === model.thread.projectId);
  byId('project-title').textContent = projectTag(project);
  room.render(model.thread);
}

async function pull() {
  const seq = ++generation;
  const path = selected ? 'projection?threadId=' + encodeURIComponent(selected) : 'projection';
  const next = await api(path).catch(error => {
    if (seq !== generation) return;
    if (!selected || ![403, 404].includes(error.status)) throw error;
    closePanel();
    room.clear();
    byId('projects').replaceChildren();
    byId('project-title').textContent = '';
    byId('chat').hidden = true;
    selected = '';
    showError(Error(t('permission')));
    return api('projection');
  });
  if (seq !== generation) return;
  const changed = next.thread?.id !== model.thread?.id || next.thread?.role !== model.thread?.role;
  if (changed) {
    closePanel();
    if (dialog.open) dialog.close();
  }
  const listChanged = changed || JSON.stringify(model.projects) !== JSON.stringify(next.projects);
  model = next;
  if (selected) storage.setItem('thread', selected);
  else storage.removeItem('thread');
  paint(listChanged);
  if (changed) byId(!next.thread ? 'name' : next.thread.role === 'owner' ? 'text' : 'messages').focus();
}

function select(id) {
  showError();
  toggleNav(false);
  selected = id;
  return pull().catch(showError);
}

async function command(type, fields) {
  const result = await api('commands', { requestId: crypto.randomUUID(), type, ...fields });
  if (type === 'project.create' || type === 'thread.create') {
    if (dialog.open) dialog.close();
    await select(result.threadId);
  } else await pull();
}

function listen() {
  const events = new EventSource('/api/events?after=' + model.cursor);
  let task;
  events.onmessage = event => {
    const { type } = JSON.parse(event.data);
    if (type === 'plugins.changed') return inspect(true).catch(showError);
    if (type !== 'projection.reset' && Number(event.lastEventId) <= model.cursor) return;
    if (!task) task = setTimeout(() => {
      task = undefined;
      pull().catch(showError);
    }, 40);
  };
  events.onerror = () => connection(false);
  events.onopen = () => {
    connection(true);
    pull().catch(showError);
    inspect().catch(showError);
  };
}

async function start() {
  const [fallback, initial] = await Promise.all([startPDL(), api('projection')]);
  model = initial;
  room = bindRoom({ document, storage, command, showError, t: tc, openArtifact, welcome });
  relabel(fallback);
  selected = storage.getItem('thread') || model.projects[0]?.threads[0]?.id || '';
  showNavigation();
  await Promise.all([inspect(true), pull()]);
  byId('loading').hidden = true;
  byId('app').hidden = false;
  byId(!model.thread ? 'name' : model.thread.role === 'owner' ? 'text' : 'messages').focus();
  listen();

  byId('new').onclick = () => {
    select('');
    byId('name').focus();
  };
  byId('toggle-nav').onclick = () => { toggleNav(true); byId('new').focus(); };
  document.addEventListener('keydown', event => {
    if (event.key === 'Escape' && byId('sidebar').hasAttribute('data-open')) {
      toggleNav(false);
      byId('toggle-nav').focus();
    }
  });
  byId('surface').addEventListener('pointerdown', () => toggleNav(false));
  byId('setup').onsubmit = async event => {
    event.preventDefault();
    const name = byId('name').value.trim();
    if (!name) return showError(Error(t('notNamed')));
    const members = [...byId('providers').querySelectorAll(':checked')].map(check => {
      const row = check.closest('[data-id]');
      const provider = providers.find(p => p.id === row.dataset.id);
      const field = row.querySelector('input:not([type=checkbox])');
      return { id: provider.id, name: field.value.trim() || provider.name, provider: provider.id, carrier: provider.carrier };
    });
    showError();
    byId('create').disabled = true;
    await command('project.create', { name, members, threadName: t('thread') }).then(() => { byId('name').value = ''; }, showError);
    byId('create').disabled = false;
  };
  byId('new-thread').onclick = () => {
    byId('thread-name').value = '';
    byId('thread-error').textContent = '';
    dialog.showModal();
  };
  byId('cancel').onclick = () => dialog.close();
  form.onsubmit = async event => {
    event.preventDefault();
    const name = byId('thread-name').value.trim();
    if (!name) return byId('thread-error').textContent = t('notNamed');
    const button = form.querySelector('[data-primary]');
    button.disabled = true;
    await command('thread.create', { projectId: model.thread.projectId, name }).catch(error => {
      byId('thread-error').textContent = error.message;
    });
    button.disabled = false;
  };
  byId('repair').onclick = () => {
    showChoices();
    byId('diagnostics').showModal();
  };
  byId('dismiss').onclick = () => byId('diagnostics').close();
  byId('refresh').onclick = async () => {
    byId('refresh').disabled = true;
    await inspect().catch(error => { byId('repair-hint').textContent = error.message; });
    byId('refresh').disabled = false;
  };
  byId('theme').onmousedown = byId('language').onmousedown = event => event.preventDefault();
  byId('theme').onclick = () => {
    S.tweaks.theme = S.tweaks.theme === 'dark' ? 'light' : 'dark';
    localStorage.setItem('theme', S.tweaks.theme);
    relabel(fallback);
  };
  byId('language').onclick = () => {
    S.lang = S.lang === 'zh' ? 'en' : 'zh';
    localStorage.setItem('language', S.lang);
    relabel(fallback);
    showChoices();
    // Keep the opener element connected while a docked panel changes language.
    document.querySelectorAll('[data-mount]').forEach(button => {
      const item = panels.find(p => p.id === button.dataset.plugin && p.insertId === button.dataset.mount);
      labelButton(button, item.labels?.[S.lang] || item.name, item.placement === 'beside' ? 'panelRight' : 'msg');
    });
    paint(true);
  };
}

start().catch(error => {
  const loading = byId('loading');
  loading.firstChild.textContent = '未能打开工作空间 · ' + error.message + ' ';
  loading.querySelector('a').hidden = false;
});
