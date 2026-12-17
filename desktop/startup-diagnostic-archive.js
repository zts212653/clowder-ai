const fs = require('node:fs');
const path = require('node:path');

const MAX_SUMMARY_LENGTH = 240;
const MAX_TAIL_LINE_LENGTH = 300;
const MAX_TAIL_LINES = 8;
const EXPORTED_TAIL_LINES = 6;
const MAX_STARTUP_MESSAGE_LENGTH = 200;
const MAX_STATE_FILE_BYTES = 64 * 1024;
// SIGTERM is the planned drain signal sent while stopping services (including a
// readiness timeout), so only genuinely abnormal terminations count as crashes.
const FAILURE_SIGNALS = new Set(['SIGKILL', 'SIGABRT', 'SIGSEGV']);

function truncate(text, max) {
  if (text.length <= max) return text;
  return `${text.slice(0, Math.max(0, max - 1))}…`;
}

// Everything newly surfaced by this module (error summaries, stderr excerpts,
// startup-state text) passes through this redaction step before it is stored.
function sanitizeText(value, max = MAX_SUMMARY_LENGTH) {
  let text = String(value ?? '');
  if (text.length > 16384) text = text.slice(0, 16384);
  text = text
    .replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, ' ')
    .replace(/\b([a-z][a-z0-9+.-]{1,15}:\/\/)[^\s/@]+@/gi, '$1[redacted]@')
    .replace(
      /\b(proxy-authorization|authorization)\s*[:=]\s*(?:(?:bearer|basic|token)\s+)?[^\s,;"']+/gi,
      '$1: [redacted]',
    )
    .replace(/\bbearer\s+[A-Za-z0-9._~+/=-]+/gi, '[redacted]')
    .replace(/\b(set-cookie|cookie)\s*:\s*[^\r\n]+/gi, '$1: [redacted]')
    .replace(
      /(["']?)((?:[A-Za-z0-9]+[_-])*(?:token|secret|password|passwd|api[_-]?key|access[_-]?token|refresh[_-]?token|session[_-]?id|authorization|cookie))\1\s*[:=]\s*(?!\[redacted\])(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\r\n,;}&]+)/gi,
      '$1$2$1: [redacted]',
    )
    .replace(/\beyJ[A-Za-z0-9_-]{4,}(?:\.[A-Za-z0-9_-]+)*/g, '[redacted]')
    .replace(/\b(?:sk|pk|rk)-(?:proj-|ant-)?[A-Za-z0-9_-]{6,}/g, '[redacted]')
    .replace(/\bgh[pousr]_[A-Za-z0-9_]{6,}/g, '[redacted]')
    .replace(/\bgithub_pat_[A-Za-z0-9_]{8,}/g, '[redacted]')
    .replace(/\bxox[baprs]-[A-Za-z0-9_-]{6,}/g, '[redacted]')
    .replace(/(?:[A-Za-z]:[\\/]+Users[\\/]+|[\\/](?:Users|home)[\\/]+)[^\\/\s"'`]+(?: [^\\/\s"'`]+)?/gi, '[home]')
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return truncate(text, max);
}

// Recognizes any `*Error:` / `*Exception:` class name (or a bare `Error:`) at a
// message boundary, optionally behind a timestamp, `[api]` or `Fatal error:`
// prefix. Returns only the class name plus its bounded, redacted message.
function extractCustomError(value, max = MAX_SUMMARY_LENGTH) {
  const text = String(value ?? '')
    .replace(/[\r\n\t]+/g, ' ')
    .slice(0, 16384);
  const match = /(?:^|[^A-Za-z0-9_$])([A-Z][A-Za-z0-9_$]{0,80}(?:Error|Exception)|Error):\s*(.*)$/.exec(text);
  if (!match) return '';
  const className = match[1];
  const message = sanitizeText(match[2], max);
  if (!message) return className;
  return sanitizeText(`${className}: ${message}`, max);
}

function discriminatorError(line) {
  const schema =
    /A discriminator value for key `([^`\r\n]{1,100})` could not be extracted from all schema options/.exec(
      String(line ?? ''),
    );
  if (!schema) return '';
  const field = ['kind', 'type', 'mode', 'source'].includes(schema[1]) ? schema[1] : '<field>';
  return `Error: A discriminator value for key \`${field}\` could not be extracted from all schema options`;
}

function projectedError(line) {
  const schema = discriminatorError(line);
  if (schema) return schema;
  const code =
    /\b(EPERM|EACCES|ENOENT|EADDRINUSE|EADDRNOTAVAIL|ERR_MODULE_NOT_FOUND|MODULE_NOT_FOUND|SQLITE_BUSY)\b/.exec(line);
  if (code) return [code[1], /\b(symlink|open|read|mkdir|listen|spawn)\b/.exec(line)?.[1]].filter(Boolean).join(' ');
  const generic = /^(TypeError|SyntaxError|ReferenceError|RangeError|AggregateError|Error):\s/.exec(line.trim());
  if (generic) return generic[1] + '：服务异常。详细信息见本机日志。';
  return extractCustomError(line) || undefined;
}

function firstString(...values) {
  for (const value of values) {
    if (typeof value === 'string' && value.trim()) return value;
  }
  return '';
}

function safeType(value) {
  const text = String(value ?? '').trim();
  return /^[A-Za-z_$][A-Za-z0-9_$.-]{0,80}$/.test(text) ? text : '';
}

function safeCode(value) {
  const text = String(value ?? '').trim();
  return /^[A-Za-z0-9_.-]{1,64}$/.test(text) ? text : '';
}

// Pino error/fatal JSON lines (numeric level 50 or 60) only. Arbitrary JSON is
// never echoed: its value is either summarized through known fields or dropped.
function projectedPinoError(line) {
  let parsed;
  try {
    parsed = JSON.parse(line);
  } catch {
    return '';
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return '';
  if (parsed.level !== 50 && parsed.level !== 60) return '';
  const err = parsed.err && typeof parsed.err === 'object' && !Array.isArray(parsed.err) ? parsed.err : null;
  const type = safeType(firstString(err?.type, err?.name, parsed.name));
  const code = safeCode(firstString(err?.code, parsed.code));
  const message = firstString(err?.message, parsed.message, typeof parsed.err === 'string' ? parsed.err : '');
  const msg = firstString(parsed.msg);
  let summary = '';
  if (message) {
    summary = type && !message.startsWith(type) ? `${type}: ${message}` : message;
  } else if (msg) {
    const embedded = extractCustomError(msg);
    if (embedded) summary = embedded;
    else if (type && !msg.includes(type)) summary = `${type}: ${msg}`;
    else summary = msg;
  } else if (type) {
    summary = type;
  }
  if (!summary && typeof err?.stack === 'string') {
    summary = extractCustomError(err.stack) || firstString(err.stack.split(/\r?\n/)[0]);
  }
  let combined = summary;
  if (code && !combined.includes(code)) combined = combined ? `${combined} [${code}]` : `[${code}]`;
  const schema = discriminatorError(combined);
  if (schema) return schema;
  return combined ? sanitizeText(combined, MAX_SUMMARY_LENGTH) : '';
}

// Returns the JSON object candidate for a log line, allowing one `[tag]`
// prefix, or null when the line is plain text. Covers pino `{...}` payloads.
function structuredJsonLine(line) {
  const trimmed = String(line ?? '').trim();
  if (!trimmed) return null;
  if (trimmed.startsWith('{')) return trimmed;
  const prefixed = /^\[[^\]]{1,32}\]\s+(\{.*)$/.exec(trimmed);
  if (prefixed) return prefixed[1];
  if (trimmed.startsWith('[')) {
    try {
      if (Array.isArray(JSON.parse(trimmed))) return trimmed;
    } catch {
      // A bracketed log tag such as `[api]` or `[console.error]` is plain text.
    }
  }
  return null;
}

function projectedStartupEvent(service, line, port) {
  if (line.includes('[desktop-startup]')) {
    const phase =
      /"phase":"(all-services|sync-resource-preflight|redis-ready|api-port-ready|web-http-ready|configuration|require-next|prepare|listen|firstRequest|firstResponse|services-ready|renderer-visible|renderer-did-finish-load)"/.exec(
        line,
      );
    if (!phase) return;
    const state = /"state":"(start|complete|failed)"/.exec(line)?.[1];
    const duration = /"durationMs":(\d{1,12})(?:[,}])/.exec(line)?.[1];
    return ['[desktop-startup]', phase[1], state, duration && duration + 'ms'].filter(Boolean).join(' ');
  }
  const stage = /^(?:startup phase: )?(preparing|storage|services|interface|ready|failed)$/.exec(line);
  if (stage) return 'startup phase: ' + stage[1];
  if (service === 'redis') {
    if (/Ready to accept connections/i.test(line)) return 'Ready to accept connections';
    if (/Running mode=standalone, port=\d+/.test(line)) return 'Running mode=standalone, port=' + port;
  }
  if (service === 'web') {
    const timing = /^(?:[✓✔]\s*)?Ready in (\d{1,8})\s*(ms|s)\b/.exec(line.trim());
    if (timing) return 'Ready in ' + timing[1] + timing[2];
  }
  if (service === 'api' && line.includes('[api-startup]')) {
    const phase =
      /"phase":"(node-bootstrap|module-loading|http-listening|program-read-ahead-(?:start|progress|complete)|exit:\d{1,3})"/.exec(
        line,
      );
    if (phase) return '[api-startup] ' + phase[1];
  }
}

function isFailureExit(code, signal) {
  if (Number.isInteger(code)) return code !== 0;
  return FAILURE_SIGNALS.has(signal);
}

function readStartupState(startupStatePath) {
  if (!startupStatePath) return undefined;
  try {
    const stat = fs.statSync(startupStatePath);
    if (!stat.isFile() || stat.size > MAX_STATE_FILE_BYTES) return undefined;
    const parsed = JSON.parse(fs.readFileSync(startupStatePath, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
    const state = {};
    const phase = typeof parsed.phase === 'string' ? sanitizeText(parsed.phase, 40) : '';
    if (phase) state.phase = phase;
    for (const key of ['startedAt', 'updatedAt']) {
      const value = parsed[key];
      if (typeof value === 'number' && Number.isFinite(value)) state[key] = value;
      else if (typeof value === 'string') {
        const stamp = sanitizeText(value, 40);
        if (/^\d{4}-\d{2}-\d{2}T[\d:.+-]+Z?$/.test(stamp)) state[key] = stamp;
      }
    }
    if (typeof parsed.elapsedMs === 'number' && Number.isFinite(parsed.elapsedMs) && parsed.elapsedMs >= 0) {
      state.elapsedMs = Math.trunc(parsed.elapsedMs);
    }
    const message = typeof parsed.message === 'string' ? sanitizeText(parsed.message, MAX_STARTUP_MESSAGE_LENGTH) : '';
    if (message) state.message = message;
    return Object.keys(state).length ? state : undefined;
  } catch {
    return undefined;
  }
}

function inlineFatalFields(line) {
  const fields = [];
  for (const key of ['name', 'message', 'code']) {
    const quoted = new RegExp(`(?:^|[^A-Za-z0-9_$])${key}\\s*:\\s*(['"])([\\s\\S]{1,400}?)\\1`, 'i').exec(line);
    if (quoted) fields.push({ key, value: quoted[2] });
  }
  return fields;
}

// The native shell already receives all three children's stdout/stderr. Project only known startup
// events at that boundary, before the mixed desktop.log truncates stderr or spans another launch.
function createStartupDiagnostics({ frontendPort, apiPort, redisPort }, options = {}) {
  const ports = { web: frontendPort, api: apiPort, redis: redisPort };
  const lines = { desktop: [], api: [], web: [], redis: [] };
  const projectedFailures = {};
  const failedExits = {};
  const tails = { desktop: [], api: [], web: [], redis: [] };
  const fatalContexts = {};
  const exits = {};
  let readiness;
  const started = new Date().toISOString();
  const startupStatePath =
    options && typeof options === 'object'
      ? typeof options.startupStatePath === 'string'
        ? options.startupStatePath
        : typeof options.logDir === 'string'
          ? path.join(options.logDir, 'startup-state.json')
          : typeof options.userDataRoot === 'string'
            ? path.join(options.userDataRoot, 'data', 'logs', 'startup-state.json')
            : null
      : null;
  function append(service, message) {
    const events = lines[service];
    if (events.length === 60) events.shift();
    events.push(`${new Date().toISOString()} ${message}`);
  }
  function rememberTail(service, text) {
    const snippet = sanitizeText(text, MAX_TAIL_LINE_LENGTH);
    if (!snippet) return;
    const tail = tails[service];
    if (!tail) return;
    if (tail.length >= MAX_TAIL_LINES) tail.shift();
    tail.push(snippet);
  }
  function createFatalContext() {
    return { active: true, name: '', message: '', code: '' };
  }
  function setFatalField(context, key, rawValue) {
    let value = String(rawValue ?? '').trim();
    if (value.length >= 2) {
      const first = value[0];
      const last = value[value.length - 1];
      if ((first === "'" && last === "'") || (first === '"' && last === '"')) value = value.slice(1, -1).trim();
    }
    if (key === 'name') {
      if (/^[A-Za-z_$][A-Za-z0-9_$]{0,80}$/.test(value)) context.name = value;
    } else if (key === 'code') {
      if (/^[A-Za-z0-9_.-]{1,64}$/.test(value)) context.code = value;
    } else {
      const message = sanitizeText(value, MAX_STARTUP_MESSAGE_LENGTH);
      if (message) context.message = message;
    }
  }
  // `[api] Fatal error: {` / `  name: '...'` / `  message: '...'` / `  code: '...'`
  // is what console.error prints for custom error classes. Remember only those
  // bounded fields; the raw object (including its stack lines) is never echoed
  // into the archive or projected as a standalone error.
  function updateFatalContext(service, line) {
    let context = fatalContexts[service];
    if (/\bFatal error\b/i.test(line)) {
      context = createFatalContext();
      fatalContexts[service] = context;
      const fields = inlineFatalFields(line);
      for (const { key, value } of fields) setFatalField(context, key, value);
      if (fields.length) {
        if (line.includes('}')) context.active = false;
        return true;
      }
      if (/\{\s*$/.test(line)) return true;
      // `Fatal error: <custom error text>` is projected by projectedError below.
      context.active = false;
      return false;
    }
    if (!context?.active) return false;
    if (/^\s*\}\s*$/.test(line)) {
      context.active = false;
      return true;
    }
    const field = /^\s*(?:\[[^\]]{1,32}\]\s+)?(name|message|code)\s*:\s*(.+?)\s*,?\s*$/.exec(line);
    if (field) setFatalField(context, field[1], field[2]);
    return true;
  }
  function fatalFailure(service) {
    const context = fatalContexts[service];
    if (!context || !(context.name || context.message || context.code)) return '';
    let summary = '';
    if (context.name && context.message) {
      summary = context.message.startsWith(context.name) ? context.message : `${context.name}: ${context.message}`;
    } else {
      summary = context.message || context.name || '';
    }
    if (context.code && !summary.includes(context.code)) {
      summary = summary ? `${summary} [${context.code}]` : `[${context.code}]`;
    }
    if (!summary) return '';
    const schema = discriminatorError(summary);
    if (schema) return schema;
    return sanitizeText(summary, MAX_SUMMARY_LENGTH);
  }
  function looksLikeErrorLine(text) {
    return /\b(?:error|errors|fatal|exception|failed|failure|uncaught|unhandled|panic|abort(?:ed)?|crash(?:ed)?|refused|denied)\b|(?:Error|Exception):|ERR!/i.test(
      text,
    );
  }
  function fallbackFailure(service, code, signal) {
    const fatal = fatalFailure(service);
    if (fatal) return fatal;
    const tail = tails[service] || [];
    const errorLine = [...tail].reverse().find(looksLikeErrorLine) || tail[tail.length - 1] || '';
    const status = Number.isInteger(code) ? `退出状态 ${code}` : `终止信号 ${signal}`;
    if (errorLine) return sanitizeText(`服务异常退出（${status}）：${errorLine}`, MAX_SUMMARY_LENGTH);
    return `服务异常退出（${status}），未捕获到错误输出，请查看日志。`;
  }
  function effectiveFailure(service) {
    if (projectedFailures[service]) return projectedFailures[service];
    const failed = failedExits[service];
    return failed ? fallbackFailure(service, failed.code, failed.signal) : undefined;
  }
  function failureSnapshot() {
    const snapshot = { ...projectedFailures };
    for (const service of Object.keys(failedExits)) {
      if (!snapshot[service]) snapshot[service] = effectiveFailure(service);
    }
    return snapshot;
  }
  function tailSnapshot() {
    const snapshot = {};
    for (const service of Object.keys(tails)) {
      const tail = tails[service];
      if (!tail.length) continue;
      if (!projectedFailures[service] && !failedExits[service]) continue;
      snapshot[service] = tail.slice(-EXPORTED_TAIL_LINES);
    }
    return snapshot;
  }
  function handleLine(service, rawLine) {
    const line = String(rawLine ?? '');
    if (!line.trim()) return;
    const event = projectedStartupEvent(service, line, ports[service]);
    if (event) {
      append(service, event);
      return;
    }
    const json = structuredJsonLine(line);
    if (json) {
      const pino = projectedPinoError(json);
      if (pino) {
        projectedFailures[service] ??= pino;
        append(service, pino);
        rememberTail(service, pino);
      }
      return;
    }
    const fatalLine = updateFatalContext(service, line);
    rememberTail(service, line);
    if (fatalLine) return;
    const error = projectedError(line);
    if (error) projectedFailures[service] ??= error;
    if (error) append(service, error);
  }
  function record(service, chunk) {
    for (const line of String(chunk).slice(0, 16384).split(/\r?\n/)) handleLine(service, line);
  }
  return {
    record,
    observeOutput(service, stream, include = () => true) {
      if (!stream) return;
      let tail = '';
      stream.on('data', (chunk) => {
        if (!include()) {
          tail = '';
          return;
        }
        const parts = (tail + String(chunk)).split(/\r?\n/);
        tail = parts.pop().slice(0, 16384);
        for (const line of parts) record(service, line);
      });
      stream.once('end', () => {
        if (tail && include()) record(service, tail);
      });
    },
    serviceState(service, state) {
      append(service, `${service} ${state} (port ${ports[service]})`);
    },
    readinessFailure(details) {
      readiness = details;
      const { service, state, port, waitMs, exit } = details;
      const label = service === 'api' ? 'API' : 'Web';
      append(
        service,
        state === 'timed-out'
          ? `${label} did not start within ${waitMs / 1000}s (HTTP port ${port})`
          : `${label} ${state} (HTTP port ${port}${exit === undefined ? '' : `, exit ${exit}`})`,
      );
    },
    exit(service, code, signal) {
      exits[service] = Number.isInteger(code)
        ? code
        : ['SIGTERM', 'SIGKILL', 'SIGABRT', 'SIGSEGV'].includes(signal)
          ? signal
          : 'unknown';
      if (isFailureExit(code, signal)) failedExits[service] = { code, signal };
      else delete failedExits[service];
      append(service, `exit: ${exits[service]}`);
    },
    summary(service) {
      // A timeout describes the process before shutdown, not the subsequent drain.
      const timedOut = readiness?.service === service && readiness.state === 'timed-out';
      const exit = timedOut ? undefined : exits[service];
      const failure = timedOut ? projectedFailures[service] : effectiveFailure(service);
      if (!failure && exit === undefined) return '';
      const label = service === 'desktop' ? 'Desktop' : `${service.toUpperCase()} · 端口 ${ports[service]}`;
      const schema = failure && /^Error: A discriminator value for key `([^`]+)`/.exec(failure);
      const reasons = {
        EPERM: '系统拒绝了文件操作，请检查安装文件和数据目录的访问权限。',
        EACCES: '访问被拒绝，请检查服务所需文件或端口的权限。',
        ENOENT: '未找到服务所需的文件或程序。',
        ERR_MODULE_NOT_FOUND: '缺少服务所需的组件，请检查安装文件。',
        MODULE_NOT_FOUND: '缺少服务所需的组件，请检查安装文件。',
        EADDRINUSE: '服务端口已被占用。',
        EADDRNOTAVAIL: '服务无法绑定本机地址。',
        SQLITE_BUSY: '本地数据库正在使用中。',
      };
      const reason = schema
        ? `服务无法识别按“${schema[1]}”区分的数据类型，初始化已停止。请导出诊断 ZIP 交给维护者。`
        : reasons[failure?.split(' ')[0]] || failure || '服务提前退出，当前日志未能确定具体原因。';
      return [label, exit === undefined ? '' : `退出状态 ${exit}`, reason].filter(Boolean).join(' · ');
    },
    archive() {
      const { zipSync, strToU8 } = require('fflate');
      const files = Object.fromEntries(
        Object.entries(lines).map(([name, entries]) => [
          name + '.log',
          strToU8((entries.join('\n') || 'No startup events observed for this process.') + '\n'),
        ]),
      );
      const startupState = readStartupState(startupStatePath);
      const failureTails = tailSnapshot();
      const summary = {
        version: 1,
        started,
        platform: process.platform,
        arch: process.arch,
        electron: process.versions.electron,
        ports,
        exits,
        failures: failureSnapshot(),
        ...(readiness ? { readiness } : {}),
        ...(startupState ? { startupState } : {}),
        ...(Object.keys(failureTails).length ? { failureTails } : {}),
      };
      files['summary.json'] = strToU8(JSON.stringify(summary, null, 2));
      return zipSync(files);
    },
  };
}

module.exports = { createStartupDiagnostics };
