import { expect, it } from 'vitest';
import { buildQuickStartTeam } from '../quick-start-team';

const templates = ['Script supervisor', 'Access reviewer', 'Concept designer', 'Recorder'].map((name, index) => ({
  id: 'role-' + index,
  name,
  nickname: 'Role ' + index,
  color: { primary: '', secondary: '' },
  avatar: '',
  roleDescription: 'Scope ' + index,
  personality: 'Style ' + index,
}));
const client = { id: 'plugin:sample/runner', clientId: 'acp' as const, installed: true, models: [], label: 'Sample' };

it('plans independent role templates for a single ready adapter with empty model and effort', () => {
  const plan = buildQuickStartTeam([client], templates, [], [], 'journey');
  expect(plan.singleClientReuseMode).toBe(true);
  expect(plan.roleSlots.map((slot) => [slot.id, slot.selected, slot.form.roleDescription])).toEqual([
    ['role-0', true, 'Scope 0'],
    ['role-1', true, 'Scope 1'],
    ['role-2', true, 'Scope 2'],
    ['role-3', false, 'Scope 3'],
  ]);
  expect(new Set(plan.roleSlots.map((slot) => slot.form.catId)).size).toBe(4);
  expect(plan.roleSlots.every((slot) => slot.runtime?.id === client.id)).toBe(true);
  expect(plan.roleSlots.every((slot) => !slot.form.defaultModel && !slot.form.cliEffort)).toBe(true);
});

it('never preselects an adapter requiring setup even when it is installed', () => {
  const blocked = { ...client, requiresSetup: true };
  const plan = buildQuickStartTeam([blocked], templates, [], [], 'journey');
  expect(plan.detectedRuntimes[0]?.selectable).toBe(false);
  expect(plan.roleSlots.every((slot) => !slot.selected)).toBe(true);
});
