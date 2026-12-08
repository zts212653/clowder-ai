import { context, type Span, trace } from '@opentelemetry/api';

export function startCliSessionSpan(
  parent: Span | undefined,
  input: { command: string; argCount: number; pid?: number; invocationId?: string; sessionId?: string },
): Span | undefined {
  if (!parent) return;
  return trace.getTracer('cat-cafe-api').startSpan(
    'cat_cafe.cli_session',
    {
      attributes: {
        'cli.command': input.command,
        'cli.arg_count': input.argCount,
        ...(input.pid ? { 'cli.pid': input.pid } : {}),
        ...(input.invocationId ? { invocationId: input.invocationId } : {}),
        ...(input.sessionId ? { sessionId: input.sessionId } : {}),
      },
    },
    trace.setSpan(context.active(), parent),
  );
}
