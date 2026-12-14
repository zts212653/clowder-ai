import { apiFetch } from '@/utils/api-client';
import { apiSessionIdentity } from '@/utils/api-session-identity';

// Native Desktop inspection and preparation can exceed the shared mutation deadline.
export const DSH_SETUP_TIMEOUT_MS = 90_000;

export interface DshInspection {
  revision: string;
  provider?: string;
  model?: string;
  providers: {
    id: string;
    credential: 'configured' | 'missing' | 'native_auth';
    models: { id: string; label: string }[];
  }[];
}
export interface PreparedDshConnection {
  id: string;
  command: string;
  startupArgs: string[];
  env: Record<string, string>;
  provider: string;
  model: string;
}
// The automatic panel and save action may overlap; share only the unfinished read.
const pendingInspections = new Map<string, Promise<unknown>>();
// The Host has one Desktop setup slot across inspect, prepare and test. Every write needs its own receipt.
let setupReady = Promise.resolve();
export async function dshSetupRequest<T>(
  action: 'inspect' | 'prepare' | 'test',
  payload: Record<string, unknown> | string,
): Promise<T> {
  const body = typeof payload === 'string' ? payload : JSON.stringify(payload);
  const session = apiSessionIdentity.getSnapshot();
  const key = action === 'inspect' ? `${session.generation}:${body}` : undefined;
  const reading = key ? pendingInspections.get(key) : undefined;
  if (reading) return reading as Promise<T>;
  const request = setupReady.then(async () => {
    const checkSession = () => {
      if (apiSessionIdentity.getSnapshot() !== session)
        throw new DOMException('The browser session changed.', 'AbortError');
    };
    checkSession();
    const timeout = action === 'test' ? undefined : { mutationTimeoutMs: DSH_SETUP_TIMEOUT_MS };
    const response = await apiFetch(
      `/api/cats/dsh-setup/${action}`,
      { method: 'POST', headers: { 'Content-Type': 'application/json' }, body },
      session.ownerUserId ? { ...timeout, sessionIdentity: session } : timeout,
    );
    const data = await response.json();
    checkSession();
    if (!response.ok)
      throw Object.assign(new Error(data.error || 'dsh_setup_unavailable'), { profiles: data.profiles });
    return data as T;
  });
  setupReady = request.then(
    () => undefined,
    () => undefined,
  );
  if (!key) return request;
  const inspection = request.finally(() => pendingInspections.delete(key));
  pendingInspections.set(key, inspection);
  return inspection;
}
export function dshSetupError(reason: unknown) {
  const code = reason instanceof Error ? reason.message : '';
  const localOnlyMessage = 'Desktop 配置只允许在本机直接打开的控制台操作。请用本机地址访问后重试，当前配置已保留。';
  // The guarded route still answers its long non-localhost sentence when no non-default owner is
  // configured; map that shape too so the browser never blames model/credential settings.
  if (code.startsWith('DSH setup from non-localhost')) return localOnlyMessage;
  const messages: Record<string, string> = {
    dsh_config_complex_patch:
      '无法安全读取 Desktop 配置补丁。请在 DSH Desktop 中检查补丁目标和结构后重试，当前配置已保留。',
    dsh_config_expression:
      'Desktop 模型或认证配置包含暂不支持的表达式。请在 DSH Desktop 中检查配置后重试，当前配置已保留。',
    dsh_config_ambiguous: 'Desktop 模型或认证配置存在重复定义。请在 DSH Desktop 中检查配置冲突后重试，当前配置已保留。',
    dsh_config_manual:
      'Desktop 使用了暂不支持的自定义插件配置。请在 DSH Desktop 中检查插件配置后重试，当前配置已保留。',
    dsh_setup_changed: 'Desktop 配置已变化。请刷新配置后重新保存，当前草稿已保留。',
    dsh_setup_desktop_ambiguous: '发现多套 DSH Desktop。请在模型设置中选择安装位置后再保存。',
    dsh_setup_custom_startup: '未找到可用的 DSH Desktop。请完成安装后刷新，当前配置已保留。',
    dsh_setup_credential_missing: '所选路线尚未配置认证。请在 DSH Desktop 中完成登录或配置密钥后重试。',
    dsh_setup_credential_invalid: '无法读取 Desktop 认证文件。请在 DSH Desktop 中修复认证后重试。',
    dsh_setup_auth_refresh_required: 'Desktop 登录需要更新。请在 DSH Desktop 重新登录后重试。',
    dsh_setup_bootstrap_root_invalid: 'DSH 启动目录与当前隔离实例的同卷配置不匹配。',
    dsh_setup_bootstrap_root_untrusted: 'DSH 启动目录未通过私有目录或祖先权限校验。',
    dsh_setup_bootstrap_startup_unverified: '当前 DSH 安装、启动参数或环境没有通过隔离启动审计。',
    dsh_setup_bootstrap_startup_changed: 'DSH 已审计的启动条件发生变化，连接检查已中止。',
    dsh_setup_model_unavailable: '所选路线或模型已不可用。请刷新模型设置并重新选择；当前草稿已保留。',
    dsh_setup_busy: '正在读取其他 Desktop 配置。请稍后重试，当前草稿已保留。',
    dsh_setup_local_only: localOnlyMessage,
    dsh_setup_unavailable: 'Desktop 配置准备失败。请重试；若仍失败，请查看详情或把错误码 dsh_setup_unavailable 反馈给维护者，当前草稿已保留。',
    dsh_setup_invalid_request: 'Desktop 配置请求不完整或格式不正确。请刷新后重试，当前草稿已保留。',
  };
  if (messages[code]) return messages[code];
  if (code.startsWith('dsh_'))
    return `Desktop 配置准备失败（${code}）。请查看详情或重试，当前配置已保留。`;
  return '无法准备 Desktop 配置。请检查 DSH Desktop 的模型和认证设置后重试，当前配置已保留。';
}
