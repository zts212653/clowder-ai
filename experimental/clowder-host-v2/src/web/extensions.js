import { button, doing, dropdown, el, entry, field, format, modal, nameOf, quotaSummary, tr } from './controls.js';
import { accountSelect, chooseProfile } from './setup.js';

export function base64(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(file);
  });
}

export function openExtensions({ api, inspect, getProviders, probe }, selected) {
  const { content, dialog, fail } = modal('extensions', tr('插件与设置', 'Plugins and settings'));
  let inventory;
  const reload = async () => {
    inventory = await api('extensions');
    await inspect();
    if (dialog.open) draw();
  };
  const execute = async payload => {
    const result = await api('extensions', payload);
    if (payload.action !== 'preview') await reload();
    return result;
  };
  const task = (label, fn, primary = false) => {
    const b = button(label, () => doing(b, tr('处理中…', 'Working…'), fn, fail), primary ? 'accent' : '');
    return b;
  };
  const up = () => {
    fail();
    content.replaceChildren();
    dialog.scrollTop = 0;
    content.scrollTop = 0;
  };
  const back = () => button(tr('返回插件列表', 'Back to plugins'), draw);

  function preview(source) {
    up();
    const payload = { id: source.id, file: source.file, sha256: source.sha256 };
    content.append(back(), el('h3', tr('安装前核对', 'Review before installing')));
    execute({ action: 'preview', ...payload }).then(item => {
      if (item.id !== payload.id || item.sha256 !== payload.sha256 || item.version !== source.version) {
        throw Error(tr('插件摘要或版本已变更，请重新检查。', 'Package digest or version changed. Check again.'));
      }
      const details = el('div', null, 'unit');
      details.dataset.preview = item.id;
      const empty = tr('无', 'None');
      const info = list => list && Object.keys(list).length ? format(list) : empty;
      details.append(el('strong', nameOf(item) + ' · ' + item.version), el('small', item.id + ' · ' + item.file),
        el('code', 'SHA-256 ' + item.sha256), el('p', tr('权限 ', 'Permissions ') + info(item.permissions)),
        el('p', tr('依赖 ', 'Dependencies ') + info(item.dependencies)));
      if (inventory.operator) {
        details.append(task(tr('确认安装', 'Install'), () => execute({ action: 'install', ...payload }), true));
      }
      content.append(details);
    }).catch(fail);
  }

  function configure(provider) {
    up();
    const id = provider.pluginId;
    const area = el('section', null, 'unit');
    area.dataset.configure = id;
    const accountId = entry('accountId');
    const carrier = dropdown(tr('载体', 'Carrier'),
      (provider.carriers?.length ? provider.carriers : [provider.carrier]).map(x => [x, x]), provider.carrier);
    const model = entry('model', '', 128);
    const effort = entry('effort');
    const set = profile => {
      carrier.value = profile.carrier;
      accountId.value = profile.accountId || 'native';
      model.value = profile.model || '';
      effort.value = profile.effort || '';
    };
    const profile = chooseProfile(provider, {});
    set(profile);
    const accounts = accountSelect(provider, profile, set);
    for (const option of accounts.options) option.disabled = false;
    const config = () => ({
      id, provider: provider.id, accountId: accountId.value.trim(), carrier: carrier.value,
      model: model.value.trim(), effort: effort.value.trim(),
    });
    area.append(el('strong', nameOf(provider)), el('small', id),
      el('p', provider.reason || tr('仅填写本机已配置的账号引用，不要在此输入密钥。', 'Use a local account reference. Never enter a secret.')),
      field(tr('已有账号', 'Saved account'), accounts),
      field(tr('载体', 'Carrier'), carrier), field(tr('账号引用', 'Account reference'), accountId),
      field(tr('模型', 'Model'), model), field(tr('思考强度', 'Reasoning effort'), effort));
    const actions = el('div', null, 'tools');
    if (inventory.operator) {
      actions.append(task(tr('保存配置', 'Save configuration'), () => execute({ action: 'configure', ...config() }), true));
    }
    actions.append(task(tr('重新检测', 'Check again'), async () => {
      const { provider, accountId, carrier } = config();
      await probe({ provider, accountId, carrier });
      draw();
    }));
    area.append(actions);
    content.append(back(), area);
  }

  function upload() {
    up();
    const file = Object.assign(el('input'), { type: 'file', name: 'file', accept: '.tgz' });
    const id = entry('id', '', 160);
    const version = entry('version');
    const digest = entry('sha256');
    content.append(back(), el('h3', tr('从本地包添加到目录', 'Add a local package to the catalog')),
      el('p', tr('先核对独立来源给出的版本与摘要。添加后需另行确认安装。', 'Use the version and digest from an independent source. Installation requires a separate review.')),
      field(tr('本地包（.tgz）', 'Local package (.tgz)'), file), field(tr('插件 ID', 'Plugin ID'), id),
      field(tr('版本', 'Version'), version), field('SHA-256', digest),
      task(tr('核对并添加', 'Verify and add'), async () => {
        const pack = file.files[0];
        if (!pack || pack.size > 16 * 1024 * 1024 || !/\.tgz$/i.test(pack.name)) throw Error(tr('请选择 16 MiB 以内的 .tgz 包', 'Choose a .tgz package up to 16 MiB'));
        if (!id.value.trim() || !version.value.trim() || !/^[a-f0-9]{64}$/i.test(digest.value.trim())) {
          throw Error(tr('请核对插件 ID、版本与摘要', 'Check the package ID, version and digest'));
        }
        const archive = (await base64(pack)).split(',')[1];
        await execute({ action: 'upload', id: id.value.trim(), version: version.value.trim(),
          file: pack.name, archive, sha256: digest.value.trim().toLowerCase() });
      }, true));
  }

  function draw() {
    up();
    const providers = getProviders();
    const bar = el('div', null, 'tools');
    bar.append(task(tr('刷新目录', 'Refresh catalog'), reload));
    if (inventory.operator) bar.append(button(tr('添加本地包', 'Add local package'), upload));
    else bar.append(el('small', tr('只有管理员能修改插件。', 'Only an operator can modify plugins.')));
    content.append(bar);
    if (providers.length) {
      content.append(el('h3', tr('客户端与账号', 'Clients and accounts')));
      for (const provider of providers) {
        const row = el('section', null, 'unit');
        row.dataset.provider = provider.id;
        row.dataset.plugin = provider.pluginId;
        const profile = inventory.profiles.filter(x => x.provider === provider.id);
        row.append(el('strong', nameOf(provider) + ' · ' + (provider.status || provider.reason || '')),
          el('small', [provider.pluginId, provider.version, provider.carrier, provider.accountId, provider.model, provider.effort].filter(Boolean).join(' · ')));
        if (provider.reason) row.append(el('p', provider.reason));
        row.append(el('small', quotaSummary(provider.quota), 'member-quota'));
        profile.forEach(p => row.append(el('small', [p.label, p.accountId, p.carrier, p.model, p.effort].filter(Boolean).join(' · '))));
        row.append(button(tr('配置账号与模型', 'Configure account and model'), () => configure(provider)));
        content.append(row);
      }
    }
    content.append(el('h3', tr('已安装', 'Installed')));
    if (!inventory.installed.length) content.append(el('small', tr('暂无插件', 'No plugins installed')));
    for (const plugin of inventory.installed) {
      const row = el('section', null, 'unit');
      Object.assign(row.dataset, { installed: plugin.id, state: plugin.state, sha256: plugin.sha256 });
      row.append(el('strong', plugin.id + ' · ' + plugin.version), el('small', plugin.state + (plugin.reason ? ' · ' + plugin.reason : '')),
        el('code', 'SHA-256 ' + plugin.sha256));
      const dependencies = plugin.dependencies || plugin.requires || [];
      if (dependencies.length) {
        const description = dependencies.map(dep => {
          const id = typeof dep === 'string' ? dep : dep.id || dep.pluginId;
          const required = inventory.installed.find(p => p.id === id);
          return (id || format(dep)) + ' · ' + (required?.state || tr('尚未安装', 'Not installed'));
        });
        row.append(el('small', tr('依赖 ', 'Dependencies ') + description.join(', '), 'dependency-state'));
      }
      if (inventory.operator) {
        const tools = el('div', null, 'tools');
        const action = (name, label) => task(label, () => execute({ action: name, id: plugin.id, sha256: plugin.sha256 }));
        tools.append(plugin.state === 'disabled' ? action('enable', tr('启用', 'Enable')) : action('disable', tr('停用', 'Disable')),
          action('retry', tr('重试', 'Retry')), action('rollback', tr('回退', 'Roll back')));
        const remove = button(tr('卸载', 'Uninstall'), () => {
          tools.replaceChildren(el('small', tr('确认卸载并保留私有数据？', 'Uninstall and retain private data?')),
            action('uninstall', tr('确认卸载', 'Confirm uninstall')), button(tr('取消', 'Cancel'), draw));
        });
        tools.append(remove);
        row.append(tools);
      }
      content.append(row);
    }
    content.append(el('h3', tr('插件目录', 'Plugin catalog')));
    if (!inventory.catalog.length) content.append(el('small', tr('目录为空', 'Catalog is empty')));
    for (const pack of inventory.catalog) {
      const row = el('section', null, 'unit');
      row.dataset.catalog = pack.id;
      row.dataset.version = pack.version;
      row.dataset.sha256 = pack.sha256;
      row.append(el('strong', nameOf(pack) + ' · ' + pack.version), el('small', pack.id + ' · ' + pack.file));
      if (pack.declarationOnly) row.append(el('small', tr('声明就绪 · 无界面入口', 'Declaration ready · No UI insert')));
      row.append(button(tr('查看权限与安装', 'Permissions and install'), () => preview(pack)));
      content.append(row);
    }
  }

  content.append(el('p', tr('读取插件目录…', 'Reading catalog…')));
  api('extensions').then(data => {
    if (!dialog.open) return;
    inventory = data;
    if (selected) configure(selected);
    else draw();
  }).catch(fail);
}
