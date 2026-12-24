import { createRequire } from 'node:module'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { createInterface } from 'node:readline'
import { PassThrough, Readable, Writable } from 'node:stream'

export const name = 'clowder-dsh-turn'
export const inject = ['acpAppStartup', 'permissionPresets', 'sandboxPolicy']

function textOf(content) {
  return [content].flat().filter(b => b?.type === 'text').map(b => b.text).join('').replace(/\r\n/g, '\n')
}

export async function apply(ctx, { nativeScope, provider = "deepseek-official", model = "deepseek-v4-flash" }) {
  const require = createRequire(join(nativeScope, 'dsh-acp/package.json'))
  const acp = await import(pathToFileURL(join(nativeScope, 'dsh-acp/lib/index.js')).href)
  const { ndJsonStream } = await import(pathToFileURL(require.resolve('@agentclientprotocol/sdk')).href)
  const incoming = new PassThrough()
  const outgoing = new PassThrough()
  const stream = ndJsonStream(Writable.toWeb(outgoing), Readable.toWeb(incoming))

  // Clowder launches one ACP process per prompt. Ignore internal user-role messages.
  let prompt
  function finish() {
    prompt?.wake()
    prompt = undefined
  }
  ctx.on('agent/inbox/claimed', ({ agent, message, turn }) => {
    if (!prompt || prompt.agent || agent?.session?.id !== prompt.sessionId) return
    if (message?.role !== 'user' || message.source?.kind !== 'user') return
    if (!prompt.text || textOf(message.content) !== prompt.text || !Number.isSafeInteger(turn)) return
    Object.assign(prompt, { agent, turn })
    prompt.wake()
  })
  ctx.on('session/event', (session, event) => {
    if (prompt?.agent && (session?.header?.id ?? session?.id) === prompt.sessionId && event?.type === 'turn/end' &&
        event.data?.turn === prompt.turn) finish()
  })

  async function steer({ sessionId, deliveryId, text }) {
    const pending = prompt
    if (pending && !pending.agent && pending.sessionId === sessionId) {
      let timer
      await Promise.race([pending.ready, new Promise(resolve => { timer = setTimeout(resolve, 1500) })])
      clearTimeout(timer)
    }
    if (pending !== prompt || !prompt?.agent || prompt.sessionId !== sessionId)
      return { accepted: false, reason: 'no_active_turn' }
    if (!deliveryId || typeof text !== 'string' || !text.trim())
      return { accepted: false, reason: 'invalid_input' }
    try {
      prompt.agent.steer({ role: 'user', id: deliveryId, content: [{ type: 'text', text }], source: { kind: 'user' } })
      return { accepted: true, nativeTurnId: prompt.turn, deliveryId }
    } catch (err) {
      return { accepted: false, reason: String(err) }
    }
  }

  const reader = createInterface({ input: process.stdin })
  reader.on('line', line => {
    let msg
    try { msg = JSON.parse(line) } catch { return incoming.write(line + '\n') }
    const { id, method, params } = msg ?? {}
    const reply = result => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n')
    if (method === '_clowder/hello') return reply({ protocol: 1, steer: true })
    if (method === '_clowder/turn/steer') return steer(params ?? {}).then(reply, err => reply({ accepted: false, reason: String(err) }))
    if (method === 'session/prompt' && params?.sessionId) {
      finish()
      let wake
      const ready = new Promise(resolve => { wake = resolve })
      prompt = { id, sessionId: params.sessionId, text: textOf(params.prompt), ready, wake }
    }
    incoming.write(line + '\n')
  })
  reader.on('close', () => incoming.end())
  const output = createInterface({ input: outgoing })
  output.on('line', line => {
    let msg
    try { msg = JSON.parse(line) } catch { return process.stdout.write(line + "\n") }
    if (prompt && !msg?.method && msg?.id === prompt.id) finish()
    process.stdout.write(line + '\n')
  })
  output.on('close', () => { finish(); incoming.end() })
  ctx.effect(() => () => { finish(); reader.close(); output.close(); incoming.end() }, 'clowder-dsh.stdio')
  installSessionPermissions(ctx)
  await ctx.plugin(acp, { stream, provider, model })
}

export function installSessionPermissions(ctx) {
  // Run after DSH's prepended preset initializer, including on resume.
  ctx.on('agent/created', ({ agent: { session } }) => {
    const requested = process.env.DSH_PERMISSION_MODE
    const mode = process.platform === 'win32' || !requested?.trim() ? 'danger-full-access' : requested
    ctx.permissionPresets.set(session, mode)
    if (ctx.sandboxPolicy.resolve({ session }).mode !== mode) {
      throw new Error('DSH session permission mode mismatch')
    }
  })
}
