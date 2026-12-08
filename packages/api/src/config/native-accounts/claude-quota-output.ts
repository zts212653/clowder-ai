function asRecord(value: unknown) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function projectFrame(line: string, token?: string) {
  let frame: Record<string, unknown> | undefined;
  try {
    frame = asRecord(JSON.parse(line));
  } catch {
    return;
  }
  if (frame?.type === 'assistant') {
    const model = asRecord(frame.message)?.model;
    if (typeof model === 'string') {
      return {
        type: 'assistant',
        message: { model: model.length > 200 || (token && model.includes(token)) ? '' : model },
      };
    }
  } else if (frame?.type === 'result') {
    return {
      type: 'result',
      subtype: frame.subtype === 'success' ? 'success' : 'error',
      is_error: frame.is_error === true,
    };
  } else if (frame?.type === 'rate_limit_event') {
    const raw = asRecord(asRecord(frame.rate_limit_info)?.unifiedWindows);
    if (!raw) return;
    const unifiedWindows = Object.fromEntries(
      Object.entries(raw)
        .filter(([id]) => !token || !id.includes(token))
        .map(([id, value]) => {
          const window = asRecord(value);
          return [
            id,
            {
              utilization: typeof window?.utilization === 'number' ? window.utilization : undefined,
              resetsAt: typeof window?.resetsAt === 'number' ? window.resetsAt : undefined,
              status:
                typeof window?.status === 'string' &&
                window.status.length <= 80 &&
                (!token || !window.status.includes(token))
                  ? window.status
                  : undefined,
            },
          ];
        }),
    );
    return { type: 'rate_limit_event', rate_limit_info: { unifiedWindows } };
  }
}

/** Project machine quota fields only. Transcript text, account metadata and diagnostics remain in the Host. */
export function projectClaudeQuotaOutput(stdout: string, token?: string): string {
  return stdout
    .split('\n')
    .flatMap((line) => {
      const frame = projectFrame(line, token);
      return frame ? [JSON.stringify(frame)] : [];
    })
    .join('\n');
}
