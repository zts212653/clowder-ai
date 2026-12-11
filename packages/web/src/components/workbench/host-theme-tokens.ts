export const HOST_SEMANTIC_THEME_TOKENS = [
  '--bg-page',
  '--bg-rail',
  '--bg-nav',
  '--bg-group',
  '--bg-raised',
  '--bg-field',
  '--bg-hover',
  '--bg-selected',
  '--bg-code',
  '--bg-scrim',
  '--line',
  '--line-strong',
  '--fg-strong',
  '--fg',
  '--fg-muted',
  '--fg-faint',
  '--fg-disabled',
  '--accent',
  '--accent-hover',
  '--accent-fg',
  '--accent-soft',
  '--fg-on-accent',
  '--ok',
  '--warn',
  '--warn-soft',
  '--danger',
  '--danger-soft',
  '--info',
  '--focus',
  '--switch-on',
  '--shadow-raised',
  '--shadow-float',
  '--shadow-low',
  '--font-text',
  '--font-mono',
  '--r-s',
  '--r-m',
  '--r-l',
] as const;

export interface HostThemeSnapshot {
  readonly mode: 'light' | 'dark';
  readonly tokens: Record<string, string>;
}

function readParentDocument(currentDoc: Document): Document | null {
  try {
    const win = currentDoc.defaultView;
    if (!win || win.parent === win) return null;
    const parentDoc = win.parent.document;
    return parentDoc && parentDoc !== currentDoc ? parentDoc : null;
  } catch {
    return null;
  }
}

export function resolveThemeSourceDocument(currentDoc: Document = document): Document {
  const parentDoc = readParentDocument(currentDoc);
  if (parentDoc) {
    const parentBg = parentDoc.defaultView
      ?.getComputedStyle(parentDoc.documentElement)
      .getPropertyValue('--bg-page')
      .trim();
    if (parentBg) return parentDoc;
  }
  return currentDoc;
}

function resolveMode(sourceDoc: Document): 'light' | 'dark' {
  const root = sourceDoc.documentElement;
  const attr = root.dataset.theme || root.getAttribute('data-theme');
  if (attr === 'dark' || attr === 'light') return attr;
  const modeAttr = root.dataset.mode;
  if (modeAttr === 'dark' || modeAttr === 'light') return modeAttr;
  const win = sourceDoc.defaultView ?? window;
  if (typeof win.matchMedia === 'function' && win.matchMedia('(prefers-color-scheme: dark)').matches) {
    return 'dark';
  }
  return 'light';
}

export function readHostThemeSnapshot(currentDoc: Document = document): HostThemeSnapshot {
  const sourceDoc = resolveThemeSourceDocument(currentDoc);
  const win = sourceDoc.defaultView ?? window;
  const style = typeof win.getComputedStyle === 'function' ? win.getComputedStyle(sourceDoc.documentElement) : null;
  const tokens: Record<string, string> = {};
  if (style) {
    for (const name of HOST_SEMANTIC_THEME_TOKENS) {
      const value = style.getPropertyValue(name).trim();
      if (value) tokens[name] = value;
    }
  }
  return { mode: resolveMode(sourceDoc), tokens };
}

export function subscribeHostTheme(
  onChange: (snapshot: HostThemeSnapshot) => void,
  currentDoc: Document = document,
): () => void {
  let lastSignature = '';
  let rafId = 0;

  const emit = () => {
    rafId = 0;
    const snapshot = readHostThemeSnapshot(currentDoc);
    const signature = JSON.stringify([snapshot.mode, snapshot.tokens]);
    if (signature === lastSignature) return;
    lastSignature = signature;
    onChange(snapshot);
  };

  const schedule = () => {
    const win = currentDoc.defaultView ?? window;
    if (typeof win.requestAnimationFrame !== 'function') {
      emit();
      return;
    }
    if (rafId) return;
    rafId = win.requestAnimationFrame(emit);
  };

  emit();

  const observers: MutationObserver[] = [];
  const observeDoc = (doc: Document) => {
    const win = doc.defaultView ?? window;
    if (typeof win.MutationObserver !== 'function') return;
    const observer = new win.MutationObserver(schedule);
    observer.observe(doc.documentElement, {
      attributes: true,
      attributeFilter: ['data-theme', 'data-skin', 'data-mode', 'style', 'class'],
    });
    observers.push(observer);
  };

  observeDoc(currentDoc);
  const parentDoc = readParentDocument(currentDoc);
  if (parentDoc) observeDoc(parentDoc);

  const mediaTargets: Array<{ mql: MediaQueryList; handler: () => void }> = [];
  const attachMedia = (doc: Document) => {
    const win = doc.defaultView;
    if (!win || typeof win.matchMedia !== 'function') return;
    const mql = win.matchMedia('(prefers-color-scheme: dark)');
    const handler = () => emit();
    mql.addEventListener('change', handler);
    mediaTargets.push({ mql, handler });
  };
  attachMedia(currentDoc);
  if (parentDoc) attachMedia(parentDoc);

  return () => {
    if (rafId) {
      const win = currentDoc.defaultView ?? window;
      win.cancelAnimationFrame?.(rafId);
      rafId = 0;
    }
    for (const observer of observers) observer.disconnect();
    for (const { mql, handler } of mediaTargets) mql.removeEventListener('change', handler);
  };
}
