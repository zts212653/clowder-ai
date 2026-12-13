import { startPDL, applyAppearance, mountPanels } from './bindings.js';
import { openArtifact, openPanel, closePanel, syncPanelTheme } from './panel.js';
import { bindRoom } from './room.js';
import { projectionGate, projectionReader } from './live.js';
import { bindCouncil } from './council.js';
import { bindHistory } from './archive.js';
import { byId, probeReason, closeMenu, doing, el as element } from './controls.js';
import { bindSetup, withDefaults } from './setup.js';
import { drawNavigation, projectTag, readingPosition, threadSettings } from './navigation.js';
import { openExtensions } from './extensions.js';
import { openMembers } from './members.js';
import { openGrants } from './grants.js';
import { openTrigger } from './popover-panel.js';

const t = key => tc('v2.' + key);
const form = byId('thread-form');
const dialog = byId('thread-dialog');
let model, room, health, setup, reading, providers = [], panels = [];
let gate, council, historyView, inspected = 0, selected = '', checking, connected = false;
const getThread = () => model.thread;
const getProviders = () => providers;
const configure = provider => openExtensions({ api, inspect, getProviders, probe }, provider);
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
  const response = await fetch('/api/' + path, { ...options, signal: AbortSignal.timeout(path === 'extensions' ? 60000 : 15000) });
  const data = await response.json();
  if (!response.ok) throw Object.assign(Error(data.error || t('unavailable')), { status: response.status });
  return data;
}

function showChoices(redraw = true) {
  const ready = providers.some(p => p.available);
  const pending = providers.some(p => p.probing);
  byId('hint').textContent = t(ready || pending ? 'about' : 'intro');
  if (redraw) setup.draw();
  const db = 'SQLite ' + health.sqliteVersion + ' · ' + health.journalMode.toUpperCase();
  byId('health-summary').textContent = db;
  byId('health').replaceChildren(...[
    ['host', 'Node ' + health.node + ' · ABI ' + health.abi],
    ['ledger', db], ['integrity', health.integrity], ['plugins', health.plugins],
    ['client', providers.filter(item => item.available).length + ' / ' + providers.length],
    ['theme', document.documentElement.dataset.pdlTheme], ['projects', model.projects.length],
  ].flatMap(([label, value]) => [element('dt', t(label)), element('dd', value)]));
  byId('issues').replaceChildren(...providers.filter(item => !item.available).map(item =>
    element('li', item.name + ' · ' + (item.probing ? t('loading') : probeReason(item.reason) || t('missing')))));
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
  document.querySelectorAll('[data-zh]').forEach(el => el.textContent = en ? el.dataset.en : el.dataset.zh);
  document.querySelectorAll('[data-zh-placeholder]').forEach(el => {
    el.placeholder = en ? el.dataset.enPlaceholder : el.dataset.zhPlaceholder;
    el.setAttribute('aria-label', el.placeholder);
  });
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
  mountPanels(panels, (panel, trigger) => {
    if (model.thread?.role !== 'owner') return;
    if (panel.placement === 'trigger') return openTrigger(panel, trigger, model.thread.id, room.composer);
    openPanel(model.thread.id, panel, room.composer);
  }, showError);
  room.setCommands(panels);
}

async function inspect(reload = false) {
  const seq = ++inspected;
  clearTimeout(checking);
  const [stats, clients, current] = await Promise.all([api('health'), api('providers'), api('panels')]);
  if (seq !== inspected) return;
  health = stats;
  const next = clients.filter(provider => provider.carrier !== 'mcp');
  const updated = JSON.stringify(next) !== JSON.stringify(providers);
  providers = next;
  if (reload || JSON.stringify(current) !== JSON.stringify(panels)) {
    closeMenu();
    closePanel();
    panels = current;
    showPanels();
    updateAccess();
  }
  showChoices(updated || reload);
  if (updated && model.thread) paint(false);
  if (providers.some(item => item.probing)) checking = setTimeout(() => inspect().catch(showError), 700);
}

async function probe(client = {}) {
  await api('probe', client);
  await inspect();
  const pending = () => providers.some(p => p.probing && (!client.provider || client.provider === p.id));
  const end = Date.now() + 30000;
  while (pending() && Date.now() < end) {
    await new Promise(resolve => setTimeout(resolve, 450));
    await inspect();
  }
  if (pending()) throw Error(S.lang === 'en' ? 'Some checks timed out. Ready clients can still be used.' :
    '部分检测超时，可继续使用已就绪的客户端。');
}

function toggleNav(open) {
  byId('sidebar').toggleAttribute('data-open', open);
  byId('toggle-nav').setAttribute('aria-expanded', String(open));
}

function showNavigation() {
  byId('nav-controls').hidden = !model.projects.length;
  drawNavigation(model, select, t);
}

function updateAccess() {
  const writable = model.thread?.role === 'owner';
  document.querySelectorAll('[data-mount]').forEach(button => {
    button.disabled = !writable;
    button.title = writable ? button.textContent : t(model.thread ? 'readOnly' : 'requiresThread');
  });
  byId('members-open').hidden = !writable && model.thread?.teamActive !== false;
  for (const id of ['new-thread', 'compose', 'grants-open', 'thread-options']) byId(id).hidden = !writable;
  byId('read-only').hidden = writable;
}

function paint(navigation) {
  if (navigation) showNavigation();
  byId('home').hidden = !!model.thread;
  byId('chat').hidden = !model.thread;
  updateAccess();
  council.draw();
  historyView.refresh();
  if (!model.thread) {
    byId('project-title').textContent = '';
    room.clear();
    reading.restore(model);
    return;
  }
  const project = model.projects.find(p => p.id === model.thread.projectId);
  byId('project-title').textContent = projectTag(project, model.projects);
  room.render(withDefaults(model.thread, providers));
  reading.restore(model);
}

function clearProjection() {
  closeMenu();
  closePanel();
  document.querySelectorAll('.sheet[open]').forEach(node => node.close());
  if (dialog.open) dialog.close();
  model = { ...model, projects: [], thread: null, inbox: null };
  room.clear();
  council.draw();
  reading.restore(model);
  byId('projects').replaceChildren();
  byId('project-title').textContent = '';
  byId('chat').hidden = true;
}

const { pull, invalidate } = projectionReader(readProjection);

async function readProjection() {
  const seq = gate.start();
  const path = selected ? 'projection?threadId=' + encodeURIComponent(selected) : 'projection';
  const next = await api(path).catch(error => {
    if (!gate.current(seq)) return;
    if (!selected || ![403, 404].includes(error.status)) throw error;
    clearProjection();
    selected = '';
    showError(Error(t('permission')));
    return api('projection');
  });
  if (!next || !gate.commit(seq, next.cursor)) return;
  const changed = next.thread?.id !== model.thread?.id || next.thread?.role !== model.thread?.role;
  if (changed) {
    closeMenu();
    closePanel();
    document.querySelectorAll('.sheet[open]').forEach(node => node.close());
    if (dialog.open) dialog.close();
  }
  const listChanged = changed || JSON.stringify(model.projects) !== JSON.stringify(next.projects);
  const refreshPanel = !changed && JSON.stringify(model.thread?.members) !== JSON.stringify(next.thread?.members);
  model = next;
  if (selected) storage.setItem('thread', selected);
  else storage.removeItem('thread');
  paint(listChanged);
  if (refreshPanel) syncPanelTheme();
  if (changed) byId(!next.thread ? 'name' : next.thread.role === 'owner' ? 'text' : 'messages').focus();
}

async function select(id) {
  showError();
  toggleNav(false);
  if (id !== selected) {
    reading.record();
    await room.composer.saveBeforeSwitch();
  }
  selected = id;
  return pull().catch(showError);
}

async function command(type, fields) {
  const result = await api('commands', { requestId: crypto.randomUUID(), type, ...fields }).catch(async error => {
    if ([403, 404, 409].includes(error.status)) await pull().catch(showError);
    throw error;
  });
  if (type === 'project.create' || type === 'thread.create') {
    if (dialog.open) dialog.close();
    byId('nav-search').value = '';
    byId('nav-view').value = 'all';
    await select(result.threadId);
  } else await pull();
  return result;
}

function listen() {
  let events, task;
  const refresh = () => {
    if (task) return;
    task = setTimeout(() => {
      task = undefined;
      if (navigator.onLine) invalidate().catch(showError);
    }, 40);
  };
  function subscribe() {
    events?.close();
    // The ledger cursor belongs to the last complete projection. EventSource
    // also sends Last-Event-ID when it retries a broken TCP connection itself.
    events = new EventSource('/api/events?after=' + model.cursor);
    events.onmessage = event => {
      const { type } = JSON.parse(event.data);
      if (type === 'plugins.changed') return inspect().catch(showError);
      if (!gate.event(type, Number(event.lastEventId))) return;
      if (type === 'projection.reset') clearProjection();
      refresh();
    };
    events.onerror = () => connection(false);
    events.onopen = () => {
      connection(true);
      refresh();
      inspect().catch(showError);
    };
  }
  window.addEventListener('offline', () => {
    events?.close();
    clearTimeout(task);
    task = undefined;
    connection(false);
  });
  window.addEventListener('online', subscribe);
  if (navigator.onLine) subscribe();
}

async function start() {
  const [fallback, initial] = await Promise.all([startPDL(), api('projection')]);
  model = initial;
  gate = projectionGate(model.cursor);
  const services = { getModel: () => model, command, select, showError, api };
  council = bindCouncil(services);
  historyView = bindHistory(services);
  room = bindRoom({ document, storage, command, showError, t: tc, openArtifact, welcome, api, history: historyView });
  setup = bindSetup({ api, storage, getProviders, probe, configure, command, showError, t });
  reading = readingPosition(api, showError);
  relabel(fallback);
  selected = storage.getItem('thread') || (storage.getItem('setup') ? '' : model.projects[0]?.threads[0]?.id || '');
  showNavigation();
  await Promise.all([inspect(true), pull()]);
  byId('loading').hidden = true;
  byId('app').hidden = false;
  reading.restore(model);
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
  for (const id of ['setup-settings', 'settings', 'diagnose-settings']) byId(id).onclick = () => configure();
  byId('nav-search').oninput = byId('nav-view').onchange = showNavigation;
  byId('members-open').onclick = () => openMembers({
    api, command, getThread: () => withDefaults(model.thread, providers), getProviders, configure,
  });
  byId('grants-open').onclick = () => openGrants({ api, getThread });
  byId('thread-options').onclick = () => threadSettings({ model, command, select });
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
  byId('refresh').onclick = () => doing(byId('refresh'), t('loading'), () => probe(), error => {
    if (error) byId('repair-hint').textContent = error.message;
  });
  byId('theme').onmousedown = byId('language').onmousedown = event => event.preventDefault();
  byId('theme').onclick = () => {
    S.tweaks.theme = S.tweaks.theme === 'dark' ? 'light' : 'dark';
    localStorage.setItem('theme', S.tweaks.theme);
    relabel(fallback);
    council.draw();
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
