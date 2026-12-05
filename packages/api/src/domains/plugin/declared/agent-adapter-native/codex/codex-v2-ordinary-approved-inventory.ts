/** This Windows rollout approves only the measured native profile and exact host-owned tool sets.
 * Native MCP commands and their settings stay in the native profile. Digests use sorted tool identifiers.
 */
const approvedProfile = '93e2234a41e30298f0de2ec495124b2b2ba4ed7b68fd4bde0db7bb2247676314';
// The measured Desktop profile enters only the lane that suppresses ambient MCP.
const desktopSuppression = {
  profile: 'd56518d7dfd5d1fe4403059d37afe90ab8957ef03ed566c5a2b636cb90f58959',
  nodeRepl: 'b551b8a68f0f6abc97c22843328520b505e29fa72a6e6eb6a609df9e2db4e3b0',
};
const toolDigests = {
  codex_app: '4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945',
  codex_apps: 'e819ce4c2d282bf7adfe35181a9361cfe5f578627a500739173f8e72a03c4043',
  cua_repl: '51b122c9c53e17219468e43ac2078f3cf6515fd5a376fcdb8b57ca03c6e073db',
  'magpie-artifacts': '8af8b645e950edda28ff2a497bab4521f050c1e6f5e48458607ae22d080ad1cd',
  node_repl: 'ccb215e2fc2eb09ea28b7c7d0f1919bbd20c085b1ffdaf30234d1c10ea0d65af',
};

/** Suppress the measured profile's commands. A separately approved project binary can supply node_repl. */
export function projectNodeReplMcp(
  profileDigest: string,
  hasProjectNodeRepl: boolean,
  definitions: readonly {
    name: string;
    digest: string;
    commandAndArgsOnly: boolean;
    verifiedDesktopNodeRepl?: boolean;
  }[],
) {
  if (profileDigest === approvedProfile) return;
  const nodeRepl = definitions.find(({ name }) => name === 'node_repl');
  const knownNodeRepl =
    nodeRepl?.verifiedDesktopNodeRepl === true ||
    nodeRepl?.digest === 'de6ed57e33adb097d382fee198577ec95e14d0547004d4f2b3e5163f4236d4b2' ||
    (profileDigest === desktopSuppression.profile && nodeRepl?.digest === desktopSuppression.nodeRepl);
  if (
    !knownNodeRepl ||
    definitions.some(
      ({ name, commandAndArgsOnly }) =>
        name !== 'node_repl' && (!['magpie-artifacts', 'magpie-memory'].includes(name) || !commandAndArgsOnly),
    )
  )
    return;
  return {
    inventory: hasProjectNodeRepl ? [{ name: 'node_repl', toolInventorySha256: toolDigests.node_repl }] : [],
    disabled: [...Object.keys(toolDigests), 'magpie-memory'].filter(
      (name) => !hasProjectNodeRepl || name !== 'node_repl',
    ),
  };
}

export function approvedCodexNativeMcpInventory(profileDigest: string) {
  if (profileDigest !== approvedProfile) return;
  return Object.entries(toolDigests).map(([name, toolInventorySha256]) => ({
    name,
    toolInventorySha256,
    ...(name === 'codex_app' ? { optionalEmpty: true } : {}),
    ...(name === 'codex_apps' ? { allowStartingCached: true } : {}),
  }));
}
