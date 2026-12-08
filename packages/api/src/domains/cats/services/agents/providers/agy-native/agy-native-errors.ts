import type { CliDiagnostics } from '@cat-cafe/shared';

/** The requested native conversation cannot be resumed; the router must rebuild cold. */
export class AgyNativeResumeMismatchError extends Error {}

/** Startup failed before init; keep the existing safe CLI diagnostic surface intact. */
export class AgyNativeStartupError extends Error {
  constructor(
    message: string,
    readonly cliDiagnostics?: CliDiagnostics,
  ) {
    super(message);
  }
}
