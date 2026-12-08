import { readFile, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { agentAdapterLaunchPlanSchema } from '@clowder-ai/agent-contract';
import { openDeclaredAgentConnection } from '../../src/domains/plugin/declared/agent-adapter/launch/agent-opening-process.js';
import { createDshConnectionDiagnostic } from '../../src/routes/agent-adapters/dsh-connection-diagnostic.js';

/** The opt-in installed CLI checks need the paired built signed helper as well. */
export async function nativeDshDiagnosticFixture() {
  const root = process.env.TEST_DSH_DIAGNOSTIC_PACKAGE_ROOT;
  if (!root) throw Error('Set TEST_DSH_DIAGNOSTIC_PACKAGE_ROOT to the paired built agent-dsh package');
  const packageRoot = await realpath(root);
  const manifest = JSON.parse(await readFile(join(packageRoot, 'agent-adapter-v2.json'), 'utf8'));
  const plan = agentAdapterLaunchPlanSchema.parse(
    manifest.adapters[0].launchPlan.find((item: { diagnosticOnly?: true }) => item.diagnosticOnly),
  );
  return createDshConnectionDiagnostic((_ref, options) => openDeclaredAgentConnection({ plan, packageRoot }, options));
}
