import assert from 'node:assert/strict'
import test from 'node:test'
import { installSessionPermissions } from './dsh-turn-bridge.mjs'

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
