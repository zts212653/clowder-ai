/** This Windows rollout approves only the measured native profile and exact host-owned tool sets.
 * Native MCP commands and their settings stay in the native profile. Digests use sorted tool identifiers.
 */
const approvedProfile = '93e2234a41e30298f0de2ec495124b2b2ba4ed7b68fd4bde0db7bb2247676314';
const toolDigests = {
  codex_app: '4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945',
  codex_apps: 'e819ce4c2d282bf7adfe35181a9361cfe5f578627a500739173f8e72a03c4043',
  cua_repl: '51b122c9c53e17219468e43ac2078f3cf6515fd5a376fcdb8b57ca03c6e073db',
  'magpie-artifacts': '8af8b645e950edda28ff2a497bab4521f050c1e6f5e48458607ae22d080ad1cd',
  node_repl: 'ccb215e2fc2eb09ea28b7c7d0f1919bbd20c085b1ffdaf30234d1c10ea0d65af',
};

/** Suppress the measured profile's commands. A separately approved project binary can supply node_repl. */
export function projectNodeReplMcp(profileDigest: string, hasProjectNodeRepl: boolean) {
  if (profileDigest !== 'b9f0f5a0cbc7b1f2310bde88bdc4431f62e7a9a1e13414038c45bb1593c2ecf5') return;
  return {
    inventory: hasProjectNodeRepl ? [{ name: 'node_repl', toolInventorySha256: toolDigests.node_repl }] : [],
    disabled: Object.keys(toolDigests).filter((name) => !hasProjectNodeRepl || name !== 'node_repl'),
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
