#!/usr/bin/env node
import { dirname, resolve } from 'node:path';

const usage = 'node scripts/platform-request.mjs --request FILE [--file-root DIR] [--output-dir DIR]';
const allowed = new Set(['--request', '--file-root', '--output-dir']);
const flags = new Map();
let sendRef = null;
const write = (stream, value) =>
  new Promise((resolve, reject) => stream.write(`${value}\n`, (error) => (error ? reject(error) : resolve())));
// A refusal says why and where, by stable code, rule and field. It never carries the request or any matched text.
const SAFE_REASONS = /^(?:secret_[a-z_]+|credential_source_blocked_before_read)$/u;
function admissionReason(error) {
  if (error?.code === 'secret_content_detected') {
    const { ruleId, line, column } = error.finding ?? {};
    // A hit in the raw request file has no field to name; its line and column locate it. Positions only.
    return {
      code: error.code,
      ruleId,
      field: error.field,
      source: error.source,
      ...(error.field === 'request file' ? { line, column } : {}),
    };
  }
  if (error?.code === 'platform_credential_in_request') return { code: error.code };
  if (typeof error?.message === 'string' && SAFE_REASONS.test(error.message))
    return { code: error.message, ruleId: error.finding?.ruleId };
  return undefined;
}
try {
  for (let index = 2; index < process.argv.length; index++) {
    const name = process.argv[index];
    if (name === '--help' && process.argv.length === 3) {
      console.log(usage);
      process.exit(0);
    }
    if (!allowed.has(name) || flags.has(name)) throw new Error('Invalid CLI arguments');
    const value = process.argv[++index];
    if (!value || value.startsWith('--')) throw new Error('Missing CLI argument');
    flags.set(name, value);
  }
  const requestPath = flags.get('--request');
  if (!requestPath) throw new Error('Missing request file');
  // Machine-readable stdout is only the receipt. The shared audit writer still persists its events.
  process.env.LOG_LEVEL = 'silent';
  const [{ createPlatformInputReader }, { platformAccountProjectRoot }, { executePlatformRequest }] = await Promise.all(
    [
      import('../packages/api/dist/domains/services/openai-platform/input-files.js'),
      import('../packages/api/dist/config/platform-authentication.js'),
      import('../packages/api/dist/domains/services/openai-platform/request.js'),
    ],
  );
  const projectRoot = platformAccountProjectRoot();
  const reader = createPlatformInputReader({ projectRoot, fileRoot: dirname(resolve(requestPath)), credentials: [] });
  const input = reader.readRequest(resolve(requestPath));
  const controller = new AbortController();
  const cancel = () => controller.abort();
  process.once('SIGINT', cancel);
  process.once('SIGTERM', cancel);
  try {
    const receipt = await executePlatformRequest(
      {
        projectRoot,
        fileRoot: resolve(flags.get('--file-root') ?? dirname(resolve(requestPath))),
        ...(flags.has('--output-dir') ? { outputDir: resolve(flags.get('--output-dir')) } : {}),
        signal: controller.signal,
        onSend: (ref) => {
          sendRef = ref;
        },
      },
      input,
    );
    await write(process.stdout, JSON.stringify(receipt));
    process.exitCode = receipt.status === 'completed' ? 0 : receipt.status === 'http_error' ? 2 : 3;
  } finally {
    process.removeListener('SIGINT', cancel);
    process.removeListener('SIGTERM', cancel);
  }
} catch (error) {
  const reason = sendRef ? undefined : admissionReason(error);
  const where = [reason?.ruleId, reason?.field && `at ${reason.field}`].filter(Boolean).join(' ');
  await write(
    process.stderr,
    JSON.stringify({
      status: sendRef ? 'unconfirmed' : 'not_sent',
      code: sendRef
        ? 'receipt_unavailable'
        : (reason?.code ?? (error?.code === 'platform_account_unavailable' ? error.code : 'admission_failed')),
      ...(reason?.ruleId ? { ruleId: reason.ruleId } : {}),
      ...(reason?.field ? { field: reason.field } : {}),
      ...(reason?.source ? { source: reason.source } : {}),
      ...(reason?.line ? { line: reason.line, column: reason.column } : {}),
      ...(sendRef ?? {}),
      error: sendRef
        ? 'Platform request could not return a receipt; inspect the callId audit before repeating a potentially charged request'
        : reason
          ? `Request refused before sending${where ? ` (${where})` : ''}; no request was sent.`
          : error?.code === 'platform_account_unavailable'
            ? `${error.message}. No request was sent.`
            : `Request input, installation or output admission failed; no request was sent. Usage: ${usage}`,
    }),
  );
  process.exitCode = 1;
}
