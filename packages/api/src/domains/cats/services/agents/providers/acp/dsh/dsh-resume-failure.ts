/** The raw DSH error can include paths or secrets. Return only an allowlisted diagnosis. */
export function describeDshResumeFailure(data: unknown, servers: readonly { name: string }[] = []): string {
  const detail =
    data && typeof data === 'object' && 'details' in data && typeof data.details === 'string' ? data.details : '';
  const mcp = /^mcp-client\(([A-Za-z0-9_-]{1,32})\): initial connection or tool synchronization failed\b/.exec(detail);
  if (mcp) {
    const name = servers.find((server) => server.name === mcp[1])?.name;
    return `dsh_resume_mcp_startup: 恢复会话时工具服务启动失败${name ? `（${name}）` : ''}，已保留原历史。`;
  }
  if (/^session "[^"\r\n]{1,128}" is already owned by an active write handle$/.test(detail)) {
    return 'dsh_resume_write_lease: 原会话仍有写入者，已保留原历史。';
  }
  const access = /^(EACCES|EPERM|EBUSY):/.exec(detail);
  if (access) return `dsh_resume_file_access: 无法打开原会话文件（${access[1]}），已保留原历史。`;
  if (/^no adapter registered for provider "[^"\r\n]{1,128}"$/.test(detail))
    return 'dsh_resume_provider_unavailable: 原会话所用模型提供方未在当前成员启用，已保留原历史。';
  if (/^pi-ai provider "[^"\r\n]{1,128}" has no configured model "[^"\r\n]{1,128}"$/.test(detail))
    return 'dsh_resume_model_unavailable: 原会话所用模型未在当前成员配置，已保留原历史。';
  return 'dsh_resume_unclassified: 原会话恢复失败，已保留原历史。';
}

/** Raw DSH errors may contain paths or secrets. Return only fixed diagnostics. */
export function describeDshPromptFailure({ code, data, message }: { code: number; data?: unknown; message: string }) {
  if (code === -32603) {
    const detail = data && typeof data === 'object' ? data : {};
    const details = [
      'reason' in detail ? detail.reason : undefined,
      'details' in detail ? detail.details : undefined,
      message,
    ]
      .filter((value) => typeof value === 'string')
      .join('\n');
    if (/\b(?:429|RESOURCE_EXHAUSTED|rate[ _-]?limit(?:ed|ing)?|too many requests)\b/i.test(details))
      return { errorCode: 'dsh_prompt_rate_limited', errorMessage: 'DeepSeek Harness provider rate limit reached' };
    if (
      /\b(?:401|403|UNAUTHENTICATED|UNAUTHORIZED|PERMISSION_DENIED|permission denied|invalid api key)\b/i.test(details)
    )
      return { errorCode: 'dsh_prompt_permission_denied', errorMessage: 'DeepSeek Harness provider denied access' };
    if (
      /\b(?:MODEL_NOT_FOUND|MODEL_UNAVAILABLE|model not found|model unavailable|no configured model|no adapter registered for provider)\b/i.test(
        details,
      )
    )
      return { errorCode: 'dsh_prompt_model_unavailable', errorMessage: 'DeepSeek Harness model is unavailable' };
  }
  return { errorCode: 'dsh_prompt_rejected', errorMessage: 'DeepSeek Harness ACP request rejected' };
}
