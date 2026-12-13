import { button, doing, dropdown, el, entry, field, format, identity, modal, tr } from './controls.js';

export function openGrants({ api, getThread }) {
  const { content, dialog, fail } = modal('permissions', tr('技能与工具授权', 'Skills and tools'));
  const threadId = getThread().id;
  const url = 'grants?threadId=' + encodeURIComponent(threadId);
  const target = dropdown(tr('成员', 'Member'), getThread().members.map(member => [member.id, identity(member)]));
  target.id = 'grant-member';
  let state;
  const reload = async () => {
    state = await api(url);
    if (dialog.open) draw();
  };
  const act = (text, fn) => {
    const b = button(text, () => doing(b, tr('处理中…', 'Working…'), fn, fail), 'accent');
    return b;
  };
  const apply = async payload => {
    await api('grants', { threadId, ...payload });
    await reload();
  };
  const back = () => button(tr('返回授权列表', 'Back to permissions'), draw);

  function publish() {
    fail();
    const name = entry('name');
    const description = entry('description', '', 512);
    const text = entry('text', '', 64000, 'textarea');
    text.rows = 7;
    const preview = el('div');
    const invalid = () => preview.replaceChildren();
    for (const node of [name, description, text]) node.oninput = invalid;
    content.replaceChildren(back(), el('h3', tr('自建或更新技能', 'Create or update a skill')),
      field(tr('名称（英文标识）', 'Name (slug)'), name), field(tr('说明', 'Description'), description),
      field(tr('技能正文', 'Skill text'), text), button(tr('预览', 'Preview'), () => {
        const value = { name: name.value.trim(), description: description.value.trim(), text: text.value };
        preview.replaceChildren(el('strong', value.name), el('p', value.description), el('pre', value.text),
          el('small', tr('升级后需按新摘要重新授权。', 'A new digest requires a new grant.')),
          act(tr('确认发布', 'Publish'), () => apply({ action: 'publish', kind: 'skill', ...value })));
      }), preview);
  }

  function draw() {
    fail();
    content.replaceChildren(field(tr('当前对话成员', 'Member in this chat'), target),
      el('p', tr('逐个核对来源与 SHA-256。授权仅对当前身份、成员和版本生效。',
        'Check the source and SHA-256. A grant applies to this identity, member and version.'), 'subtle'),
      button(tr('自建或更新技能', 'Create or update a skill'), publish));
    const memberId = target.value;
    const render = (item, kind, catalog = false) => {
      const row = el('section', null, 'unit');
      const name = kind === 'skill' ? item.id || item.name : item.name;
      const { sha256 } = item;
      row.dataset.grant = name;
      row.append(el('strong', (kind === 'skill' ? 'Skill · ' : 'MCP · ') + name),
        el('p', item.description), el('code', 'SHA-256 ' + sha256));
      const detail = [item.source, item.pluginId, item.version].filter(Boolean).join(' · ');
      if (detail) row.append(el('small', detail));
      if (catalog) {
        row.append(act(tr('发布到当前项目', 'Publish to this project'), () => apply({ action: 'publish', kind, name, sha256 })));
      } else if (memberId) {
        const allowed = state.grants.some(grant => grant.kind === kind && grant.name === name &&
          grant.sha256 === sha256 && grant.memberId === memberId);
        row.dataset.allowed = String(allowed);
        const payload = { kind, name, memberId, sha256 };
        row.append(act(allowed ? tr('撤销授权', 'Revoke') : tr('授予', 'Grant'),
          () => apply({ ...payload, action: allowed ? 'revoke' : 'grant' })));
        if (allowed && item.callable) {
          const args = entry('args', '{}', 8000, 'textarea');
          if (kind === 'tool') row.append(field(tr('参数 JSON', 'JSON arguments'), args));
          const result = el('pre');
          row.append(act(kind === 'tool' ? tr('调用工具', 'Call tool') : tr('读取技能', 'Read skill'), async () => {
            result.textContent = '';
            const data = await api('grants', { threadId, ...payload, action: 'call', args: JSON.parse(args.value) });
            result.textContent = format(data.result);
          }), result);
        }
      }
      content.append(row);
    };
    if (!memberId) content.append(el('p', tr('先添加成员再授权。', 'Add a member to grant access.')));
    state.skills.forEach(skill => render(skill, 'skill'));
    state.tools.forEach(tool => render(tool, 'tool'));
    content.append(el('h3', tr('受控外部 MCP 目录', 'Approved external MCP catalog')));
    if (!state.catalog?.length) content.append(el('p', tr('暂无受控程序。', 'No approved programs.')));
    state.catalog?.forEach(tool => render(tool, 'tool', true));
  }
  target.onchange = draw;
  reload().catch(fail);
}
