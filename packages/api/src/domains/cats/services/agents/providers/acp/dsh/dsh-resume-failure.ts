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
  return 'dsh_resume_unclassified: 原会话恢复失败，已保留原历史。';
}
