import { textDigest } from './protocol.js';

/** This offline template is an opaque single insertion; rendering must not change any role byte. */
export function watcherRenderedRoleDigest(expected: string, rendered: string): string {
  if (rendered !== expected) throw new Error('watcher_rendered_role_mismatch');
  return textDigest(rendered);
}

/** Hash the final developer argument, including the provider's common appendix, before native spawn. */
export function watcherDeveloperInstructionsDigest(args: readonly string[], rendered: string): string {
  const entries = args.filter((arg) => arg.startsWith('developer_instructions='));
  const entry = entries[0];
  if (entries.length !== 1 || entry === undefined) throw new Error('watcher_developer_argument_unobserved');
  const value: unknown = JSON.parse(entry.slice('developer_instructions='.length));
  if (typeof value !== 'string' || !(value === rendered || value.startsWith(`${rendered}\n`)))
    throw new Error('watcher_developer_argument_mismatch');
  return textDigest(value);
}
