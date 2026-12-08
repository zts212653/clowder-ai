import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';

const model = z.string().min(1).max(512).optional().catch(undefined);
const effort = z.enum(['auto', 'low', 'medium', 'high', 'xhigh', 'max']).optional().catch(undefined);
const environment = z.object({
  ANTHROPIC_MODEL: model,
  CLAUDE_CODE_EFFORT_LEVEL: effort,
});
const settingsSchema = z.object({
  model,
  effortLevel: effort,
  env: environment.optional().catch(undefined),
  modelSettings: z
    .record(z.string(), z.object({ effortLevel: effort }).catch({}))
    .optional()
    .catch(undefined),
});

async function readSettings(path: string) {
  try {
    const configured = settingsSchema.safeParse(JSON.parse(await readFile(path, 'utf8')));
    return configured.success ? configured.data : {};
  } catch {
    return {};
  }
}

/** Display preferences only. The subprocess never receives user files, extra environment or hooks. */
export async function readClaudeCatalogConfiguration(cwd: string) {
  const user = process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude');
  const settings = await Promise.all(
    [join(cwd, '.claude/settings.local.json'), join(cwd, '.claude/settings.json'), join(user, 'settings.json')].map(
      readSettings,
    ),
  );
  const env = environment.parse(process.env);
  return {
    settings,
    environmentDefaults: { model: env.ANTHROPIC_MODEL, effort: env.CLAUDE_CODE_EFFORT_LEVEL },
  };
}
