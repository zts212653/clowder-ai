import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import type { ToolsetEnv } from '@cat-cafe/mcp-server/dist/member-gateway.js';
import { REVIEWED_MCP_SHA256 } from '@cat-cafe/mcp-server/dist/reviewed-tool-pin.js';
import type { FastifyBaseLogger, FastifyInstance } from 'fastify';
import type { ApprovalProducerRuntimeBindings } from './domains/approval-hub/ApprovalProducerRegistry.js';

// Host release inputs. Never read an executable adapter, hash or path from the runtime plugin catalog.
// Each review covers a separate pair of deterministic artifacts. Missing either half fails closed.
const pins = {
  api: 'ecd60ae82b8fb05d711c437c451a1b87f3ba64287ade5a89310592f2fca9e89c',
  'mcp-server': REVIEWED_MCP_SHA256,
};
type Owner = { activationSignal(): AbortSignal | undefined };
type Register = (app: FastifyInstance, ports: Record<string, unknown>) => Promise<void>;
type Tools = NonNullable<ToolsetEnv['contribution']>;
type Adapters = {
  approvals: ApprovalProducerRuntimeBindings;
  registerBrowser: Register;
  registerCallbacks: Register;
  tools: Omit<Tools, 'current'>;
};

// Bind the offline producer receipt to this exact API artifact. Neither the receipt nor its IDs
// are used for registration. Missing or additional providers invalidate the pair.
export function verifyReviewedApprovalIds(producerIds: readonly string[]) {
  const ids = [...producerIds].sort();
  const digest = createHash('sha256')
    .update(JSON.stringify({ api: pins.api, ids }))
    .digest('hex');
  if (digest !== '72cdf64b956c4bfe1a6c8a742d1a2176cd370713986eddd2a4b3a53d0d797caa') {
    throw new Error('Unreviewed approval producer set');
  }
}

async function verified(name: keyof typeof pins): Promise<string> {
  const bytes = await readFile(new URL('../../../../integrations/' + name + '.mjs', import.meta.url));
  if (createHash('sha256').update(bytes).digest('hex') !== pins[name]) throw new Error('Unreviewed contribution');
  // Resolve peer imports from the Host installation, never from a user-writable plugin directory.
  // Import precisely the bytes checked above so replacement after verification cannot change the code.
  const source = bytes.toString('utf8').replace(/"paired:([^"]+)"/g, (_token, key: string) => {
    const url = key.startsWith('./')
      ? new URL('../../' + name + '/dist/' + key.slice(2), import.meta.url).href
      : import.meta.resolve(key);
    return JSON.stringify(url);
  });
  return 'data:text/javascript;base64,' + Buffer.from(source).toString('base64');
}

export async function loadReviewedContributions(owner: Owner, log: Pick<FastifyBaseLogger, 'warn'>) {
  let bundle: Adapters | undefined;
  try {
    const pair = await Promise.all([verified('api'), verified('mcp-server')]);
    const [http, tools] = await Promise.all(pair.map((url) => import(url)));
    const approvals: ApprovalProducerRuntimeBindings = http.approvals(owner);
    verifyReviewedApprovalIds(Object.keys(approvals));
    for (const [id, binding] of Object.entries(approvals)) {
      if (binding.adapter.featureId !== id || typeof binding.available !== 'function') {
        throw new Error('Invalid optional approval binding');
      }
    }
    bundle = {
      approvals,
      registerBrowser: http.registerBrowser,
      registerCallbacks: http.registerCallbacks,
      tools,
    };
  } catch (error) {
    const failure = error as Error & { code?: string };
    log.warn({ code: failure.code ?? failure.name }, 'Optional adapters unavailable');
  }
  const mount =
    (key: 'registerBrowser' | 'registerCallbacks'): Register =>
    async (app, ports) => {
      if (!bundle) return;
      const register = bundle[key];
      await app.register(async (scoped) => {
        // Capture one activation per request. A previous instance can never write through a replacement.
        const requests = new WeakMap<object, AbortSignal>();
        scoped.addHook('onRequest', async (request, reply) => {
          const signal = owner.activationSignal();
          if (!signal || signal.aborted) return reply.code(404).send({ error: 'Not Found' });
          requests.set(request, signal);
        });
        scoped.addHook('preHandler', async (request, reply) => {
          const signal = requests.get(request);
          if (!signal || signal.aborted || signal !== owner.activationSignal())
            return reply.code(404).send({ error: 'Not Found' });
        });
        await register(scoped, ports);
      });
    };
  return {
    approvals: () => bundle?.approvals ?? {},
    browser: mount('registerBrowser'),
    callbacks: mount('registerCallbacks'),
    tools(): Tools | undefined {
      const signal = owner.activationSignal();
      if (!bundle || !signal || signal.aborted) return undefined;
      return { ...bundle.tools, current: () => !signal.aborted && signal === owner.activationSignal() };
    },
  };
}
