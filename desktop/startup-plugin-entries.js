const { setTimeout: delay } = require('node:timers/promises');

// Executed in the existing renderer. Reading the registered fragments does not resolve plugin subtrees.
function samplePluginEntries() {
  if (typeof PDL_PLUGIN_FRAGS === 'undefined') return [];
  const entries = [{ key: 'memory', owner: 'nav.cafe' }];
  for (const [plugin, fragment] of Object.entries(PDL_PLUGIN_FRAGS)) {
    for (const insert of fragment.inserts ?? []) {
      if (!insert.node?.open && !insert.node?.act) continue;
      const key = 'plugin:' + plugin + '/' + insert.id;
      const block = insert.part === 'blocks';
      const action = insert.node.act,
        target = insert.node.args?.node;
      // A block button has no slot data-entry. Match its own view and its declared action/target together.
      const selector =
        block && typeof action === 'string' && typeof target === 'string'
          ? `[data-view="${CSS.escape(insert.anchor)}"] button[data-act="${CSS.escape(action)}"][data-node="${CSS.escape(target)}"]:not([data-entry])`
          : undefined;
      entries.push({
        key,
        owner: insert.anchor,
        block,
        selector,
        skipped:
          typeof PDL_INSERT_SKIPS !== 'undefined' &&
          (PDL_INSERT_SKIPS[plugin] ?? []).some((item) => item.id === insert.id),
      });
    }
  }
  return entries.map(({ key, owner, block, selector, skipped }) => {
    const result = { key, owner, state: 'surface-not-observed' };
    if (block && !selector) return { ...result, state: 'unresolved-block' };
    const buttons = document.querySelectorAll(selector ?? `[data-entry="${CSS.escape(key)}"][data-act]`);
    let disabled = false;
    for (const el of buttons) {
      if (!el.checkVisibility({ checkVisibilityCSS: true, checkOpacity: true })) continue;
      const rect = el.getBoundingClientRect();
      const x = Math.max(0, rect.left),
        y = Math.max(0, rect.top);
      const width = Math.min(innerWidth, rect.right) - x,
        height = Math.min(innerHeight, rect.bottom) - y;
      if (width <= 0 || height <= 0) continue;
      const hit = [
        [0.5, 0.5],
        [0.25, 0.5],
        [0.75, 0.5],
        [0.5, 0.25],
        [0.5, 0.75],
      ].some(([a, b]) => el.contains(document.elementFromPoint(x + width * a, y + height * b)));
      if (!hit) continue;
      if (el.matches(':disabled') || el.closest('[inert],[aria-disabled="true"]')) {
        disabled = true;
        continue;
      }
      return { ...result, state: 'hit', rect: [x, y, width, height].map(Math.round).join(',') };
    }
    if (disabled) result.state = 'disabled';
    else if (buttons.length) result.state = 'hidden-or-occluded';
    else if (skipped) result.state = 'skipped-by-theme';
    else if (
      document.querySelector(
        `[aria-expanded="false"]:is([data-ref="${CSS.escape(owner)}"],[data-entry="${CSS.escape(owner)}"])`,
      )
    )
      result.state = 'parent-collapsed';
    return result;
  });
}

module.exports = async function observeStartupPluginEntries(window, origin, timeline) {
  const script = '(' + samplePluginEntries.toString() + ')()';
  const deadline = performance.now() + 210_000;
  const observed = new Map();
  let previous = new Map(),
    lastSample,
    maxGapMs = 0,
    samples = 0,
    readErrors = 0;
  timeline.mark('plugin-entry-observer-armed');
  while (performance.now() < deadline && !window.isDestroyed()) {
    const contents = window.webContents;
    const visible = () =>
      !window.isDestroyed() &&
      window.isVisible() &&
      !window.isMinimized() &&
      !contents.isDestroyed?.() &&
      contents.getURL().startsWith(origin + '/');
    const states = visible()
      ? await contents.executeJavaScript(script, false).catch(() => {
          readErrors++;
          return null;
        })
      : null;
    const stable = new Map();
    if (states && visible()) {
      const now = performance.now();
      if (lastSample !== undefined) maxGapMs = Math.max(maxGapMs, now - lastSample);
      lastSample = now;
      samples++;
      for (const { key, owner, state, rect } of states) {
        const item = observed.get(key) ?? { key, owner, visible: false, clickable: false };
        item.last = state;
        observed.set(key, item);
        if (!item.visible && (state === 'hit' || state === 'disabled')) {
          item.visible = true;
          timeline.mark('plugin-entry-first-visible', { key, owner });
        }
        if (state === 'hit') {
          stable.set(key, rect);
          if (!item.clickable && previous.get(key) === rect) {
            item.clickable = true;
            timeline.mark('plugin-entry-first-clickable', { key, owner });
          }
        }
      }
    }
    previous = stable;
    await delay(250, undefined, { ref: false });
  }
  timeline.mark('plugin-entry-observer-finished', {
    scope: 'registered-inserts-and-host-memory',
    samples,
    readErrors,
    maxGapMs: Math.round(maxGapMs),
    entries: [...observed.values()],
  });
};

let observerStarted = false;
module.exports.startOnce = function (window, origin, timeline) {
  if (observerStarted) return;
  observerStarted = true;
  void module.exports(window, origin, timeline).catch(() => timeline.mark('plugin-entry-observer-failed'));
};
