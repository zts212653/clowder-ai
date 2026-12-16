import { afterEach, expect, it, vi } from 'vitest';
import { apiFetch } from '@/utils/api-client';
import { useOpsBindings } from '../useOpsBindings';
import { fixtureData } from './chat-fixture';
import { act, cleanup, renderHook, waitFor } from './hook-host';
import { projectOwner } from './owner-console';

vi.mock('@/utils/api-client', () => ({ apiFetch: vi.fn(), API_URL: 'https://api.test' }));
const jsonResponse = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
afterEach(cleanup);

it('submits selection.projectSkills alone (and combined with guide) in useOpsBindings and validates empty skills/providers', async () => {
  const writes: Array<Record<string, unknown>> = [];
  vi.mocked(apiFetch).mockImplementation(async (url, init) => {
    const p = String(url);
    if (p === '/api/governance/health') return jsonResponse({ projects: [] });
    if (p === '/api/brake/settings') return jsonResponse({ enabled: false, thresholdMinutes: 90, mode: 'gentle' });
    if (p === '/api/threads') return jsonResponse({ threads: [{ projectPath: '/external/alpha-app' }] });
    if (p === '/api/governance/discover') return jsonResponse({ unsynced: ['/external/alpha-app'] });
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    writes.push(body);
    return jsonResponse({
      ok: true,
      report: {
        projectPath: '/external/alpha-app',
        dryRun: body.dryRun,
        selection: body.selection,
        previewChecksum: 'sha256:skills-preview-checksum',
        actions: [
          { file: '.gemini/skills/.cat-cafe-shared-refs', action: 'symlinked', reason: 'shared refs alias' },
          {
            file: '.gemini/skills/collaborative-thinking',
            action: 'symlinked',
            reason: 'selected Skill collaborative-thinking',
          },
        ],
      },
    });
  });

  const ui = {
    opsView: 'gov',
    obsV: 'overview',
    toolCat: '',
    toolType: '',
    toolRange: 7,
    rpReview: false,
    rpArch: false,
    rtView: null as string | null,
    rtTab: 'chat' as const,
    rtPage: 1,
    govPath: '/external/alpha-app',
    gov: { skills: true, sk: 'collaborative-thinking', 'pv-gemini': true } as Record<string, boolean | string>,
    rescueSel: {},
  };

  const { result } = renderHook(() => useOpsBindings(fixtureData(), ui, true));
  await waitFor(() =>
    expect(projectOwner('ops', result.current, ui, fixtureData(), undefined).cafeWsOps.load).toBe(''),
  );

  // Projection uses `skills` row key and enables preview when both skillId & provider are present
  const projected = projectOwner('ops', result.current, ui, fixtureData(), undefined).cafeWsOps.gov.d;
  expect(projected.rows[1].key).toBe('skills');
  expect(projected.rows[1].checked).toBe(true);
  expect(projected.noneChecked).toBe(false);

  // 1) Preview Project Skills ONLY
  await act(() => result.current.action('wsGovPrev', { v: 'add' }));
  expect(writes[0]).toEqual({
    projectPath: '/external/alpha-app',
    dryRun: true,
    selection: {
      projectSkills: {
        skillIds: ['collaborative-thinking'],
        providers: ['gemini'],
      },
    },
  });

  // 2) Confirm Project Skills ONLY sends expectedPreviewChecksum and identical selection
  await act(() => result.current.action('wsGovApply', {}));
  expect(writes[1]).toEqual({
    projectPath: '/external/alpha-app',
    dryRun: false,
    selection: {
      projectSkills: {
        skillIds: ['collaborative-thinking'],
        providers: ['gemini'],
      },
    },
    expectedPreviewChecksum: 'sha256:skills-preview-checksum',
  });

  // 3) Combined with guide preserves selection.projectSkills
  ui.gov = { guide: true, claude: true, skills: true, sk: 'collaborative-thinking', 'pv-gemini': true };
  await act(() => result.current.action('wsGovPrev', { v: 'add' }));
  expect(writes[2]).toEqual({
    projectPath: '/external/alpha-app',
    dryRun: true,
    selection: {
      projectGuide: { thinEntrypoints: ['claude'] },
      projectSkills: {
        skillIds: ['collaborative-thinking'],
        providers: ['gemini'],
      },
    },
  });

  // 4) Unchecking skills while sk text remains omits projectSkills
  ui.gov = { guide: true, claude: true, skills: false, sk: 'collaborative-thinking', 'pv-gemini': true };
  await act(() => result.current.action('wsGovPrev', { v: 'add' }));
  expect(writes[3]).toEqual({
    projectPath: '/external/alpha-app',
    dryRun: true,
    selection: {
      projectGuide: { thinEntrypoints: ['claude'] },
    },
  });

  // 5) Validation rejects incomplete or invalid projectSkills (missing skillId, invalid skillId, or missing provider)
  ui.gov = { skills: true, sk: '', 'pv-gemini': true };
  await act(async () => {
    await expect(result.current.action('wsGovPrev', { v: 'add' })).rejects.toThrow();
  });
  ui.gov = { skills: true, sk: '../evil', 'pv-gemini': true };
  await act(async () => {
    await expect(result.current.action('wsGovPrev', { v: 'add' })).rejects.toThrow();
  });
  ui.gov = { skills: true, sk: 'collaborative-thinking' };
  await act(async () => {
    await expect(result.current.action('wsGovPrev', { v: 'add' })).rejects.toThrow();
  });
  expect(writes).toHaveLength(4);
});
