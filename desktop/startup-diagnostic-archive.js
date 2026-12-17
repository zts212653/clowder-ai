function projectedError(line) {
  const schema =
    /A discriminator value for key `([^`\r\n]{1,100})` could not be extracted from all schema options/.exec(line);
  if (schema) {
    const field = ['kind', 'type', 'mode', 'source'].includes(schema[1]) ? schema[1] : '<field>';
    return `Error: A discriminator value for key \`${field}\` could not be extracted from all schema options`;
  }
  const code =
    /\b(EPERM|EACCES|ENOENT|EADDRINUSE|EADDRNOTAVAIL|ERR_MODULE_NOT_FOUND|MODULE_NOT_FOUND|SQLITE_BUSY)\b/.exec(line);
  if (code) return [code[1], /\b(symlink|open|read|mkdir|listen|spawn)\b/.exec(line)?.[1]].filter(Boolean).join(' ');
  const generic = /^(TypeError|SyntaxError|ReferenceError|RangeError|AggregateError|Error):\s/.exec(line.trim());
  return generic && generic[1] + '：服务异常。详细信息见本机日志。';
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

// The native shell already receives all three children's stdout/stderr. Project only known startup
// events at that boundary, before the mixed desktop.log truncates stderr or spans another launch.
function createStartupDiagnostics({ frontendPort, apiPort, redisPort }) {
  const ports = { web: frontendPort, api: apiPort, redis: redisPort };
  const lines = { desktop: [], api: [], web: [], redis: [] };
  const failures = {};
  const exits = {};
  let readiness;
  const started = new Date().toISOString();
  function append(service, message) {
    const events = lines[service];
    if (events.length === 60) events.shift();
    events.push(`${new Date().toISOString()} ${message}`);
  }
  function record(service, chunk) {
    for (const line of String(chunk).slice(0, 16384).split(/\r?\n/)) {
      const error = projectedError(line);
      if (error) failures[service] ??= error;
      const message = error || projectedStartupEvent(service, line, ports[service]);
      if (message) append(service, message);
    }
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
      append(service, `exit: ${exits[service]}`);
    },
    summary(service) {
      // A timeout describes the process before shutdown, not the subsequent drain.
      const exit = readiness?.service === service && readiness.state === 'timed-out' ? undefined : exits[service];
      if (!failures[service] && exit === undefined) return '';
      const label = service === 'desktop' ? 'Desktop' : `${service.toUpperCase()} · 端口 ${ports[service]}`;
      const failure = failures[service];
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
      const summary = {
        version: 1,
        started,
        platform: process.platform,
        arch: process.arch,
        electron: process.versions.electron,
        ports,
        exits,
        failures,
        ...(readiness ? { readiness } : {}),
      };
      files['summary.json'] = strToU8(JSON.stringify(summary, null, 2));
      return zipSync(files);
    },
  };
}

module.exports = { createStartupDiagnostics };
