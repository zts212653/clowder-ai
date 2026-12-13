import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseDocument } from 'yaml';

const anchors = new Map([['chat.composer.tools', 'inside'], ['panel.tools', 'inside'], ['inbox', 'before']]);
const identifier = /^[a-zA-Z][\w-]{0,127}$/;
function validate(condition, part) {
  if (!condition) throw Object.assign(Error('Unsupported panel declaration: ' + part), { status: 422 });
}

// Interpret declared frames and composer popovers as data, never executable code.
export function readPanels(folder, routes) {
  const root = join(folder, 'console');
  const file = join(root, 'pdl.yaml');
  if (!existsSync(file)) return [];
  const read = source => {
    validate(existsSync(source), 'missing asset');
    const doc = parseDocument(readFileSync(source, 'utf8'));
    validate(!doc.errors.length, 'YAML');
    const data = doc.toJS({ maxAliasCount: 0 });
    validate(data && typeof data === 'object', 'document');
    return data;
  };
  const { ns, inserts, views, requests, popups } = read(file);
  validate(typeof ns === 'string' && identifier.test(ns) && Array.isArray(inserts) && inserts.length &&
    views && requests, 'namespace or inserts');
  const dictionaries = ['zh', 'en'].map(lang => [lang, read(join(root, 'i18n', lang + '.yaml'))]);
  const ids = new Set();
  function labels(key) {
    const prefix = 't:' + ns + '.';
    validate(typeof key === 'string' && key.startsWith(prefix), 'translation namespace');
    const segments = key.slice(prefix.length).split('.');
    return Object.fromEntries(dictionaries.map(([lang, dict]) => {
      const label = segments.reduce((node, part) => node && Object.hasOwn(node, part) ? node[part] : undefined, dict);
      validate(typeof label === 'string' && label.trim(), 'missing translation ' + lang);
      return [lang, label];
    }));
  }
  function view(id) {
    validate(typeof id === 'string' && id.startsWith(ns + '.') && views[id], 'view namespace');
    return views[id];
  }
  function request(id) {
    validate(typeof id === 'string' && identifier.test(id) && Object.hasOwn(requests, id) && requests[id], 'request');
    const { path, query = {}, method = 'GET', refreshMs } = requests[id];
    validate(method === 'GET' && /^[\w-]+(?:\/[\w-]+)*$/.test(path) &&
      routes.some(r => r.path === path && r.methods.includes('GET')), 'undeclared route');
    validate(query && !Array.isArray(query) && typeof query === 'object' && Object.entries(query).every(([k, v]) => k === 'threadId' && v === 'host:currentThread.id'), 'query');
    if (refreshMs !== undefined) validate(Number.isInteger(refreshMs) && refreshMs >= 1000, 'refresh');
    return { path, query, refreshMs };
  }
  return inserts.map(insert => {
    validate(insert?.node?.open, 'open');
    const { id: insertId, anchor, at, node } = insert;
    validate(typeof insertId === 'string' && identifier.test(insertId) && !ids.has(insertId), 'insert ID');
    ids.add(insertId);
    validate(anchors.has(anchor) && anchors.get(anchor) === at, 'anchor or position');
    const { open, title, sources, activity } = node;
    const target = view(open.node);
    if (open.as === 'float' && popups?.[target.popup]?.at === 'trigger' && target.blocks?.[0]?.type === 'pop') {
      validate(anchor === 'chat.composer.tools' && target.blocks.length === 1, 'popover placement');
      const operations = Object.entries(requests).map(([id, { path, method = 'GET', query = {}, body = {} }]) => {
        validate(identifier.test(id) && /^[\w-]+(?:\/[\w-]+)*$/.test(path) &&
          ['GET', 'POST', 'DELETE'].includes(method) && routes.some(r => r.path === path && r.methods.includes(method)), 'popover route');
        validate(Object.entries(query).every(([k, v]) => identifier.test(k) && /^state\.[\w-]+$/.test(v)), 'popover query');
        validate(Object.entries(body).every(([k, v]) => identifier.test(k) &&
          (v === 'host:composer.text' || /^@[\w-]+$/.test(v))), 'popover body');
        return [id, { path, method, query, body }];
      });
      const dialogs = Object.fromEntries(Object.entries(views).filter(([key]) => key.startsWith('dlg.' + ns + '.')));
      const operationsById = Object.fromEntries(operations);
      const list = Object.values(target.sources ?? {}).find(id => operationsById[id]?.method === 'GET');
      validate(list, 'popover data source');
      return { insertId, anchor, at, labels: labels(title), placement: 'trigger', path: operationsById[list].path,
        requests: operationsById, i18n: Object.fromEntries(dictionaries), view: target, dialogs };
    }
    let frame = target;
    if (target.page === 'full') {
      validate(target.blocks?.length === 1 && target.blocks[0]?.type === 'view', 'page blocks');
      frame = view(target.blocks[0].id);
    }
    validate(frame.type === 'frame' && Object.keys(frame.html ?? {}).join() === 'request', 'frame');
    const popup = popups?.[frame.popup];
    const side = open.as === 'beside' && open.anchor === 'panel';
    validate(side || (open.as === 'float' && popup?.at === 'center'), 'placement');
    const info = { insertId, anchor, at, labels: labels(title), placement: side ? 'beside' : 'center',
      ...request(frame.html.request) };
    if (activity) {
      const key = /^@([\w-]+)\.badge$/.exec(activity)?.[1];
      validate(key && sources && Object.hasOwn(sources, key), 'badge');
      info.activity = request(sources[key]);
    }
    return info;
  });
}
