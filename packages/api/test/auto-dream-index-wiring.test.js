import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';

const source = readFileSync(new URL('../src/index.ts', import.meta.url), 'utf8').replaceAll('\r\n', '\n');

describe('F255 production bootstrap wiring', () => {
  it('provides the resolved legacy data root to Auto-Dream and the Memory Plugin', () => {
    assert.match(
      source,
      /const memoryData = resolveMemoryDataLocations\(\{ sqlitePath: evidenceDbPath, dataDir: process\.env\.CAT_CAFE_DATA_DIR \}\);/,
      'worktree data-root overrides must be resolved before memory bootstrap',
    );
    assert.match(
      source,
      /await bootstrapAutoDream\(\{\s*app,\s*ownerUserId: privateUserId,\s*dataDir: memoryData\.dataDir,/,
    );
    assert.match(source, /memory: \{\s*provider: memoryProvider,\s*evidenceDbPath,[^}]*data: \{\s*\.\.\.memoryData,/);
  });

  it('binds every private memory surface to one normalized startup owner', () => {
    assert.match(source, /const privateUserId = \(process\.env\.CAT_CAFE_USER_ID \?\? 'default-user'\)\.trim\(\);/);
    assert.match(source, /await app\.register\(sessionRoute, \{\s*ownerUserId: privateUserId\s*[,}]/);
    assert.match(source, /threadOwnerUserId: privateUserId/);
    for (const scope of [
      /tasteOwnerUserId: privateUserId/,
      /diaryOwnerUserId: privateUserId/,
      /ownerUserId: privateUserId/,
    ])
      assert.match(source.slice(source.indexOf('memory: {\n      provider: memoryProvider,')), scope);
    assert.match(
      source,
      /await contributions\.browser\(app, \{\s*provider: memoryProvider,\s*ownerUserId: privateUserId,/,
    );
    const browser = readFileSync(new URL('../.tmp/integration-tests/index.mjs', import.meta.url), 'utf8');
    assert.match(
      browser,
      /registerBrowser\(app, ports\)\s*\{\s*const \{[^}]*ownerUserId: privateUserId[^}]*\} = ports/,
    );
    assert.match(browser, /app\.register\(libraryRoutes, \{[^}]*privateOwnerUserId: privateUserId/);
  });

  it('boots F255 after scheduler ports exist and before Schedule exposes the template catalog', () => {
    const templateRegistry = source.indexOf(
      "const { templateRegistry } = await import('./infrastructure/scheduler/templates/registry.js');",
    );
    const bootstrap = source.indexOf('await bootstrapAutoDream({');
    const scheduleRoutes = source.indexOf("const { scheduleRoutes } = await import('./routes/schedule.js');");

    assert.notEqual(templateRegistry, -1, 'template registry construction must remain discoverable');
    assert.notEqual(bootstrap, -1, 'F255 bootstrap must be called from production index.ts');
    assert.notEqual(scheduleRoutes, -1, 'schedule route registration must remain discoverable');
    assert.ok(templateRegistry < bootstrap, 'F255 needs the live template registry before bootstrap');
    assert.ok(bootstrap < scheduleRoutes, 'Schedule must not snapshot the catalog before F255 registers its template');

    const wiring = source.slice(bootstrap, scheduleRoutes);
    for (const requiredPort of [
      'dataDir: memoryData.dataDir',
      'ownerUserId: privateUserId',
      'diary: { project: memoryProvider.projectDiary.bind(memoryProvider) }',
      'reflectionCueFeed: {',
      'registry',
      'agentKeyRegistry',
      'templateRegistry',
      'dynamicTaskStore',
      'taskRunner: taskRunnerV2',
      'threadStore',
      'messageStore',
      'proactiveBroadcaster',
      'awakenedLeaseMs: resolvePresentLoopLeaseMs(process.env.CAT_CAFE_F255_AWAKENED_LEASE_MS)',
    ]) {
      assert.ok(wiring.includes(requiredPort), `F255 production bootstrap is missing ${requiredPort}`);
    }
  });

  it('populates CatRegistry before F255 restores persisted cat-life projections', () => {
    const templateResolution = source.indexOf('const templatePath = resolveRuntimeCatTemplatePath();');
    const catalogRead = source.indexOf('const catConfig = loadRuntimeCatConfig(templatePath);');
    const registryPopulation = source.indexOf('registerCatalogSnapshot(');
    const autoDreamBootstrap = source.indexOf('await bootstrapAutoDream({');

    assert.notEqual(templateResolution, -1, 'production startup must resolve its runtime template source');
    assert.notEqual(catalogRead, -1, 'production startup must read the catalog from that template');
    assert.notEqual(registryPopulation, -1, 'production startup must populate CatRegistry');
    assert.notEqual(autoDreamBootstrap, -1, 'F255 bootstrap must remain discoverable');
    assert.ok(templateResolution < catalogRead, 'runtime template resolution must precede catalog read');
    assert.ok(catalogRead < registryPopulation, 'catalog read must precede CatRegistry population');
    assert.ok(
      registryPopulation < autoDreamBootstrap,
      'persisted cat-life projections resolve their cat during F255 bootstrap, so CatRegistry must already be populated',
    );
  });

  it('delivers sealed sessions to declared hooks before reconciling the owner cue feed', () => {
    const dispatch = source.indexOf('dispatchSessionSealed(lifecycleHooks, { ...event');
    const reconcile = source.indexOf(
      'if (event.ownerUserId === privateUserId) await autoDream.reconcileReflectionCues(event.catId);',
    );
    assert.ok(dispatch >= 0 && reconcile > dispatch);
    assert.match(source, /const pluginRuntime = cloudConversations\.createRuntime\(\{[\s\S]*?lifecycleHooks,/);
  });

  it('reads and acknowledges F271 cue delivery through the private Plugin feed', () => {
    const feed = source.slice(source.indexOf('reflectionCueFeed: {'), source.indexOf('memoryProvider.onPluginReady('));
    for (const operation of ['reflection.ledger.pending', 'reflection.ledger.deliver']) {
      assert.ok(feed.includes("{ operation: '" + operation + "',"));
      assert.ok(feed.includes("reflectionLedgerResults['" + operation + "']"));
    }
    assert.ok(feed.includes('memoryProvider.isReady()'));
    const callerScope = source.indexOf('const reflectionCueScope = ');
    const autoDream = source.indexOf('const autoDream = await bootstrapAutoDream({');
    assert.match(source.slice(callerScope, autoDream), /privateOwnerAccess: true/);
    assert.match(feed, /privateUserId,\s*reflectionCueScope\(signal\),/);
  });

  it('refuses to hydrate legacy pack delegates to the F255-owned Present Loop', () => {
    const packHydration = source.slice(
      source.indexOf('// F139 Phase 3B: Hydrate pack templates'),
      source.indexOf('// F139 Phase 3A: Hydrate dynamic tasks'),
    );
    const guard = packHydration.indexOf('isF255PresentLoopBuiltinRef(def.builtinTemplateRef)');
    const registration = packHydration.indexOf('templateRegistry.register({');
    assert.notEqual(guard, -1, 'pack hydration must recognize Present Loop delegates');
    assert.ok(guard < registration, 'the F255 delegate guard must run before runtime registration');
  });
});
