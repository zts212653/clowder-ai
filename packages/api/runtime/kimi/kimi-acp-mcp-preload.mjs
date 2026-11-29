import { realpathSync } from 'node:fs';
import { register } from 'node:module';
import { pathToFileURL } from 'node:url';

const entryArg = process.argv[1];
if (typeof entryArg === 'string' && entryArg.length > 0) {
  try {
    const resolved = realpathSync(entryArg);
    if (/(?:^|[/\\])dist[/\\]main\.mjs$/.test(resolved)) {
      const params = new URL(import.meta.url).searchParams;
      const policy = {
        mcpSupport: params.get('mcpSupport') !== '0',
      };
      register(new URL('./kimi-acp-mcp-hook.mjs', import.meta.url).href, {
        data: { targetUrl: pathToFileURL(resolved).href, policy },
      });
    }
  } catch {
    // Non-matching or unreadable entry — leave Kimi launch unmodified.
  }
}
