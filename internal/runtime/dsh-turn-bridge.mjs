import { realpathSync } from 'node:fs'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import { createInterface } from 'node:readline'
import { PassThrough, Readable, Writable } from 'node:stream'

export const name = 'clowder-dsh-turn'
export const inject = ['acpAppStartup', 'permissionPresets', 'sandboxPolicy']

function textOf(content) {
  return [content].flat().filter(b => b?.type === 'text').map(b => b.text).join('').replace(/\r\n/g, '\n')
}

function safeRealpath(path) {
  try { return realpathSync(path) } catch { return path }
}

function resolveOptional(req, specifier) {
  try { return req.resolve(specifier) } catch (err) {
    if (err?.code === 'MODULE_NOT_FOUND' || err?.code === 'ERR_PACKAGE_PATH_NOT_EXPORTED') return ''
    throw err
  }
}

async function importFromTree(treeImport, specifier) {
  if (!treeImport) return undefined
  try { return await treeImport(specifier) } catch (err) {
    if (err?.code === 'ERR_MODULE_NOT_FOUND') return undefined
    throw err
  }
}

export async function loadAcpModules(ctx, entry = process.argv[1]) {
  const treeImport = ctx?.fiber?.entry?.parent?.tree?.import?.bind(ctx.fiber.entry.parent.tree)
  const resolvedEntry = entry ? safeRealpath(entry) : ''
  let acpAnchor = ''
  let acpPath = ''
  let sdkPath = ''
  if (resolvedEntry) {
    const hostRequire = createRequire(resolvedEntry)
    acpPath = resolveOptional(hostRequire, '@deepseek-ai/dsh-acp')
    acpAnchor = resolveOptional(hostRequire, '@deepseek-ai/dsh-acp/package.json') || acpPath
    if (acpAnchor) {
      acpAnchor = safeRealpath(acpAnchor)
      sdkPath = resolveOptional(createRequire(acpAnchor), '@agentclientprotocol/sdk')
    }
  }
  const acp = acpPath ? await import(pathToFileURL(acpPath).href) : await importFromTree(treeImport, '@deepseek-ai/dsh-acp')
  if (!acp) throw new Error(`DSH ACP package "@deepseek-ai/dsh-acp" not found (entry: ${resolvedEntry || 'unknown'})`)
  const sdk = sdkPath ? await import(pathToFileURL(sdkPath).href) : await importFromTree(treeImport, '@agentclientprotocol/sdk')
  if (typeof sdk?.ndJsonStream !== 'function') {
    throw new Error(`DSH ACP dependency "@agentclientprotocol/sdk" not found (from: ${acpAnchor || resolvedEntry || 'unknown'})`)
  }
  return { acp, ndJsonStream: sdk.ndJsonStream }
}

export function createCompactionForwarder({ getSessionId, send }) {
  const summaries = new Map()
  return {
    reset() {
      summaries.clear()
    },
    handle(session, event) {
      const sid = getSessionId()
      if (!sid || (session?.header?.id ?? session?.id) !== sid) return
      const data = event?.data ?? {}
      const cid = typeof data.compactionId === 'string' ? data.compactionId : ''
      if (event?.type === 'compaction/start') {
        send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: sid,
            update: { sessionUpdate: 'compaction_update', compactionId: cid, status: 'in_progress' },
          },
        })
        return
      }
      if (event?.type === 'compaction/summary') {
        const text = textOf(data.summary).trim()
        const tokensBefore = Number.isFinite(data.shadowedTokenCount) && data.shadowedTokenCount > 0 ? data.shadowedTokenCount : 0
        summaries.set(cid, { text, tokensBefore })
        return
      }
      if (event?.type === 'compaction/end') {
        const cached = summaries.get(cid)
        summaries.delete(cid)
        const err = typeof data.error === 'string' ? data.error.trim() : ''
        const update = err
          ? { sessionUpdate: 'compaction_update', compactionId: cid, status: 'failed', summary: null, error: err }
          : {
              sessionUpdate: 'compaction_update',
              compactionId: cid,
              status: 'completed',
              summary: cached?.text ? [{ type: 'text', text: cached.text }] : null,
              ...(cached?.tokensBefore > 0 ? { _meta: { tokensBefore: cached.tokensBefore } } : {}),
            }
        send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update } })
      }
    },
  }
}

export async function apply(ctx, { provider = "deepseek-official", model = "deepseek-flash" } = {}) {
  const { acp, ndJsonStream } = await loadAcpModules(ctx)
  const incoming = new PassThrough()
  const outgoing = new PassThrough()
  const stream = ndJsonStream(Writable.toWeb(outgoing), Readable.toWeb(incoming))

  // Clowder launches one ACP process per prompt. Ignore internal user-role messages.
  let prompt
  const compaction = createCompactionForwarder({
    getSessionId: () => prompt?.sessionId,
    send: msg => process.stdout.write(JSON.stringify(msg) + '\n'),
  })
  function finish() {
    compaction.reset()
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
    compaction.handle(session, event)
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
