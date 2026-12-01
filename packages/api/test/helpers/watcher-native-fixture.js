import { spawnSync } from 'node:child_process';
export const nativeWatcherAvailable =
  spawnSync('codex', ['--version'], { timeout: 5000, windowsHide: true, encoding: 'utf8' }).status === 0;

import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify from 'fastify';
import { CodexAgentService } from '../../dist/domains/cats/services/agents/providers/CodexAgentService.js';
import { createDirectAgentCarrierSession } from '../../dist/domains/cats/services/agents/providers/DirectAgentCarrierSession.js';
import { watcherSessionChainKey } from '../../dist/domains/cats/services/session/session-scope.js';
import { TranscriptWriter } from '../../dist/domains/cats/services/session/TranscriptWriter.js';
import { runWatcherInvocation } from '../../dist/domains/concierge/watcher/watcher-invocation.js';
import { watcherCallbackRoutes } from '../../dist/routes/watcher-callbacks.js';

export async function watcherNativeFixture(w, fixtureOptions = {}) {
  const oldImplementation = Boolean(fixtureOptions.invoke);
  const root = await mkdtemp(join(tmpdir(), 'f335-watcher-consumer-'));
  const savedEnv = Object.fromEntries(['CODEX_HOME', 'CAT_CAFE_DATA_DIR'].map((key) => [key, process.env[key]]));
  const requests = [],
    enqueues = [];
  const app = Fastify();
  const nativeSessions = new Set();
  app.addHook('onClose', async () => {
    await Promise.all([...nativeSessions].map((session) => session.close()));
  });
  const state = { tools: 0, mode: 'normal', quiet: false, entered: undefined };
  let received;
  const hang = new Promise((resolve) => {
    received = resolve;
  });
  let cleanup;
  async function close() {
    received();
    try {
      await app.close();
    } finally {
      try {
        await cleanup?.();
      } finally {
        for (const [key, value] of Object.entries(savedEnv)) {
          if (value === undefined) delete process.env[key];
          else process.env[key] = value;
        }
        await rm(root, { recursive: true, force: true });
      }
    }
  }
  try {
    process.env.CODEX_HOME = join(root, 'codex');
    process.env.CAT_CAFE_DATA_DIR = join(root, 'data');
    await mkdir(process.env.CODEX_HOME);
    app.post('/v1/responses', async (request, reply) => {
      const body = request.body;
      const wire = JSON.stringify(body);
      requests.push({ body, wire });
      if (await fixtureOptions.respond?.({ request, reply, requests, state })) return;
      state.entered?.();
      if (state.mode === 'hang') {
        await hang;
        return reply.code(503).send({ error: 'fixture stopped' });
      }
      const round = /RAW_INCREMENT_(\d+)/u.exec(wire)?.[1] ?? '0';
      const frontier = /本轮 frontier=([^；]+)/u.exec(wire)?.[1];
      const toolReturns = (body.input ?? []).filter(
        (item) => item.type === 'function_call_output' || item.type === 'custom_tool_call_output',
      ).length;
      const plan = state.toolPlan?.[toolReturns];
      const useTool = toolReturns < (state.toolPlan?.length ?? state.tools);
      const sourceMessageId = /sourceMessageId=([^。]+)/u.exec(wire)?.[1];
      const toolArgs = useTool
        ? ((typeof plan?.args === 'function' ? await plan.args({ body, wire }) : plan?.args) ?? {
            sentence: `这里有一条具体先例，请回看原话。${state.argumentPadding ?? ''}`,
            sourceMessageId,
          })
        : undefined;
      const toolName = plan?.name ?? 'cat_cafe_watcher_nudge';
      const output =
        useTool && state.codeMode
          ? [
              {
                type: 'custom_tool_call',
                id: `item-${requests.length}`,
                call_id: `call-${round}-${toolReturns}`,
                namespace: 'functions',
                name: 'exec',
                input: [
                  'text({process:typeof process,require:typeof require,fetch:typeof fetch,shell:typeof tools.exec_command,patch:typeof tools.apply_patch,spawn:typeof tools.spawn_agent});',
                  'text({toolNames:ALL_TOOLS.map(entry=>entry.name).sort()});',
                  state.codeModeProbe ?? '',
                  `const entry=ALL_TOOLS.find(x=>x.name===${JSON.stringify(toolName)}||x.name.endsWith('__'+${JSON.stringify(toolName)}));`,
                  `text(await tools[entry.name](${JSON.stringify(toolArgs)}));`,
                ].join(''),
                status: 'completed',
              },
            ]
          : useTool
            ? [
                {
                  type: 'function_call',
                  id: `item-${requests.length}`,
                  call_id: `call-${round}-${toolReturns}`,
                  name: toolName,
                  arguments: JSON.stringify(toolArgs),
                  status: 'completed',
                },
              ]
            : [
                {
                  type: 'message',
                  id: `message-${requests.length}`,
                  role: 'assistant',
                  status: 'completed',
                  content: [
                    {
                      type: 'output_text',
                      text: JSON.stringify({
                        v: 1,
                        notes: `saved-note-${round}${state.notePadding ?? ''}`,
                        consumedThrough: state.invalidCheckpoint ? 'not-the-delivered-window' : frontier,
                        outcome: state.tools && !state.quiet ? 'nudged' : 'quiet',
                      }),
                    },
                  ],
                },
              ];
      if (plan?.nativeCall) {
        output.splice(0, output.length, {
          id: `item-${requests.length}`,
          call_id: `call-${round}-${toolReturns}`,
          status: 'completed',
          ...plan.nativeCall,
        });
      }
      if (state.reasoningPadding)
        output.unshift({
          type: 'reasoning',
          id: `reasoning-${requests.length}`,
          summary: [{ type: 'summary_text', text: state.reasoningPadding }],
          encrypted_content: Buffer.from(state.reasoningPadding).toString('base64'),
        });
      reply.hijack();
      reply.raw.writeHead(200, { 'content-type': 'text/event-stream' });
      const id = `fixture-${requests.length}`;
      for (const [type, payload] of [
        ['response.created', { response: { id, status: 'in_progress', output: [] } }],
        ...output.flatMap((item, index) => [
          ['response.output_item.added', { output_index: index, item }],
          ['response.output_item.done', { output_index: index, item }],
        ]),
        [
          'response.completed',
          {
            response: {
              id,
              status: 'completed',
              model: body.model,
              output,
              ...(state.reportUsage === false
                ? {}
                : {
                    usage: {
                      input_tokens: 10,
                      output_tokens: 2,
                      total_tokens: 12,
                      input_tokens_details: { cached_tokens: 3 },
                    },
                  }),
            },
          },
        ],
      ])
        reply.raw.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...payload })}\n\n`);
      reply.raw.end();
    });
    await app.register(watcherCallbackRoutes, {
      ...w,
      queue: {
        async enqueueExistingMessageDurable(_store, id, input) {
          enqueues.push({ id, input });
        },
      },
      maySpeak: async () => !state.quiet,
      publish() {},
    });
    cleanup = await fixtureOptions.configure?.({ app, root, state });
    await app.listen({ host: '127.0.0.1', port: 0 });
    const apiUrl = app.listeningOrigin;
    const native = new CodexAgentService({
      catId: 'codex',
      carrierMode: 'app_server',
      // Keep the local fake endpoint independent of an installed legacy cat profile.
      model: fixtureOptions.model ?? 'gpt-5.3-codex',
    });
    const service = {
      boundedWatcherSessionCapability: () => native.boundedWatcherSessionCapability(),
      async *invoke(prompt, options) {
        for await (const event of native.invoke(prompt, {
          ...options,
          // The prior implementation did not own the new request boundary's lifecycle. RED loads that exact
          // implementation with its original direct fixture transport, rather than leaking a new proxy it cannot close.
          boundedWatcher: {
            ...options.boundedWatcher,
            ...(oldImplementation ? { configureProvider: async () => ({}) } : {}),
            beforeTurn: async (input) => {
              state.nativeClient = input.client;
              return options.boundedWatcher.beforeTurn(input);
            },
          },
          workingDirectory: root,
          agentCarrierSessionFactory: async (sessionOptions) => {
            let carrierOptions = fixtureOptions.providerId
              ? {
                  ...sessionOptions,
                  args: sessionOptions.args.map((arg) =>
                    arg
                      .replace(/^model_provider="custom"$/, `model_provider="${fixtureOptions.providerId}"`)
                      .replace(/^model_providers\.custom\./, `model_providers.${fixtureOptions.providerId}.`),
                  ),
                }
              : sessionOptions;
            // Match an account with code mode enabled; the watcher must still own its host policy.
            if (state.codeMode) {
              carrierOptions = {
                ...carrierOptions,
                args: [...carrierOptions.args, '--enable', 'code_mode', '--enable', 'code_mode_only'],
              };
            }
            const wire = await createDirectAgentCarrierSession(carrierOptions, {
              executionOwner: options.auditContext
                ? {
                    executionId: options.auditContext.executionId,
                    invocationId: options.auditContext.invocationId,
                    threadId: options.auditContext.threadId,
                    userId: options.auditContext.userId,
                    catId: options.auditContext.catId,
                  }
                : undefined,
            });
            // The provider and fixture await the same close, including an
            // already-started shutdown after a failed native resume.
            const close = wire.close.bind(wire);
            let closing;
            wire.close = () => (closing ??= close());
            nativeSessions.add(wire);
            state.nativeSupervisorPid = wire.pid;
            (state.nativeLaunchPids ??= []).push(wire.pid);
            return wire;
          },
          callbackEnv: {
            ...options.callbackEnv,
            CODEX_AUTH_MODE: 'api_key',
            OPENAI_API_KEY: 'fixture-only',
            OPENAI_BASE_URL: `${apiUrl}/v1`,
            ...(state.nativeEnv ?? {}),
          },
        })) {
          if (event.type === 'error') throw new Error(JSON.stringify(event));
          yield event;
        }
      },
    };
    const transcript = new TranscriptWriter({ dataDir: process.env.CAT_CAFE_DATA_DIR });
    const owners = { ...w, transcript, apiUrl, maySpeak: async () => !state.quiet };
    async function run(source, signal) {
      const session = await w.sessions.getOrCreateActive({
        userId: source.userId,
        threadId: source.threadId,
        catId: 'codex',
        sessionPurpose: 'watcher',
        chainKey: watcherSessionChainKey(source.userId, 'codex', source.threadId),
      });
      await (fixtureOptions.invoke ?? runWatcherInvocation)(owners, {
        session,
        source,
        service,
        quiet: state.quiet,
        signal,
      });
      return w.sessions.get(session.id);
    }
    return {
      root,
      apiUrl,
      app,
      owners,
      service,
      state,
      requests,
      enqueues,
      run,
      releaseResponses: received,
      close,
    };
  } catch (error) {
    try {
      await close();
    } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], 'Watcher fixture initialization and cleanup failed', {
        cause: error,
      });
    }
    throw error;
  }
}
