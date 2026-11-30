import type { FastifyInstance } from 'fastify';
import type { MemoryPluginHost } from '../plugin/host-surface/memory/memory-plugin-host.js';
import type { IIndexBuilder } from './interfaces.js';

export async function registerProjectIndexStartup(
  app: FastifyInstance,
  builder: IIndexBuilder,
  provider?: MemoryPluginHost,
): Promise<() => Promise<void> | undefined> {
  const rebuild = async () => {
    const started = Date.now();
    try {
      const result = await builder.rebuild({
        deferThreadIndexing: true,
        deferDocumentEmbedding: true,
        onProgress: (phase, percent) =>
          app.log.info({ phase, percent, elapsedMs: Date.now() - started }, '[memory] startup project index progress'),
      });
      app.log.info(result, '[memory] startup project index rebuilt');
    } catch (error) {
      app.log.warn({ err: error }, '[memory] startup project index rebuild failed');
    }
  };
  let pending: Promise<void> | undefined;
  let closing = false;
  if (provider) {
    provider.onIndexWriterReady(() => {
      if (!closing) pending = rebuild();
    });
    app.addHook('onClose', async () => {
      closing = true;
      await pending;
    });
  } else {
    await rebuild();
  }
  return () => pending;
}
