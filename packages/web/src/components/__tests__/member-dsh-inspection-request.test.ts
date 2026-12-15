import { afterEach, expect, it, vi } from 'vitest';
import { dshSetupError, dshSetupRequest } from '../settings/members/dsh-setup-client';

vi.mock('@/utils/api-client', () => ({ apiFetch: (...args: Parameters<typeof fetch>) => fetch(...args) }));
afterEach(() => vi.unstubAllGlobals());

it.each([
  ['dsh_config_complex_patch', /补丁/],
  ['dsh_config_expression', /表达式/],
  ['dsh_config_ambiguous', /重复|冲突/],
  ['dsh_config_manual', /自定义|插件/],
] as const)('explains %s as a configuration issue without suggesting credential changes', (code, reason) => {
  const message = dshSetupError(new Error(code));
  expect(message).toMatch(reason);
  expect(message).not.toContain('模型和认证设置');
});

it.each([
  ['dsh_selection_invalid', /路线|模型/],
  ['dsh_setup_adapter_required', /适配器|重新检测/],
  ['dsh_setup_adapter_unbound', /适配器|启用/],
  ['dsh_setup_adapter_generation_mismatch', /适配器|重新检测/],
  ['dsh_setup_plugin_source_untrusted', /官方|可信/],
  ['dsh_setup_timeout', /超时|重试/],
  ['dsh_setup_spawn_failed', /启动|重试/],
  ['dsh_setup_runtime_crashed', /日志|重试/],
  ['dsh_setup_runtime_output_too_large', /过大|重试/],
  ['dsh_setup_runtime_module_missing', /模块|重新安装/],
  ['dsh_setup_pi_bundle_missing', /组件|重新安装/],
  ['dsh_setup_official_bundle_missing', /组件|重新安装/],
  ['dsh_setup_start_failed', /启动|重试/],
  ['dsh_setup_test_failed', /检查|重试/],
  ['model_reply_unconfirmed', /回复|重试/],
  ['tool_schema_rejected', /工具|重试/],
  ['session_configuration_unavailable', /会话|重试/],
  ['check_timed_out', /超时|重试/],
] as const)('explains %s with a specific next step and no raw native detail', (code, reason) => {
  const message = dshSetupError(new Error(code));
  expect(message).toMatch(reason);
  expect(message).not.toMatch(/PRIVATE_VALUE|private\.invalid|[A-Za-z]:\\|\/Users\/|\/home\//);
  expect(message).not.toContain('dsh_setup_unavailable');
});

it('keeps dsh_setup_unavailable as a bounded generic fallback that names the code', () => {
  const message = dshSetupError(new Error('dsh_setup_unavailable'));
  expect(message).toContain('dsh_setup_unavailable');
  expect(message).toMatch(/日志|错误码/);
  expect(message).not.toContain('模型和认证设置');
});

it('keeps private native diagnostic text out of configuration error feedback', () => {
  expect(dshSetupError(new Error('PRIVATE_VALUE https://private.invalid'))).not.toMatch(
    /PRIVATE_VALUE|private.invalid/,
  );
});

it('explains a loopback-only refusal as an access topology issue, not a model or credential problem', () => {
  const message = dshSetupError(new Error('dsh_setup_local_only'));
  expect(message).toMatch(/本机/);
  expect(message).not.toContain('模型和认证设置');
});

it('maps the guarded non-localhost sentence to the same access hint instead of the fallback copy', () => {
  const message = dshSetupError(
    new Error('DSH setup from non-localhost requires DEFAULT_OWNER_USER_ID to be configured to a non-default owner'),
  );
  expect(message).toMatch(/本机/);
  expect(message).not.toContain('模型和认证设置');
});

it('shares an unfinished metadata read between the panel and save without a busy rejection', async () => {
  const reading = Promise.withResolvers<Response>();
  const fetch = vi
    .fn()
    .mockReturnValueOnce(reading.promise)
    .mockResolvedValue(Response.json({ error: 'dsh_setup_busy' }, { status: 409 }));
  vi.stubGlobal('fetch', fetch);
  const panel = dshSetupRequest('inspect', { runtimeId: 'dsh' });
  const saving = dshSetupRequest('inspect', { runtimeId: 'dsh' });
  reading.resolve(Response.json({ revision: 'read-once', providers: [] }));
  expect(await Promise.allSettled([panel, saving])).toEqual([
    { status: 'fulfilled', value: { revision: 'read-once', providers: [] } },
    { status: 'fulfilled', value: { revision: 'read-once', providers: [] } },
  ]);
  expect(fetch).toHaveBeenCalledOnce();
});

it('rereads after completion and after failure rather than caching either result', async () => {
  const failing = Promise.withResolvers<Response>();
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(Response.json({ revision: 'first' }))
    .mockReturnValueOnce(failing.promise)
    .mockResolvedValueOnce(Response.json({ revision: 'latest' }));
  vi.stubGlobal('fetch', fetch);
  expect(await dshSetupRequest('inspect', { runtimeId: 'dsh' })).toEqual({ revision: 'first' });
  const readers = [dshSetupRequest('inspect', { runtimeId: 'dsh' }), dshSetupRequest('inspect', { runtimeId: 'dsh' })];
  failing.resolve(Response.json({ error: 'dsh_setup_changed' }, { status: 409 }));
  await Promise.all(readers.map((request) => expect(request).rejects.toThrow('dsh_setup_changed')));
  expect(await dshSetupRequest('inspect', { runtimeId: 'dsh' })).toEqual({ revision: 'latest' });
  expect(fetch).toHaveBeenCalledTimes(3);
});

it('keeps different sources separate and never shares preparation writes', async () => {
  const fetch = vi.fn(async () => Response.json({ revision: 'r' }));
  vi.stubGlobal('fetch', fetch);
  await Promise.all(['first', 'second'].map((runtimeId) => dshSetupRequest('inspect', { runtimeId })));
  await Promise.all([1, 2].map(() => dshSetupRequest('prepare', { runtimeId: 'first', revision: 'r' })));
  expect(fetch).toHaveBeenCalledTimes(4);
});

it.each(['inspect', 'prepare'] as const)('lets DSH %s finish the Host desktop setup steps', async (action) => {
  const fetch = vi.fn(async () => Response.json({ revision: 'r' }));
  vi.stubGlobal('fetch', fetch);

  await dshSetupRequest(action, { runtimeId: 'plugin:official.agent-dsh/dsh' });

  expect(fetch).toHaveBeenCalledWith('/api/cats/dsh-setup/' + action, expect.objectContaining({ method: 'POST' }), {
    mutationTimeoutMs: 90_000,
  });
});
