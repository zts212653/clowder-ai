// The bundled scripts are classic scripts with a shared lexical environment.
// Load them once, in declaration order, then start only the V2-bound data and document phases.
const base = '/pdl/themes/default/';
const localeFiles = ['chat', 'common', 'console-startup', 'library', 'settings', 'workspace'];
const documentKey = 'clowder-proto3:pdl-themes-v1';

async function read(path) {
  const response = await fetch(path);
  if (!response.ok) throw Error(path + ' · ' + response.status);
  return response.json();
}

function loadResource(file, style) {
  return new Promise((resolve, reject) => {
    const node = document.createElement(style ? 'link' : 'script');
    if (style) {
      node.rel = 'stylesheet';
      node.href = '/pdl/' + file;
    } else {
      node.async = false;
      node.src = '/pdl/' + file;
    }
    node.onload = resolve;
    node.onerror = () => reject(Error('PDL · ' + file));
    document.head.insertBefore(node, document.querySelector('link[href="/style.css"]'));
  });
}

// Project the selected document into memory. The engine can normalize its copy,
// but unsupported layouts, missing packages and damaged originals stay on disk.
export function themeChoice(raw) {
  const fallback = { active: 'sys:1', customs: [] };
  if (raw == null) return { doc: fallback };
  const saved = JSON.parse(raw);
  if (saved?.active === 'sys:1') return { doc: fallback };
  if (saved?.active === 'pkg:v2') throw Error('Retired theme reference');
  const custom = saved?.customs?.find(entry => entry?.id === saved.active);
  if (!custom || !custom.name || !custom.base || !custom.full || (custom.theme && custom.theme !== 'default') ||
      !pdlBaseSame(custom.base) || pdlLimitWhy(custom.full) ||
      Object.keys(custom.full).some(key => !['tokens', 'style'].includes(key))) {
    throw Error('Unsupported theme');
  }
  const { tokens = {}, style = {} } = custom.full;
  const plain = value => value && typeof value === 'object' && !Array.isArray(value);
  if (!plain(custom.full) || !plain(tokens) || !plain(style) ||
      Object.keys(style).some(k => !(k in STYLE_DEFAULT) || typeof style[k] !== 'string') ||
      Object.entries(tokens).some(([palette, modes]) => palette !== themeDefault() || !plain(modes) ||
        Object.entries(modes).some(([mode, values]) => !['light', 'dark'].includes(mode) || !plain(values) ||
          Object.entries(values).some(([token, value]) => !TOKENS.includes(token) || !/^#[a-f0-9]{6}$/i.test(value))))) {
    throw Error('Unsupported theme values');
  }
  return { doc: { active: saved.active, customs: [{ ...custom, palette: themeDefault(), skin: 'default' }] } };
}

export async function startPDL() {
  const order = await read('/pdl/load-order.json');
  const all = [...order.styles, ...order.scripts];
  if (new Set(all).size !== all.length || all.some(f => !/^(engine|platform|library)\/(css\/)?[\w-]+\.(css|js)$/.test(f))) {
    throw Error('PDL · load-order.json');
  }
  const [pack, texts] = await Promise.all([
    read('/api/theme/default'),
    Promise.all(['zh', 'en'].flatMap(lang => localeFiles.map(async file =>
      [lang, await read(base + 'i18n/' + lang + '/' + file + '.json')]))),
    Promise.all([...order.styles.map(file => loadResource(file, true)), ...order.scripts.map(file => loadResource(file, false))]),
  ]);
  if (pack.id !== 'default' || pack.pdl.sysThemes[0].id !== 'sys:1' || !pack.pdl.tokens.base['--accent']) {
    throw Error('sys:1 · theme.yaml');
  }
  texts.forEach(([lang, tree]) => defineI18n(lang, tree));
  if (!I18N.home.en?.greeting) defineI18n('en', { home: { greeting: 'What would you like to work on?' } });
  const assets = Object.fromEntries(Object.entries(pack.assets).map(([id, metadata]) => {
    const font = id.startsWith('font.');
    return [id, { ...metadata, type: font ? 'font' : 'image', src: base + 'assets/' + id + (font ? '.woff2' : '.svg') }];
  }));
  for (const [index, lang] of ['zh', 'en'].entries()) {
    defineI18n(lang, { v2: Object.fromEntries(Object.entries(labels).map(([key, pair]) => [key, pair[index]])) });
  }
  for (const id of ['bg.dusk', 'bg.night']) assets[id] = { type: 'image', src: base + 'assets/' + id + '.jpg' };
  S.lang = localStorage.getItem('language') === 'en' ? 'en' : 'zh';
  const mode = localStorage.getItem('theme');
  S.tweaks.theme = mode === 'dark' || (!mode && matchMedia('(prefers-color-scheme: dark)').matches) ? 'dark' : 'light';
  // Bundle-only mode. No plugin scripts or legacy application hooks are evaluated.
  pdlPackApply({ ...pack, assets, i18n: {}, components: {} });
  let fallback = false;
  THEME_DOCS = { read: () => themeChoice(localStorage.getItem(documentKey)).doc };
  try {
    THEMES_HELD = THEME_DOCS.read();
  } catch {
    THEMES_HELD = themeChoice(null).doc;
    fallback = true;
  }
  await pdlStart({ data: START.data, doc: START.doc });
  applyTheme();
  const de = document.documentElement;
  de.dataset.pdlTheme = pdlThemes().active;
  de.dataset.pdlVersion = PDL_THEME.version;
  document.getElementById('logo').src = asset(PDL_SLOTS['rail.mark'].kids[0].asset);
  return fallback;
}

export function applyAppearance() {
  const de = document.documentElement;
  de.lang = S.lang === 'zh' ? 'zh-CN' : 'en';
  applyTheme();
  applyThemeVals();
  pdlThemeRelocalize();
  pdlBaseTake();
  pdlEffectiveSync();
  const hero = (view, title) => view.blocks.flatMap(block => block.blocks || []).find(block => block.title === title);
  const welcome = hero(PDL_VIEWS['cafe.home'], 't:home.greeting');
  if (!welcome) throw Error('sys:1 · cafe.home');
  document.getElementById('greeting').innerHTML = pvBlocks([welcome], {}, {});
}

export function pdlButton(label, iconName, click) {
  const root = { text: label, glyph: iconName };
  const template = document.createElement('template');
  template.innerHTML = pvBlocks([{ type: 'button', label: '$.text', icon: '$.glyph' }], root, root);
  const button = template.content.firstElementChild;
  button.onclick = click;
  return button;
}

// Mount only the validated, text-only insert projection. No plugin action, URL
// or untrusted source reaches the PDL interpreter or the host action dispatcher.
export function mountPanels(panels, open, issue) {
  const slots = [...document.querySelectorAll('[data-slot]')];
  const byRef = new Map();
  const mounts = Map.groupBy(panels, item => item.id);
  for (const id of [...PDL_PLUGINS].reverse()) {
    pdlUnregister(id);
    delete S.plugins[id];
  }
  for (const [id, group] of mounts) {
    const inserts = group.map(item => {
      byRef.set('plugin:' + id + '/' + item.insertId, item);
      return { id: item.insertId, anchor: item.anchor, at: item.at, node: { title: item.name } };
    });
    try {
      S.plugins[id] = { installed: true, on: true };
      pdlRegister({ inserts }, id);
      if (PDL_SLOT_REJECTS[id]?.length || PDL_INSERT_SKIPS[id]?.length) throw Error('PDL · ' + id);
    } catch (error) {
      pdlUnregister(id);
      delete S.plugins[id];
      issue(error);
    }
  }
  slots.forEach(slot => {
    const buttons = PDL_SLOTS[slot.dataset.slot].kids.flatMap(node => {
      const item = byRef.get(node.ins);
      if (!item) return [];
      const label = item.labels?.[S.lang] || item.name;
      const button = pdlButton(label, item.placement === 'beside' ? 'panelRight' : 'msg', event => open(item, event.currentTarget));
      button.dataset.mount = item.insertId;
      button.dataset.anchor = item.anchor;
      button.dataset.plugin = item.id;
      if (item.placement === 'center') button.setAttribute('aria-haspopup', 'dialog');
      return [button];
    });
    slot.replaceChildren(...buttons);
  });
}

const labels = {
  navigation: ["项目与对话", "Projects and conversations"],
  newProject: ["新建项目", "New project"],
  projects: ["项目", "Projects"],
  none: ["还没有项目", "No projects yet"],
  newThread: ["新建对话", "New chat"],
  threadName: ["对话名称", "Chat title"],
  projectName: ["项目名称", "Project name"],
  example: ["例如，春日读书会", "For example, Book club"],
  members: ["邀请 AI 成员（可选）", "Invite AI members (optional)"],
  userName: ["的昵称", " nickname"],
  create: ["创建项目", "Create project"],
  about: ["给项目起个名字，选择成员或先写下笔记。", "Name this project, invite members or start with a note."],
  intro: ["从一个项目开始。暂无可用的 AI 成员，你可以先在本机记录想法。", "Start a project. No AI members are available yet. You can save notes on this device."],
  noteHint: ["记录想法、草稿或下一步…", "Write a note, a draft or your next step…"],
  saveNote: ["保存笔记", "Save note"],
  notes: ["本地记事 · 不会发送给 AI", "Local notes · Nothing is sent to AI"],
  empty: ["这段对话还没有记录。可在下方保存第一条笔记。", "This chat is empty. Save your first note below."],
  chatHint: ["选中一位或多位成员开始对话。", "Choose one or more members to start chatting."],
  shortcut: ["Enter 提交 · Shift + Enter 换行", "Enter to submit · Shift + Enter for a new line"],
  message: ["输入消息", "Type a message"],
  repair: ["诊断与修复", "Diagnostics"],
  check: ["重新检测", "Check again"],
  online: ["已连接本机", "Connected locally"],
  offline: ["连接中断，正在重连…", "Reconnecting…"],
  noProvider: ["未检测到可用的 AI 成员。可以继续查看历史、切换项目和记笔记。启用本机客户端插件后请重新检测。", "No available AI members. You can still browse history, switch projects and save notes. Enable a local client plugin and check again."],
  healthy: ["已检测到可用的客户端。新建项目时可以邀请它们加入。", "Clients are available. Invite them when creating a project."],
  loading: ["正在检测…", "Checking…"],
  missing: ["暂不可用", "Unavailable"],
  client: ["可用客户端", "Available clients"],
  host: ["本机服务", "Local service"],
  ledger: ["协作账本", "Ledger"],
  integrity: ["完整性检查", "Integrity check"],
  plugins: ["已安装插件", "Installed plugins"],
  theme: ["当前主题", "Current theme"],
  fallback: ["无法加载所选主题，已回落到系统默认主题 sys:1。原文档已保留。", "Unable to load your selected theme. Using the sys:1 default. Your original document was kept."],
  light: ["浅色", "Light"],
  dark: ["深色", "Dark"],
  mode: ["协作方式", "Delivery"],
  targets: ["收件成员", "Recipients"],
  group: ["群发 · 各自回答", "Group · Separate replies"],
  relay: ["接力 · 依次交接", "Relay · In sequence"],
  each: ["群发", "Group"],
  pass: ["接力", "Relay"],
  all: ["指令将交给全员接力", "Command for all members, in sequence"],
  selectTarget: ["请至少选择一位收件成员", "Select at least one member"],
  single: ["单聊", "Direct"],
  queued: ["等待中", "Queued"],
  running: ["回答中", "Replying"],
  backoff: ["等待重试", "Retry scheduled"],
  waiting: ["等待中", "Waiting"],
  completed: ["已完成", "Completed"],
  partial: ["部分完成", "Partial"],
  canceled: ["已停止", "Stopped"],
  failed: ["失败", "Failed"],
  interrupted: ["已中断", "Interrupted"],
  timed_out: ["超时", "Timed out"],
  generating: ["正在生成 HTML 作品 · 查看源码", "Generating HTML · View source"],
  source: ["查看原始回复", "View original reply"],
  openWork: ["打开作品", "Open work"],
  retry: ["仅重试", "Retry only"],
  permission: ["该对话不再可用，已刷新项目列表。", "This chat is no longer available. Your project list has been refreshed."],
  requiresThread: ["请先新建或选择一个项目", "Create or select a project first"],
  unavailable: ["无法连接本机服务，请重试。", "Cannot reach the local service. Please try again."],
  notNamed: ["请填写名称。", "Please enter a name."],
  readOnly: ["只读", "Read only"],
  thread: ["新对话", "New chat"],
  readBy: ["原作者", "Author"],
};
