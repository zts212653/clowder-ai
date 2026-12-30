import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createCompactionForwarder, installSessionPermissions, loadAcpModules } from './dsh-turn-bridge.mjs'

function writePkg(dir, pkg, entryRel, code) {
  mkdirSync(join(dir, entryRel, '..'), { recursive: true })
  writeFileSync(join(dir, 'package.json'), JSON.stringify(pkg))
  writeFileSync(join(dir, entryRel), code)
}

function makeFakeAcp(baseDir, tag) {
  writePkg(
    join(baseDir, '@deepseek-ai', 'dsh-acp'),
    { name: '@deepseek-ai/dsh-acp', type: 'module', exports: { '.': { default: './lib/index.js' }, './package.json': './package.json' } },
    'lib/index.js',
    `export const tag = ${JSON.stringify(tag)}; export function apply() {}\n`,
  )
}

function makeFakeSdk(baseDir, tag) {
  writePkg(
    join(baseDir, '@agentclientprotocol', 'sdk'),
    { name: '@agentclientprotocol/sdk', type: 'module', exports: { '.': { import: './dist/acp.js', default: './dist/acp.js' } } },
    'dist/acp.js',
    `export function ndJsonStream() { return ${JSON.stringify(tag)} }\n`,
  )
}

test('DSH applies the preset after initialization and rejects an ineffective switch', t => {
  const original = process.env.DSH_PERMISSION_MODE
  function setMode(value) {
    if (value === undefined) delete process.env.DSH_PERMISSION_MODE
    else process.env.DSH_PERMISSION_MODE = value
  }
  t.after(() => setMode(original))
  const listeners = [({ agent }) => { agent.session.mode = 'workspace-write' }]
  const ctx = {
    on(event, listener, options) {
      if (event === 'agent/created') listeners[options?.prepend ? 'unshift' : 'push'](listener)
    },
    permissionPresets: { set(session, mode) { session.mode = mode } },
    sandboxPolicy: { resolve({ session }) { return { mode: session.mode } } },
  }
  installSessionPermissions(ctx)
  const session = {}
  const resume = () => listeners.forEach(listener => listener({ agent: { session } }))
  for (const value of ['workspace-write', undefined, '', '  ', 'danger-full-access']) {
    setMode(value)
    resume()
    assert.equal(session.mode, process.platform !== 'win32' && value === 'workspace-write' ? value : 'danger-full-access')
  }
  ctx.permissionPresets.set = () => {}
  assert.throws(resume)
  delete ctx.permissionPresets
  assert.throws(resume)
})

test('loadAcpModules resolves flat, nested npm, pnpm-isolated, and tree-fallback layouts', async t => {
  const root = mkdtempSync(join(tmpdir(), 'clowder-dsh-layout-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))

  // 1. Flat layout (hoisted node_modules)
  const flatEntry = join(root, 'flat', 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js')
  mkdirSync(join(flatEntry, '..'), { recursive: true })
  writeFileSync(flatEntry, '')
  makeFakeAcp(join(root, 'flat', 'node_modules'), 'flat')
  makeFakeSdk(join(root, 'flat', 'node_modules'), 'flat-sdk')
  const flat = await loadAcpModules(null, flatEntry)
  assert.equal(flat.acp.tag, 'flat')
  assert.equal(flat.ndJsonStream(), 'flat-sdk')

  // 2. Nested npm global layout (npm i -g @deepseek-ai/dsh)
  const nestedPkg = join(root, 'nested', 'node_modules', '@deepseek-ai', 'dsh')
  const nestedEntry = join(nestedPkg, 'lib', 'bin.js')
  mkdirSync(join(nestedEntry, '..'), { recursive: true })
  writeFileSync(nestedEntry, '')
  makeFakeAcp(join(nestedPkg, 'node_modules'), 'nested')
  makeFakeSdk(join(nestedPkg, 'node_modules'), 'nested-sdk')
  const nested = await loadAcpModules(null, nestedEntry)
  assert.equal(nested.acp.tag, 'nested')
  assert.equal(nested.ndJsonStream(), 'nested-sdk')

  // 3. pnpm-style isolated layout: dsh -> linked dsh-acp whose peer node_modules owns the SDK
  const pnpmDsh = join(root, 'pnpm', '.pnpm', 'dsh@1', 'node_modules', '@deepseek-ai', 'dsh')
  const pnpmEntry = join(pnpmDsh, 'lib', 'bin.js')
  mkdirSync(join(pnpmEntry, '..'), { recursive: true })
  writeFileSync(pnpmEntry, '')
  const pnpmAcpStore = join(root, 'pnpm', '.pnpm', 'dsh-acp@1', 'node_modules')
  makeFakeAcp(pnpmAcpStore, 'pnpm')
  makeFakeSdk(pnpmAcpStore, 'pnpm-sdk')
  const pnpmLinkParent = join(root, 'pnpm', '.pnpm', 'dsh@1', 'node_modules', '@deepseek-ai')
  symlinkSync(join(pnpmAcpStore, '@deepseek-ai', 'dsh-acp'), join(pnpmLinkParent, 'dsh-acp'), 'junction')
  const pnpm = await loadAcpModules(null, pnpmEntry)
  assert.equal(pnpm.acp.tag, 'pnpm')
  assert.equal(pnpm.ndJsonStream(), 'pnpm-sdk')

  // 4. Fallback to host loader tree.import (e.g. ESM-only package or custom embedder)
  const fallbackCtx = {
    fiber: {
      entry: {
        parent: {
          tree: {
            async import(spec) {
              if (spec === '@deepseek-ai/dsh-acp') return { tag: 'tree', apply() {} }
              if (spec === '@agentclientprotocol/sdk') return { ndJsonStream: () => 'tree-sdk' }
              throw Object.assign(new Error('not found'), { code: 'ERR_MODULE_NOT_FOUND' })
            },
          },
        },
      },
    },
  }
  const viaTree = await loadAcpModules(fallbackCtx, '')
  assert.equal(viaTree.acp.tag, 'tree')
  assert.equal(viaTree.ndJsonStream(), 'tree-sdk')
})

test('loadAcpModules reports the specific missing package and surfaces module load errors', async t => {
  const root = mkdtempSync(join(tmpdir(), 'clowder-dsh-err-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))

  const emptyEntry = join(root, 'empty', 'bin.js')
  mkdirSync(join(emptyEntry, '..'), { recursive: true })
  writeFileSync(emptyEntry, '')
  await assert.rejects(() => loadAcpModules(null, emptyEntry), /@deepseek-ai\/dsh-acp/)

  const noSdkEntry = join(root, 'nosdk', 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js')
  mkdirSync(join(noSdkEntry, '..'), { recursive: true })
  writeFileSync(noSdkEntry, '')
  makeFakeAcp(join(root, 'nosdk', 'node_modules', '@deepseek-ai', 'dsh', 'node_modules'), 'nosdk')
  await assert.rejects(() => loadAcpModules(null, noSdkEntry), /@agentclientprotocol\/sdk/)

  const brokenEntry = join(root, 'broken', 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js')
  mkdirSync(join(brokenEntry, '..'), { recursive: true })
  writeFileSync(brokenEntry, '')
  writePkg(
    join(root, 'broken', 'node_modules', '@deepseek-ai', 'dsh', 'node_modules', '@deepseek-ai', 'dsh-acp'),
    { name: '@deepseek-ai/dsh-acp', type: 'module', exports: { '.': { default: './lib/index.js' } } },
    'lib/index.js',
    'throw new Error("boom inside dsh-acp")\n',
  )
  await assert.rejects(() => loadAcpModules(null, brokenEntry), /boom inside dsh-acp/)
})

test('createCompactionForwarder translates DSH compaction events into ACP compaction_update notifications', () => {
  const sent = []
  let activeSid = 'sess-1'
  const fwd = createCompactionForwarder({ getSessionId: () => activeSid, send: msg => sent.push(msg) })

  // Ignore unrelated sessions
  fwd.handle({ id: 'other' }, { type: 'compaction/start', data: { compactionId: 'c0' } })
  assert.equal(sent.length, 0)

  // Normal start -> summary -> end lifecycle
  fwd.handle({ header: { id: 'sess-1' } }, { type: 'compaction/start', data: { compactionId: 'c1' } })
  fwd.handle({ id: 'sess-1' }, {
    type: 'compaction/summary',
    data: { compactionId: 'c1', summary: [{ type: 'text', text: 'Kept core context' }], shadowedTokenCount: 84000 },
  })
  fwd.handle({ id: 'sess-1' }, { type: 'compaction/end', data: { compactionId: 'c1' } })

  // Failure lifecycle
  fwd.handle({ id: 'sess-1' }, { type: 'compaction/start', data: { compactionId: 'c2' } })
  fwd.handle({ id: 'sess-1' }, { type: 'compaction/end', data: { compactionId: 'c2', error: 'summary call failed' } })

  assert.equal(sent.length, 4)
  assert.deepEqual(sent[0].params.update, { sessionUpdate: 'compaction_update', compactionId: 'c1', status: 'in_progress' })
  assert.deepEqual(sent[1].params.update, {
    sessionUpdate: 'compaction_update',
    compactionId: 'c1',
    status: 'completed',
    summary: [{ type: 'text', text: 'Kept core context' }],
    _meta: { tokensBefore: 84000 },
  })
  assert.deepEqual(sent[3].params.update, {
    sessionUpdate: 'compaction_update',
    compactionId: 'c2',
    status: 'failed',
    summary: null,
    error: 'summary call failed',
  })

  // reset clears cached summaries before next prompt
  fwd.handle({ id: 'sess-1' }, { type: 'compaction/summary', data: { compactionId: 'c3', summary: [{ type: 'text', text: 'stale' }], shadowedTokenCount: 1000 } })
  fwd.reset()
  fwd.handle({ id: 'sess-1' }, { type: 'compaction/end', data: { compactionId: 'c3' } })
  assert.deepEqual(sent[4].params.update, { sessionUpdate: 'compaction_update', compactionId: 'c3', status: 'completed', summary: null })
})
