import { button, probeReason, doing, dropdown, el, entry, field, identity, modal, modelField, nameOf, quotaSummary, tr } from './controls.js';
import { accountSelect, chooseProfile } from './setup.js';

function names(seed) {
  const aliases = new Set(seed);
  const input = entry('alias', '', 40);
  input.id = 'alias';
  input.placeholder = tr('输入后按 Enter 或点击 ✓', 'Press Enter or click ✓');
  const tags = el('div', null, 'chips');
  const draw = () => tags.replaceChildren(...[...aliases].map(name => {
    const tag = button('@' + name + ' ×', () => { aliases.delete(name); draw(); input.focus(); });
    tag.dataset.alias = name;
    return tag;
  }));
  const append = () => {
    const value = input.value.trim().replace(/^@/, '');
    if (!value) return;
    aliases.add(value);
    input.value = '';
    draw();
    input.focus();
  };
  input.onkeydown = event => {
    if (event.key !== 'Enter' || event.isComposing) return;
    event.preventDefault();
    append();
  };
  const ok = button('✓', append);
  ok.id = 'alias-confirm';
  ok.setAttribute('aria-label', tr('确认名字', 'Confirm name'));
  const row = el('div', null, 'alias-line');
  const label = el('label', tr('@ 名字', '@ name'));
  label.htmlFor = input.id;
  row.append(label, input, ok, tags);
  draw();
  return { row, value: () => [...aliases] };
}

export function openMembers({ api, command, getThread, getProviders, configure }) {
  const { content, fail } = modal('members-dialog', tr('成员与团队', 'Members and team'));
  const threadId = getThread().id;
  const run = (type, payload) => command(type, { threadId, ...payload });
  const roster = () => getThread().roster || getThread().members;
  const canEdit = () => getThread().role === 'owner' || getThread().teamActive === false;

  function save(text, fn) {
    const btn = button(text, () => doing(btn, tr('保存中…', 'Saving…'), async () => {
      await fn();
      draw();
    }, fail), 'accent');
    return btn;
  }

  function draw() {
    content.replaceChildren();
    const thread = getThread();
    if (!thread || thread.id !== threadId) return;
    const active = thread.teamActive !== false;
    const title = el('div', null, 'tools');
    if (canEdit()) {
      const team = entry('team', thread.teamName || thread.name);
      title.append(field(tr('团队名称', 'Team name'), team));
      if (active) title.append(save(tr('保存团队', 'Save team'), () => run('team.update', { name: team.value.trim() })));
      title.append(save(active ? tr('停用团队', 'Disable team') : tr('恢复团队', 'Restore team'),
        () => run(active ? 'team.disable' : 'team.restore')));
      content.append(title);
    }
    content.append(el('p', tr('成员默认值对整个团队生效。当前对话可以单独选择模型和思考强度。',
      'Member defaults apply to the team. Model and reasoning effort can be set per chat.'), 'subtle'));
    if (canEdit() && active) {
      const add = button(tr('添加成员', 'Add member'), () => edit(), 'accent');
      add.id = 'member-add';
      content.append(add);
    }
    roster().forEach(member => {
      const effective = thread.members.find(row => row.id === member.id) || member;
      const item = el('section', null, 'unit');
      Object.assign(item.dataset, { member: member.id, provider: member.provider, active: String(member.active !== false) });
      const provider = getProviders().find(p => p.id === member.provider);
      const detail = [provider && nameOf(provider), member.carrier, member.accountId, member.group,
        ...member.aliases?.map(alias => '@' + alias) || []].filter(Boolean);
      item.append(el('strong', identity(effective)), el('small', detail.join(' · ')));
      if (member.description) item.append(el('p', member.description));
      if (member.active === false) item.append(el('small', tr('已停用', 'Disabled')));
      const account = provider && chooseProfile(provider, member);
      const matches = account?.accountId === member.accountId && account?.carrier === member.carrier;
      const quota = el('small', quotaSummary(matches ? account.quota : null), 'member-quota');
      item.append(quota);
      if (matches && active && member.active !== false) {
        const refresh = button(tr('查询额度', 'Check quota'), () => doing(refresh, tr('查询中…', 'Checking…'), async () => {
          const params = new URLSearchParams({ provider: member.provider, carrier: member.carrier, accountId: member.accountId });
          const data = await api('models?' + params);
          quota.textContent = quotaSummary(data.quota);
        }, fail));
        refresh.className = 'quota-refresh';
        item.append(refresh);
      }
      if (!provider?.available) item.append(el('p', probeReason(provider?.reason) || tr('客户端不可用', 'Client unavailable'), 'issue'));
      if (canEdit() && active) {
        const actions = el('div', null, 'tools');
        if (member.active !== false) {
          actions.append(button(tr('编辑成员', 'Edit member'), () => edit(member)),
            button(tr('本对话模型与强度', 'Model in this chat'), () => override(member, effective, provider)));
        }
        const off = member.active === false;
        actions.append(save(off ? tr('恢复成员', 'Restore member') : tr('停用成员', 'Disable member'),
          () => run(off ? 'member.restore' : 'member.disable', { memberId: member.id })));
        item.append(actions);
      }
      content.append(item);
    });
  }

  function override(member, current, provider) {
    const editor = modelField({ ...provider, ...member }, api, () => {}, { inherited: current });
    content.replaceChildren(el('strong', member.name + ' · ' + getThread().name),
      el('p', tr('团队默认 ', 'Team default ') + identity(member)), editor.wrap,
      save(tr('仅本对话保存', 'Save for this chat'), () => {
        const { model, effort } = editor.value();
        return run('thread.member', { memberId: member.id, model: model || null, effort: effort || null });
      }), save(tr('恢复团队默认', 'Use team defaults'), () => run('thread.member', {
        memberId: member.id, model: null, effort: null,
      })), button(tr('返回', 'Back'), draw));
  }

  function edit(member) {
    fail();
    const providers = getProviders();
    const selected = providers.find(p => p.id === member?.provider) || providers.find(p => p.available);
    const back = button(tr('返回成员列表', 'Back to members'), draw);
    if (!selected) {
      content.replaceChildren(el('p', tr('请先配置客户端。', 'Configure a client first.')),
        button(tr('插件与设置', 'Plugins and settings'), () => configure()), back);
      return;
    }
    const form = el('form', null, 'member-form');
    form.id = 'member-form';
    form.onsubmit = event => event.preventDefault();
    const name = entry('name', member?.name, 40);
    name.required = true;
    const kind = entry('kind', member?.kind || '', 40);
    const avatar = entry('avatar', member?.avatar, 32);
    avatar.placeholder = tr('如 🐈 或首字母', 'Emoji or initials');
    const description = entry('description', member?.description, 500, 'textarea');
    const group = entry('group', member?.group, 40);
    const aliases = names(member?.aliases);
    const select = dropdown(tr('客户端', 'Client'), providers.map(p => [p.id, nameOf(p), !p.available]), selected.id);
    select.name = 'provider';
    const details = el('div', null, 'profile');
    let provider = selected, account, model;
    const detailsFor = (profile, existing) => {
      account = profile;
      const picker = accountSelect(provider, account, next => detailsFor(next));
      model = modelField({
        ...account, model: existing?.model || account.model, effort: existing?.effort || account.effort,
      }, api, () => {});
      details.replaceChildren(field(tr('载体和账号', 'Carrier and account'), picker), model.wrap);
      kind.placeholder = nameOf(provider);
      if (!account.available) details.append(button(tr('去配置', 'Configure'), () => configure(provider)));
    };
    detailsFor(chooseProfile(provider, member || {}), member);
    select.onchange = () => {
      provider = providers.find(p => p.id === select.value);
      detailsFor(chooseProfile(provider, {}));
    };
    const submit = save(member ? tr('保存', 'Save') : tr('添加', 'Add'), () => {
      if (!name.value.trim()) throw Error(tr('请输入成员名称', 'Enter a member name'));
      if (!account.available) throw Error(tr('客户端未就绪', 'Client is not ready'));
      const config = model.value();
      return run(member ? 'member.update' : 'member.add', {
        memberId: member?.id, name: name.value.trim(), avatar: avatar.value.trim(), kind: kind.value.trim() || nameOf(provider),
        group: group.value.trim(), description: description.value.trim(), aliases: aliases.value(),
        provider: provider.id, carrier: account.carrier, accountId: account.accountId || undefined,
        model: config.model || null, effort: config.effort || null,
      });
    });
    submit.id = 'member-save';
    const actions = el('div', null, 'tools');
    actions.append(back, submit);
    form.append(field(tr('名称', 'Name'), name), field(tr('品种', 'Breed'), kind),
      field(tr('角色描述', 'Role description'), description), aliases.row,
      field(tr('头像标记', 'Avatar'), avatar),
      field(tr('分组', 'Group'), group), field(tr('客户端', 'Client'), select), details, actions);
    content.replaceChildren(form);
    name.focus();
  }
  draw();
}
