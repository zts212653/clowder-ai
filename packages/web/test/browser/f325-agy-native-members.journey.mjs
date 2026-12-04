import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';
import { scene, screenshots } from './f322-members-fixture.mjs';

const openFixtureA = (page) => page.locator('tr[data-cat-id="fixture-a"] button.member-name').click();
const backToList = async (page) => {
  await page.getByRole('button', { name: /^← (成员|Members)/ }).click();
  await page.getByTestId('member-list-page').waitFor();
};
const sectionButton = (page, en, zh, label) => page.getByRole('button', { name: en ? label : zh, exact: true }).click();
const saveButton = (page, en) =>
  page.getByTestId('member-save-bar').getByRole('button', { name: en ? 'Save' : '保存', exact: true });

async function setCustomModel(page, value, en = false) {
  await page.getByRole('combobox', { name: en ? 'Model' : '模型', exact: true }).click();
  await page.getByRole('button', { name: en ? 'Specify model…' : '手动指定模型…', exact: true }).click();
  await page.getByRole('textbox', { name: en ? 'Custom model' : '自定义模型', exact: true }).fill(value);
  await page.getByRole('button', { name: en ? 'Use' : '使用', exact: true }).click();
}

// Real SettingsShell, MemberListPage, MemberSettingsPage and browser.
// HTTP is an isolated fixture; API persistence has its own Fastify test.
test('Gemini Native entry saves an explicit isolated profile without trustedWorkspaces, survives reload, and keeps legacy CLI retired', async () => {
  const { context, page, state } = await scene(1440, false, false, false, {
    accounts: [
      {
        id: 'gemini',
        name: 'Gemini',
        displayName: 'Gemini OAuth',
        clientId: 'google',
        authType: 'oauth',
        builtin: true,
        models: [],
      },
    ],
  });
  try {
    Object.assign(state.cats[0], { clientId: 'google', accountRef: 'gemini', defaultModel: 'Gemini 3.8 Flash (High)' });
    await page.reload();
    await openFixtureA(page);
    await setCustomModel(page, 'gemini-3.8-flash-high');
    await sectionButton(page, false, '高级接入', 'Advanced connection');
    await page.getByLabel('接入方式', { exact: true }).selectOption('agy-native');
    await page.getByTestId('agy-native-settings').waitFor();
    await page.getByLabel('隔离 Profile ID', { exact: true }).fill('gemini38');
    await page.getByLabel('Profile 根目录', { exact: true }).fill('/isolated/profiles');
    assert.equal(await page.getByLabel('批准工作区', { exact: true }).count(), 0);
    if (screenshots) await page.screenshot({ path: path.join(screenshots, 'native-ready.png') });
    await saveButton(page, false).click();
    await page
      .getByRole('status')
      .filter({ hasText: /已保存/ })
      .waitFor();
    const writes = state.writes.filter((write) => write.path === '/api/cats/fixture-a');
    assert.equal(writes.length, 1);
    assert.deepEqual(writes[0].body.agyProfile, {
      enabled: true,
      carrier: 'native',
      profileId: 'gemini38',
      homeRoot: '/isolated/profiles',
      model: 'gemini-3.8-flash-high',
      autoApprove: false,
    });
    assert.equal(writes[0].body.agyProfile.nativeCodingGrant, undefined);
    await backToList(page);
    await page.reload();
    await openFixtureA(page);
    await sectionButton(page, false, '高级接入', 'Advanced connection');
    assert.equal(await page.getByLabel('接入方式', { exact: true }).inputValue(), 'agy-native');
    assert.equal(await page.getByLabel('隔离 Profile ID', { exact: true }).inputValue(), 'gemini38');
    assert.equal(await page.getByLabel('批准工作区', { exact: true }).count(), 0);
    if (screenshots) await page.screenshot({ path: path.join(screenshots, 'native-saved.png') });
    assert.deepEqual(
      await page
        .getByLabel('接入方式', { exact: true })
        .locator('option')
        .evaluateAll((options) => options.map((option) => option.value)),
      ['agy-native', 'agy-acp'],
    );
  } finally {
    await context.close();
  }
});

test('official ACP is selectable with an isolated personal profile, saves without trustedWorkspaces, and survives reload', async () => {
  const { context, page, state } = await scene(1440, false, false, false, {
    accounts: [
      {
        id: 'gemini',
        name: 'Gemini',
        displayName: 'Gemini OAuth',
        clientId: 'google',
        authType: 'oauth',
        builtin: true,
        models: [],
      },
    ],
  });
  try {
    Object.assign(state.cats[0], { clientId: 'google', accountRef: 'gemini', defaultModel: 'gemini-4-argon-high' });
    await page.reload();
    await openFixtureA(page);
    await sectionButton(page, false, '高级接入', 'Advanced connection');
    await page.getByLabel('接入方式', { exact: true }).selectOption('agy-acp');
    assert.equal(await page.getByLabel('批准工作区', { exact: true }).count(), 0);
    if (screenshots) await page.screenshot({ path: path.join(screenshots, 'official-acp-ready.png'), fullPage: true });
    await saveButton(page, false).click();
    await page
      .getByRole('status')
      .filter({ hasText: /已保存/ })
      .waitFor();
    const write = state.writes.find((write) => write.path === '/api/cats/fixture-a');
    assert.equal(write.body.carrier, 'acp');
    assert.equal(write.body.agyProfile.carrier, 'acp');
    assert.equal(write.body.agyProfile.autoApprove, false);
    assert.equal(write.body.agyProfile.trustedWorkspaces, undefined);
    assert.deepEqual(write.body.acp, { command: 'agy_acp_server.par', startupArgs: [] });
    await backToList(page);
    await page.reload();
    await openFixtureA(page);
    await sectionButton(page, false, '高级接入', 'Advanced connection');
    assert.equal(await page.getByLabel('接入方式', { exact: true }).inputValue(), 'agy-acp');
    await page
      .locator('details')
      .filter({ hasText: /首次登录/ })
      .locator('summary')
      .click();
    assert.ok(
      (await page.locator('[data-testid="agy-native-settings"]').innerText()).includes(
        'pnpm agy:acp:login --cat fixture-a',
      ),
    );
    if (screenshots) await page.screenshot({ path: path.join(screenshots, 'official-acp-saved.png'), fullPage: true });
    await backToList(page);
    await page.evaluate(() => window.f322MemberFixture.writeLanguage('en'));
    await page.reload();
    await openFixtureA(page);
    await sectionButton(page, true, '高级接入', 'Advanced connection');
    assert.ok(
      (await page.locator('[data-testid="agy-native-settings"]').innerText()).includes('personal subscription'),
    );
    assert.equal(await page.getByLabel('Adapter', { exact: true }).inputValue(), 'agy-acp');
  } finally {
    await context.close();
  }
});

for (const language of ['zh', 'en']) {
  test(`Native automatic approval and restricted mode save without a workspace list and survive reload (${language})`, async () => {
    const en = language === 'en';
    const { context, page, state } = await scene(1024, false, false, false, {
      accounts: [
        {
          id: 'gemini',
          name: 'Gemini',
          displayName: 'Gemini OAuth',
          clientId: 'google',
          authType: 'oauth',
          builtin: true,
          models: [],
        },
      ],
    });
    const adapter = en ? 'Adapter' : '接入方式';
    const permission = en ? 'Execution permissions' : '执行权限';
    const workspace = en ? 'Approved workspaces' : '批准工作区';
    try {
      Object.assign(state.cats[0], {
        clientId: 'google',
        accountRef: 'gemini',
        defaultModel: 'Gemini 3.8 Flash (High)',
      });
      await page.evaluate((value) => window.f322MemberFixture.writeLanguage(value), language);
      await page.reload();
      await openFixtureA(page);
      await setCustomModel(page, 'gemini-3.8-flash-high', en);
      await sectionButton(page, en, '高级接入', 'Advanced connection');
      await page.getByLabel(adapter, { exact: true }).selectOption('agy-native');
      await page.getByLabel(permission, { exact: true }).selectOption('auto');
      assert.equal(await page.getByLabel(workspace, { exact: true }).count(), 0);
      await saveButton(page, en).click();
      await page
        .getByRole('status')
        .filter({ hasText: /已保存/ })
        .waitFor();
      const writes = state.writes.filter((write) => write.path === '/api/cats/fixture-a');
      assert.equal(writes.length, 1);
      assert.equal(writes[0].body.agyProfile.autoApprove, true);
      assert.equal(writes[0].body.agyProfile.trustedWorkspaces, undefined);
      assert.equal(writes[0].body.agyProfile.nativeCodingGrant, undefined);
      await backToList(page);
      await page.reload();
      await page.evaluate((value) => window.f322MemberFixture.writeLanguage(value), language);
      await openFixtureA(page);
      await sectionButton(page, en, '高级接入', 'Advanced connection');
      assert.equal(await page.getByLabel(permission, { exact: true }).inputValue(), 'auto');
      assert.equal(await page.getByLabel(workspace, { exact: true }).count(), 0);
      if (screenshots)
        await page.screenshot({ path: path.join(screenshots, `native-automatic-saved-${language}.png`) });
      await page.getByLabel(permission, { exact: true }).selectOption('restricted');
      assert.equal(await page.getByLabel(workspace, { exact: true }).count(), 0);
      await saveButton(page, en).click();
      await page
        .getByRole('status')
        .filter({ hasText: /已保存/ })
        .waitFor();
      const afterRestricted = state.writes.filter((write) => write.path === '/api/cats/fixture-a');
      assert.equal(afterRestricted.length, 2);
      assert.equal(afterRestricted[1].body.agyProfile.autoApprove, false);
      assert.equal(afterRestricted[1].body.agyProfile.trustedWorkspaces, undefined);
    } finally {
      await context.close();
    }
  });
}
