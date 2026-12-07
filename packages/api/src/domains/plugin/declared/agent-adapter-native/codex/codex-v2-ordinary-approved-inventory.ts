const ambientNames = ['codex_app', 'codex_apps', 'cua_repl', 'magpie-artifacts', 'node_repl', 'magpie-memory'];
const nodeReplToolNames = ['js', 'js_add_node_module_dir', 'js_reset', 'turn_ended'];

/** Native ambient commands stay disabled. A separately approved project Node REPL can replace its Desktop entry. */
export function projectNodeReplMcp(
  hasProjectNodeRepl: boolean,
  definitions: readonly {
    name: string;
    commandAndArgsOnly: boolean;
    verifiedDesktopNodeRepl?: boolean;
  }[],
) {
  if (
    definitions.some(
      ({ name, commandAndArgsOnly, verifiedDesktopNodeRepl }) =>
        !ambientNames.includes(name) ||
        (name === 'node_repl' && !verifiedDesktopNodeRepl) ||
        (name.startsWith('magpie-') && !commandAndArgsOnly),
    )
  )
    return;
  return {
    inventory: hasProjectNodeRepl ? [{ name: 'node_repl', toolNames: nodeReplToolNames }] : [],
    disabled: ambientNames.filter((name) => !hasProjectNodeRepl || name !== 'node_repl'),
  };
}
