import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join } from 'node:path';

const fixtureLogin = async (context, serviceUrl, name) => {
  await context.route('https://github.com/login/oauth/authorize**', async (route) => {
    const authorize = new URL(route.request().url());
    const callback = new URL(authorize.searchParams.get('redirect_uri'));
    assert.equal(callback.origin, serviceUrl);
    callback.searchParams.set('state', authorize.searchParams.get('state'));
    callback.searchParams.set('code', 'collective-fixture-' + name);
    await route.fulfill({ status: 302, headers: { location: callback.href } });
  });
};

const frameOf = (page) => page.frameLocator('iframe[data-frame-key="collective.home"]');
const authCompleted = (page) => page.locator('.collective-v1-shell').waitFor();

export async function run({
  hostDirectory,
  serviceUrl,
  serviceData,
  lanes,
  runRoot,
  prepareLocalWork,
  artifactFormats = ['html', 'markdown', 'pr_diff'],
  readLocalWork,
  configureRemote,
  cycleEndpoint,
  prepareResource,
}) {
  const require = createRequire(join(hostDirectory, 'packages/web/package.json'));
  const { chromium } = require('playwright');
  const browser = await chromium.launch({
    headless: true,
    channel: process.env.COLLECTIVE_BROWSER_CHANNEL || undefined,
  });
  const [lin, yu] = lanes;
  const contexts = await Promise.all(
    lanes.map(async (lane) => {
      const context = await browser.newContext({ viewport: { width: 1440, height: 960 }, locale: 'zh-CN' });
      await fixtureLogin(context, serviceUrl, lane.name);
      return context;
    }),
  );
  const [owner, member] = await Promise.all(contexts.map((context) => context.newPage()));
  const shot = (page, label) => page.screenshot({ path: join(runRoot, label + '.png') });
  const title = 'Collective v1 双向验收';
  const message = (room, body) => room.locator('.collective-v1-messages article').filter({ hasText: body });
  try {
    const link = (await readFile(join(serviceData, 'owner-bootstrap.url'), 'utf8')).trim();
    assert.equal(new URL(link).origin, serviceUrl);
    await owner.goto(link).catch(() => {
      throw new Error('无法打开隔离 Service 初始化链接');
    });
    await owner.getByLabel('你希望显示的名字').fill(lin.human);
    await owner.getByRole('button', { name: '创建管理入口' }).click();
    await owner.getByLabel('Collective 名称').fill('Collective v1 验收组');
    await owner.getByRole('button', { name: '建立 Collective' }).click();
    await owner.getByRole('button', { name: '继续使用 GitHub 验证' }).click();
    await authCompleted(owner);
    await owner.getByRole('button', { name: '邀请成员' }).click();
    const invite = owner.locator('.collective-v1-status a');
    await invite.waitFor();
    const invited = new URL(await invite.getAttribute('href'));
    assert.equal(invited.origin, serviceUrl);
    assert.ok(invited.hash.startsWith('#invite='));
    await member.goto(invited.href).catch(() => {
      throw new Error('无法打开隔离 Service 邀请链接');
    });
    await member.getByRole('button', { name: '使用 GitHub 验证并加入' }).click();
    await authCompleted(member);

    for (const [page, lane] of [
      [owner, lin],
      [member, yu],
    ]) {
      await configureRemote?.({ lane, serviceUrl, page });
      await page.goto('http://127.0.0.1:' + lane.web + '/#home');
      const rail = page.locator('[data-from="rail.top"][data-plugin="official.collective-connector"]').first();
      await rail.click({ timeout: 45_000 });
      await frameOf(page).locator('.collective-v1-shell.has-host-nav').waitFor();
      assert.equal(
        new URL(await page.locator('iframe[data-frame-key="collective.home"]').getAttribute('src')).origin,
        serviceUrl,
      );
      await page.getByRole('button', { name: '新协作对话', exact: true }).waitFor();
      await frameOf(page).getByRole('button', { name: '连接本地 Café' }).waitFor({ state: 'hidden' });
    }

    const roomA = frameOf(owner);
    const roomB = frameOf(member);
    await owner.getByRole('button', { name: '新协作对话', exact: true }).click();
    const form = roomA.getByRole('form', { name: '新协作对话' });
    await form.getByLabel('会话名称').fill(title);
    await form.getByRole('checkbox', { name: yu.human }).check();
    await form.getByRole('button', { name: '创建', exact: true }).click();
    await roomA.getByRole('heading', { name: title }).waitFor();
    await member.locator('.collective-v1-pdl-row').filter({ hasText: title }).click();
    await roomB.getByRole('heading', { name: title }).waitFor();
    for (const room of [roomA, roomB]) await room.getByText('尚未加入猫猫', { exact: false }).waitFor();
    await shot(owner, 'collective-1440-human-only');

    await roomB.getByRole('button', { name: /成员与猫/ }).click();
    const binding = roomB.locator('.collective-v1-binding').first();
    await binding.getByRole('button', { name: '加入群聊' }).click();
    const catName = await binding.locator('strong').textContent();
    const tier = binding.getByRole('combobox', { name: '授权方式' });
    await tier.selectOption('delegated');
    await binding.getByRole('textbox', { name: /资料代号/ }).fill('release-note');
    await binding.getByRole('button', { name: '保存授权' }).click();

    const sendToCat = async (text, resource) => {
      await roomA.getByRole('textbox', { name: '协作消息' }).fill(text);
      await roomA.locator('.collective-v1-composer-tools summary').click();
      await roomA.getByRole('checkbox', { name: catName, exact: true }).check();
      await roomA.locator('.collective-v1-composer-tools summary').click();
      if (resource) {
        await roomA.getByRole('checkbox', { name: '请求查看本地资料' }).check();
        await roomA.getByRole('textbox', { name: /本地资料代号/ }).fill(resource);
      }
      await roomA.getByRole('button', { name: '发送', exact: true }).click();
    };

    if (prepareResource) {
      await prepareResource({ page: member, room: roomB, lane: yu, scopeId: 'release-note', runRoot });
      await sendToCat('请查看已授权的发布摘要', 'release-note');
      await message(roomA, '请查看已授权的发布摘要').locator('[data-stage="done"]').waitFor({ timeout: 30_000 });
      assert.equal(await roomB.locator('[aria-label="主人审批"]').count(), 0);
    }

    await tier.selectOption('manual');
    await binding.getByRole('button', { name: '保存授权' }).click();
    await roomB.getByRole('button', { name: /成员与猫/ }).click();
    await sendToCat('请查看需要审批的摘要', 'release-note');
    const approval = roomB.locator('[aria-label="主人审批"]');
    await approval.waitFor();
    assert.equal(await roomA.getByRole('button', { name: '允许这一次' }).count(), 0);
    assert.equal(await roomA.locator('[aria-label="主人审批"]').count(), 0);
    await shot(owner, 'collective-1440-public-approval-stage');
    await shot(member, 'collective-1440-owner-approval');
    await approval.getByRole('button', { name: '拒绝', exact: true }).click();
    await message(roomA, '请查看需要审批的摘要').locator('[data-stage="rejected"]').waitFor();
    await sendToCat('请再次查看需要审批的摘要', 'release-note');
    await approval.getByRole('button', { name: '允许这一次' }).click();
    await approval.waitFor({ state: 'hidden' });
    if (prepareResource)
      await message(roomA, '请再次查看需要审批的摘要').locator('[data-stage="done"]').waitFor({ timeout: 30_000 });

    if (cycleEndpoint) {
      await cycleEndpoint({ lane: yu, online: false });
      await sendToCat('这条离线时应排队');
      const queued = message(roomA, '这条离线时应排队');
      await queued.locator('[data-stage="queued_offline"]').waitFor();
      await cycleEndpoint({ lane: yu, online: true });
      await message(roomB, '这条离线时应排队').waitFor();
      await queued.locator('[data-stage="awaiting_owner_approval"]').waitFor({ timeout: 45_000 });
      await approval.getByRole('button', { name: '拒绝', exact: true }).click();
      await queued.locator('[data-stage="rejected"]').waitFor();
    }

    if (prepareLocalWork) {
      for (const format of artifactFormats) {
        const work = await prepareLocalWork({ page: owner, lane: lin, runRoot, title, format });
        const label = typeof work === 'string' ? work : work.label;
        await owner.getByRole('button', { name: '发回 Collective 协作群', exact: true }).click();
        await owner.getByRole('button', { name: '发送作品', exact: true }).click();
        await roomB.getByRole('button', { name: new RegExp(label) }).click();
        const panel = member.getByRole('article', { name: 'Collective 作品预览' });
        await panel.waitFor();
        if (format === 'html') {
          const preview = panel.frameLocator('iframe');
          await preview.locator('body').waitFor();
          if (typeof work === 'object' && work.interaction) {
            await preview.getByRole('button', { name: work.interaction.button }).click();
            await preview.getByText(work.interaction.result).waitFor();
          }
        } else if (typeof work === 'object' && work.previewText) {
          await panel.getByText(work.previewText, { exact: false }).waitFor();
        }
        await readLocalWork?.({ page: owner, lane: lin, work, format, stage: 'after-share' });
        await shot(member, 'collective-1440-workbench-' + format);
      }
      await owner.locator('[data-from="rail.top"][data-plugin="official.collective-connector"]').first().click();
      await roomA.getByRole('heading', { name: title }).waitFor();
    }

    await member.setViewportSize({ width: 390, height: 844 });
    await roomB.getByRole('button', { name: '会话', exact: true }).click();
    await member.locator('.collective-v1-pdl-row').filter({ hasText: title }).click();
    await roomB.getByRole('heading', { name: title }).waitFor();
    assert.equal(await member.locator('html').evaluate((el) => el.scrollWidth > innerWidth), false);
    await shot(member, 'collective-390-conversation');

    owner.on('dialog', (dialog) => dialog.accept());
    member.on('dialog', (dialog) => dialog.accept());
    await roomB.getByText('会话管理', { exact: true }).click();
    await roomB.getByRole('button', { name: '折叠', exact: true }).click();
    await member
      .getByRole('region', { name: '已折叠' })
      .locator('.collective-v1-pdl-row')
      .filter({ hasText: title })
      .waitFor({ state: 'attached' });
    assert.equal(
      await owner
        .getByRole('region', { name: '进行中' })
        .locator('.collective-v1-pdl-row')
        .filter({ hasText: title })
        .count(),
      1,
    );
    await roomA.getByText('会话管理', { exact: true }).click();
    await roomA.getByRole('button', { name: '归档', exact: true }).click();
    await roomB.getByText('此会话已归档，历史消息与作品仍可预览。').waitFor();
    assert.equal(await roomB.getByRole('textbox', { name: '协作消息' }).count(), 0);
    await roomB.getByRole('button', { name: '退出会话', exact: true }).click();
    await roomA.getByRole('button', { name: '成员与猫 · 1', exact: true }).waitFor();
    await roomA.getByRole('button', { name: '删除会话', exact: true }).click();
    await roomA.getByText('选择一个协作会话，或新建一条对话。').waitFor();
    await readLocalWork?.({ page: owner, lane: lin, stage: 'after-delete' });
    return {
      browser: 'passed',
      delegated: Boolean(prepareResource),
      offline: Boolean(cycleEndpoint),
      artifact: Boolean(prepareLocalWork),
      artifactFormats: prepareLocalWork ? artifactFormats : [],
    };
  } finally {
    await browser.close();
  }
}
