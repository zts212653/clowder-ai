import { registerHooks } from 'node:module';

let createScope;
globalThis.windowsProviderTerminalFixture = (options) => createScope(options);
const windowsHostUrl = new URL('../../dist/utils/windows-provider-host.js', import.meta.url);
const unixHostUrl = new URL(
  '../../dist/domains/plugin/declared/agent-adapter-native/agent-adapter-platform-process.js',
  import.meta.url,
);
const hostFixtureSource = [
  'export { bindWindowsProviderHostScope, waitForWindowsProviderFinalization } from ' +
    JSON.stringify(windowsHostUrl.href) +
    ';',
  'export const createWindowsProviderHostScope = (options) => globalThis.windowsProviderTerminalFixture(options);',
].join('\n');
const hostFixtureUrl = 'data:text/javascript,' + encodeURIComponent(hostFixtureSource);
const unixFixtureUrl =
  'data:text/javascript,' +
  encodeURIComponent('export const createUnixProviderHostScope = globalThis.windowsProviderTerminalFixture;');
// Keep platform selection in production and substitute only the process ownership factories.
const hooks = registerHooks({
  resolve(specifier, context, nextResolve) {
    const resolved = nextResolve(specifier, context);
    if (context.parentURL?.endsWith('/invocation/invoke-single-cat.js')) {
      if (resolved.url === windowsHostUrl.href) return { url: hostFixtureUrl, shortCircuit: true };
      if (resolved.url === unixHostUrl.href) return { url: unixFixtureUrl, shortCircuit: true };
    }
    return resolved;
  },
});
export const { invokeSingleCat } = await import(
  '../../dist/domains/cats/services/agents/invocation/invoke-single-cat.js'
);
hooks.deregister();

export function setWindowsJobScope(factory) {
  createScope = factory;
}
