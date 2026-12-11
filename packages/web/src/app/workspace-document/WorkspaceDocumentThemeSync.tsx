'use client';

import { useEffect } from 'react';
import {
  type HostThemeSnapshot,
  resolveThemeSourceDocument,
  subscribeHostTheme,
} from '@/components/workbench/host-theme-tokens';

export function applyWorkspaceDocumentTheme(snapshot: HostThemeSnapshot, currentDoc: Document = document): void {
  // A standalone tab is its own theme source. Writing the snapshot back onto its root makes
  // resolveMode()/computed styles prefer that copy over later prefers-color-scheme changes.
  // Only forward tokens across a host/iframe boundary.
  if (resolveThemeSourceDocument(currentDoc) === currentDoc) return;
  const root = currentDoc.documentElement;
  const { mode, tokens } = snapshot;
  root.dataset.theme = mode;
  root.style.colorScheme = mode;

  for (const [name, value] of Object.entries(tokens)) {
    root.style.setProperty(name, value);
  }

  const surface = tokens['--bg-page'];
  const elevated = tokens['--bg-group'] || tokens['--bg-raised'] || surface;
  const sunken = tokens['--bg-field'] || tokens['--bg-nav'] || surface;
  const text = tokens['--fg'] || tokens['--fg-strong'];
  const textStrong = tokens['--fg-strong'] || text;
  const muted = tokens['--fg-muted'];
  const accent = tokens['--accent-fg'] || tokens['--accent'];
  const accentHover = tokens['--accent-hover'] || accent;
  const onAccent = tokens['--fg-on-accent'];
  const border = tokens['--line-strong'] || tokens['--line'];
  const borderSubtle = tokens['--line'];

  const aliases: Array<[string, string | undefined]> = [
    ['--cafe-surface', surface],
    ['--cafe-surface-elevated', elevated],
    ['--cafe-surface-canvas', elevated],
    ['--cafe-surface-sunken', sunken],
    ['--cafe-text', textStrong],
    ['--cafe-text-secondary', text],
    ['--cafe-text-muted', muted],
    ['--cafe-accent', accent],
    ['--cafe-accent-hover', accentHover],
    ['--cafe-accent-foreground', onAccent],
    ['--cafe-border', border],
    ['--cafe-border-subtle', borderSubtle],
    ['--bg-app', surface],
    ['--text-primary', textStrong],
    ['--text-secondary', text],
  ];

  for (const [name, value] of aliases) {
    if (value) root.style.setProperty(name, value);
  }

  if (currentDoc.body) {
    if (surface) currentDoc.body.style.backgroundColor = 'var(--bg-page, var(--cafe-surface))';
    if (textStrong) currentDoc.body.style.color = 'var(--fg-strong, var(--cafe-text))';
  }
}

export function WorkspaceDocumentThemeSync(): null {
  useEffect(() => subscribeHostTheme(applyWorkspaceDocumentTheme), []);
  return null;
}
