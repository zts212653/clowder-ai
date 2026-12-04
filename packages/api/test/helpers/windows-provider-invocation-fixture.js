import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';

let createScope;
globalThis.windowsProviderTerminalFixture = (options) => createScope(options);
const windowsHostUrl = new URL('../../dist/utils/windows-provider-host.js', import.meta.url);
const hostFixtureSource = [
  'export { bindWindowsProviderHostScope, waitForWindowsProviderFinalization } from ' +
    JSON.stringify(windowsHostUrl.href) +
    ';',
  'export const createWindowsProviderHostScope = (options) => globalThis.windowsProviderTerminalFixture(options);',
].join('\n');
const hostFixtureUrl = 'data:text/javascript,' + encodeURIComponent(hostFixtureSource);
// Exercise the Windows branch on any CI host while replacing only the native Job scope.
const hooks = registerHooks({
  resolve(specifier, context, nextResolve) {
    const resolved = nextResolve(specifier, context);
    if (context.parentURL?.endsWith('/invocation/invoke-single-cat.js') && resolved.url === windowsHostUrl.href) {
      return { url: hostFixtureUrl, shortCircuit: true };
    }
    return resolved;
  },
  load(url, context, nextLoad) {
    const loaded = nextLoad(url, context);
    if (url.endsWith('/invocation/invoke-single-cat.js')) {
      const source = loaded.source?.toString();
      const guard = /process\.platform === 'win32' &&(\s+)service\.windowsProviderHosts/;
      assert.match(source, guard);
      return { ...loaded, source: source.replace(guard, 'true &&$1service.windowsProviderHosts') };
    }
    return loaded;
  },
});
export const { invokeSingleCat } = await import(
  '../../dist/domains/cats/services/agents/invocation/invoke-single-cat.js'
);
hooks.deregister();

export function setWindowsJobScope(factory) {
  createScope = factory;
}
