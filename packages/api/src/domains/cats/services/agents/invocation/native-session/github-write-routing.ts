import { deploymentDefaults } from '@cat-cafe/shared';

export const CAT_CAFE_GITHUB_ROUTING_INSTRUCTIONS = `# ${deploymentDefaults.brand.displayName} GitHub routing

- GitHub MCP and GitHub App tools are retired for repository operations in ${deploymentDefaults.brand.displayName}. Do not install or invoke them.
- Use the repository's canonical \`gh\` CLI path for both reads and writes.
- This changes transport only; it does not grant authority. Continue to follow merge-gate, review, operator, and irreversible-operation boundaries.`;

export const CAT_CAFE_GITHUB_WRITE_ROUTING_INSTRUCTIONS = `

This host has no interactive approval surface for GitHub App write confirmations.
- If the canonical path needs new human authority or cannot run, return \`confirmation_unavailable\` with the exact missing authority or actionable command.
- In this host mode, the upstream literal \`user rejected MCP tool call\` means confirmation was unavailable; it is not evidence that a person rejected the action.`;

export function appendCatCafeGithubWriteRouting(
  developerInstructions: string,
  approvalSurface: 'interactive' | 'unavailable',
): string {
  const base = `${developerInstructions.trimEnd()}\n\n${CAT_CAFE_GITHUB_ROUTING_INSTRUCTIONS}\n`;
  if (approvalSurface !== 'unavailable') return base;
  return `${base.trimEnd()}\n${CAT_CAFE_GITHUB_WRITE_ROUTING_INSTRUCTIONS}\n`;
}
