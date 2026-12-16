import { readFileSync } from 'node:fs';
import path from 'node:path';
import { expect, it } from 'vitest';
import { parse as parseYaml } from 'yaml';

const PDL_DIR = path.resolve(process.cwd(), 'public/pdl');
const THEME_DIR = path.join(PDL_DIR, 'themes/default');

interface DialogBlock {
  type: string;
  layout?: string;
  span?: string;
}

interface GuideTheme {
  pdl: {
    modules: Array<{
      id: string;
      popups?: Record<string, { at?: string }>;
      views?: Record<string, { blocks?: DialogBlock[] }>;
    }>;
  };
}

it('opens the collaboration demo in a centered stage instead of a full-screen dialog', () => {
  const theme = parseYaml(readFileSync(path.join(THEME_DIR, 'theme.yaml'), 'utf8')) as GuideTheme;
  const guide = theme.pdl.modules.find((module) => module.id === 'guide');
  expect(guide?.popups?.guide.at).toBe('center');
  const dialog = guide?.views?.['guide.window'].blocks?.[0];
  expect(dialog).toMatchObject({ type: 'dialog' });
  expect(dialog).not.toHaveProperty('layout');
  expect(dialog).not.toHaveProperty('span');
  expect(readFileSync(path.join(PDL_DIR, 'library/css/controls.css'), 'utf8')).toContain(
    '[data-pop="guide"] .dialog',
  );
});

it('calls the entry and title “多 Agent 协作演示” in both languages', () => {
  const zh = JSON.parse(readFileSync(path.join(THEME_DIR, 'i18n/zh/chat.json'), 'utf8')) as {
    home: { guide: string };
  };
  const en = JSON.parse(readFileSync(path.join(THEME_DIR, 'i18n/en/chat.json'), 'utf8')) as {
    home: { guide: string };
  };
  expect(zh.home.guide).toBe('多 Agent 协作演示');
  expect(en.home.guide).toBe('Multi-agent collaboration demo');
});
