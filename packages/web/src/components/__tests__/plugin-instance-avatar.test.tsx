import type { PluginMentionTarget } from '@cat-cafe/shared';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { resolveMessageSender } from '@/lib/resolve-sender';
import { buildCatOptions } from '../chat-input-options';
import { PluginTargetIcon } from '../PluginTargetIcon';
import { SenderAvatar } from '../SenderAvatar';

const selectedAvatar = '/uploads/chosen-dot.png';
const packageIcon = '/api/plugin-manager/plugins/official.chatgpt-dot/icon';
const instance: PluginMentionTarget = {
  kind: 'plugin',
  id: 'pi_original_dot',
  pluginId: 'official.chatgpt-dot',
  alias: 'dot',
  displayName: 'Dot',
  lifecycleRevision: 14,
  addressRevision: 2,
  installed: true,
  enabled: true,
  icon: { type: 'png', src: selectedAvatar },
  addressIcon: selectedAvatar,
};
let knownTargets = [instance];
vi.mock('@/hooks/usePluginMentionTargets', () => ({
  usePluginTargets: () => ({ targets: knownTargets.filter((t) => t.enabled), knownTargets }),
}));
afterEach(() => {
  knownTargets = [instance];
});

function messageAvatar(from: Parameters<typeof resolveMessageSender>[0]['from'], icon = packageIcon) {
  const sender = resolveMessageSender({ from, source: { connector: 'dot', label: 'Dot', icon } }, () => undefined, {
    name: 'You',
    aliases: [],
    mentionPatterns: [],
  });
  const container = document.createElement('div');
  container.innerHTML = renderToStaticMarkup(<SenderAvatar sender={sender} presentation="message" />);
  return container.querySelector('img')?.getAttribute('src');
}

describe('the selected avatar belongs to the stable plugin instance', () => {
  it.each([
    packageIcon,
    '/api/plugin-manager/plugins/official.chatgpt-dot/icon?v=next-package',
  ])('uses the same avatar in the mention menu and existing message avatars after upstream icon changes: %s', (upstreamIcon) => {
    const menu = buildCatOptions([], [instance]).find((option) => option.id === instance.id);
    if (!menu) throw new Error('The real instance is missing from the menu');
    const menuHtml = renderToStaticMarkup(<PluginTargetIcon icon={menu.pluginIcon} />);
    expect(menuHtml).toContain(selectedAvatar);
    expect(messageAvatar({ kind: 'plugin', instanceId: instance.id }, upstreamIcon)).toBe(selectedAvatar);
  });

  it('keeps an existing retired instance avatar without offering it for new delivery', () => {
    knownTargets = [{ ...instance, installed: false, enabled: false }];
    expect(messageAvatar({ kind: 'plugin', instanceId: instance.id })).toBe(selectedAvatar);
    expect(knownTargets.filter((t) => t.enabled)).toEqual([]);
  });

  it('never borrows the avatar through an alias, source label or another instance', () => {
    expect(messageAvatar({ kind: 'plugin', instanceId: 'pi_different_dot' })).toBe(packageIcon);
    expect(messageAvatar({ kind: 'system', service: 'dot' })).toBe(packageIcon);
    expect(messageAvatar({ kind: 'external', connectorId: 'dot' })).toBe(packageIcon);
  });

  const fallbackIcons = [
    'blocks' as const,
    { type: 'svg' as const, src: packageIcon },
    { type: 'png' as const, src: packageIcon },
  ];
  it.each(fallbackIcons)('keeps the recorded image without an explicit instance selection: %j', (icon) => {
    knownTargets = [{ ...instance, addressIcon: undefined, icon }];
    expect(messageAvatar({ kind: 'plugin', instanceId: instance.id }, '/uploads/historical.png')).toBe(
      '/uploads/historical.png',
    );
  });

  it.each(fallbackIcons)('keeps the recorded glyph without an explicit instance selection: %j', (icon) => {
    knownTargets = [{ ...instance, addressIcon: undefined, icon }];
    const sender = resolveMessageSender(
      {
        from: { kind: 'plugin', instanceId: instance.id },
        source: { connector: 'dot', label: 'Dot', icon: 'message' },
      },
      () => undefined,
      { name: 'You', aliases: [], mentionPatterns: [] },
    );
    const container = document.createElement('div');
    container.innerHTML = renderToStaticMarkup(<SenderAvatar sender={sender} />);
    expect(container.querySelector('svg')).not.toBeNull();
    expect(container.textContent).not.toContain('blocks');
  });

  it('retains the recorded source presentation when the original instance is unavailable', () => {
    knownTargets = [];
    expect(messageAvatar({ kind: 'plugin', instanceId: instance.id }, '/uploads/historical.png')).toBe(
      '/uploads/historical.png',
    );
  });
});
