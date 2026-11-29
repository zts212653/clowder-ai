import { commandName } from '../native-effect-shell-tokenizer.mjs';
import { packageManagerInvocation } from './package-manager-invocation.mjs';
import { nonStoppingHelp, stoppedDeploymentsIn } from './self-host-deployments.mjs';
import { executedInvocations, executionChainInvocations } from './shell-invocation.mjs';

/**
 * F300 -- work out what a command line would actually stop.
 *
 * Two rules carry this module, and both were learned by getting them wrong.
 *
 * What a command runs is not this module's question: `shell-invocation.mjs`
 * answers that once, for wrappers, shell strings, pipeline stages and command
 * substitutions alike, and hands back whether it could read all of it. Here we
 * only ask which of those invocations stop something, and what they name.
 *
 * And coverage has to be proven forwards, not assumed from a match. Finding a
 * number is not resolving the target set: `kill -- 9999 0` also signals the
 * caller's whole process group, `kill -- 9999 -1` signals everything, and
 * `cat host.pid | xargs kill 9999` appends operands nobody here can read. Each
 * of those has to come out unresolved, or a single readable pid launders the
 * rest.
 */

const PATTERN_KILLERS = new Set(['pkill', 'killall']);
const KILL_VERBS = new Set(['kill', ...PATTERN_KILLERS]);
const SERVICE_MANAGERS = new Set(['redis-cli', 'systemctl', 'launchctl', 'supervisorctl', 'pm2', 'docker', 'brew']);
const SERVICE_STOP_VERBS = new Set(['shutdown', 'stop', 'restart', 'kill', 'down']);
/**
 * The operands a signal command would act on, given everything after the verb.
 *
 * Returns `undefined` when the set cannot be established -- an operand we
 * cannot read, or a broadcast selector. `0` means "my whole process group" and
 * a negative number means a process group or, at `-1`, everything on the
 * machine; none of those is a set we can compare against ours, so none of them
 * may be treated as resolved.
 */
function signalOperands(operands) {
  const pids = [];
  let sawEndOfOptions = false;
  for (let index = 0; index < operands.length; index++) {
    const token = operands[index];
    if (token === '--') {
      sawEndOfOptions = true;
      continue;
    }
    if (!sawEndOfOptions && token === '-s') {
      index += 1;
      continue;
    }
    if (!sawEndOfOptions && /^-[A-Za-z]/.test(token)) continue; // -TERM, -s
    if (/^\d+$/.test(token)) {
      const pid = Number(token);
      if (pid <= 1) return undefined; // 0 = caller's process group; 1 = init.
      pids.push(pid);
      continue;
    }
    // Negative selectors are process groups (-1 is every process), and anything
    // non-numeric here is a value we did not read.
    return undefined;
  }
  return { pids };
}

/**
 * Which invocation is the killer here, and what follows its verb.
 *
 * The verb is read as an executable name, not as a literal: `/bin/kill` and
 * `kill` are the same program, and spelling one of them out in full is not a
 * permission.
 */
function killerOperands(invocation) {
  if (KILL_VERBS.has(invocation.name ?? '')) {
    if (PATTERN_KILLERS.has(invocation.name) && invocation.operands[0] === '-0') return { isKiller: false };
    if (PATTERN_KILLERS.has(invocation.name)) return { isKiller: true, operands: undefined };
    if (invocation.operands[0] === '-0' && invocation.operands.slice(1).every((value) => /^\d+$/.test(value)))
      return { isKiller: false };
    return { isKiller: true, operands: invocation.operands };
  }
  if (invocation.name === 'xargs') {
    const verbIndex = invocation.operands.findIndex((token) => KILL_VERBS.has(commandName(token) ?? ''));
    if (verbIndex < 0) return { isKiller: false };
    if (PATTERN_KILLERS.has(commandName(invocation.operands[verbIndex]))) {
      return { isKiller: true, operands: undefined };
    }
    return { isKiller: true, operands: invocation.operands.slice(verbIndex + 1), consumesStdin: true };
  }
  return { isKiller: false };
}

function isServiceStop(invocation) {
  if (nonStoppingHelp(invocation)) return false;
  if (packageManagerInvocation(invocation.name, invocation.operands).script === 'preview:process') {
    const index = invocation.operands.indexOf('preview:process');
    return ['start', 'stop'].includes(invocation.operands[index + 1]);
  }
  return (
    SERVICE_MANAGERS.has(invocation.name ?? '') && invocation.operands.some((token) => SERVICE_STOP_VERBS.has(token))
  );
}

/**
 * What an `lsof` producer would print, but only when every one of its arguments
 * is understood.
 *
 * Two things make this strict. Its selection criteria are OR by default (`man
 * lsof`, GENERAL DESCRIPTION), so `lsof -t -p 4242 -i tcp:39003` prints pid 4242
 * *as well as* whoever holds that port -- dropping the `-p` would hide a target.
 * And any flag we do not model could widen the selection in a way we cannot
 * predict, so an unrecognised argument makes the whole producer unreadable
 * rather than partially read.
 *
 * @returns {{pids: number[], ports: number[]} | undefined}
 */
function lsofSelection(invocation) {
  if (!invocation || invocation.name !== 'lsof') return undefined;
  const operands = invocation.operands;

  const pids = [];
  const ports = [];
  let terse = false;

  for (let index = 0; index < operands.length; index++) {
    const token = operands[index];
    // A bare operand is a file/name selector we do not model.
    if (!/^-[a-zA-Z]/.test(token)) return undefined;
    // Combined short flags, e.g. -ti, -nP, -ti:PORT, -tiTCP:PORT. -n and -P only change
    // how names and ports are printed, never which processes are selected.
    let at = 1;
    while (at < token.length && 'tnP'.includes(token[at])) {
      if (token[at] === 't') terse = true;
      at += 1;
    }
    if (at === token.length) continue;
    const flag = token[at];
    if (!'ips'.includes(flag)) return undefined;
    let value = token.slice(at + 1);
    if (flag === 's') {
      // -s PROTO:STATE only narrows the selection; a bare -s prints sizes.
      const state = /^(?:tcp|udp):[a-z_,^]+$/i;
      if (value && !state.test(value)) return undefined;
      if (!value && state.test(operands[index + 1] ?? '')) index += 1;
      continue;
    }
    if (!value) {
      value = operands[index + 1];
      index += 1;
    }

    if (flag === 'p') {
      // `-p s` takes a comma-separated PID set (`man lsof`), so parsing the
      // prefix and stopping would silently drop every target after the first
      // comma while still claiming the producer was fully understood.
      const listed = String(value ?? '').split(',');
      const parsed = listed.map((entry) => (/^\d+$/.test(entry) ? Number(entry) : Number.NaN));
      if (parsed.some((pid) => !Number.isSafeInteger(pid) || pid <= 1)) return undefined;
      pids.push(...parsed);
      continue;
    }
    if (flag === 'i') {
      const port = String(value ?? '').match(/^(?:tcp|udp)?:?(\d{2,5})$/i);
      if (!port) return undefined; // Host/protocol selectors we do not model.
      ports.push(Number(port[1]));
    }
  }

  // Without -t the output carries headers rather than a bare pid list, so it is
  // not something a killer consumes in the shape we are reasoning about.
  if (!terse || (pids.length === 0 && ports.length === 0)) return undefined;
  return { pids, ports };
}

// Filters that pass a pid list from stdin to stdout. Every word must be an option; a number is
// accepted only as the value of head/tail -n or -c. A bare word is a file operand.
const PID_LIST_FILTERS = new Set(['head', 'tail', 'sort', 'uniq']);
const COUNT_OPTIONS = new Set(['-n', '-c']);
function readsOnlyStdin(invocation) {
  if (!PID_LIST_FILTERS.has(invocation.name)) return false;
  const words = invocation.operands;
  for (let at = 0; at < words.length; at += 1) {
    const counted = ['head', 'tail'].includes(invocation.name) && COUNT_OPTIONS.has(words[at]);
    if (counted && /^\d+$/.test(words[at + 1] ?? '')) at += 1;
    else if (!words[at].startsWith('-')) return false;
  }
  return true;
}
// Only standard error may be redirected; stdout must stay in the pipe that feeds the kill.
const keepsStdout = (invocation) => (invocation.redirections ?? []).every(({ operator }) => /^2>/.test(operator));
// A consumer whose stdin is redirected no longer reads the pipe.
const keepsStdin = (invocation) => !(invocation.redirections ?? []).some(({ operator }) => /^\d*</.test(operator));

/**
 * `kill $(lsof -ti :P)` / `kill $(lsof -ti :P | sort -u)`: the kill operand is a substitution
 * whose whole source is one lsof list flowing through stdin-only filters, so the execution
 * graph binds the pid list to this kill. Anything else (several commands, a filter reading a
 * file, stdout redirected, a variable assigned elsewhere) is not proved to feed the kill and
 * stays unresolved.
 */
function consumedSelection(evidence) {
  const substitution = /^"?(?:\$\(([\s\S]*)\)|`([\s\S]*)`)"?$/.exec(evidence);
  if (!substitution) return undefined;
  const graph = executedInvocations(substitution[1] ?? substitution[2], { builtinContext: true });
  if (!graph.complete || graph.pipelines.length !== 1) return undefined;
  const [producer, ...filters] = graph.pipelines[0];
  if (![producer, ...filters].every(keepsStdout) || !filters.every(readsOnlyStdin)) return undefined;
  return lsofSelection(producer);
}

function servicePorts(operands) {
  return operands.flatMap((token, index) => {
    if (token === '-p' || token === '--port') return operands[index + 1] ? [Number(operands[index + 1])] : [];
    const inline = token.match(/^--port=(\d+)$/);
    return inline ? [Number(inline[1])] : [];
  });
}

/**
 * Resolve the stop targets named across these pipelines.
 *
 * `xargs` is the case that matters here: its operand list is whatever it is
 * given plus whatever arrives on stdin, so naming a pid inline proves nothing
 * about the rest. Only the stage feeding it directly can describe that stdin,
 * and only when every argument of that producer is understood.
 */
function resolveStopTargets(pipelines, observations) {
  const pids = [];
  const ports = [];
  let unresolved = false;
  let stops = false;

  for (const pipeline of pipelines) {
    for (const [index, invocation] of pipeline.entries()) {
      // The outer xargs stage owns its stdin target set. Its child is also
      // exposed for effect classification, not a second unconstrained target set.
      if (invocation.inputOwner === 'xargs' && KILL_VERBS.has(invocation.name)) continue;
      const killer = killerOperands(invocation);
      if (killer.isKiller) {
        if (PATTERN_KILLERS.has(invocation.name) && invocation.argvComplete && !invocation.argumentEvidence?.length) {
          const selected = observations.patternTargets?.(invocation.name, invocation.operands);
          if (selected?.complete) {
            stops ||= selected.pids.length > 0;
            pids.push(...selected.pids);
            continue;
          }
        }
        stops = true;
        if (killer.consumesStdin) {
          // Only what feeds this stage directly can describe its stdin. An
          // earlier producer says nothing once something in between replaces
          // the stream: in `lsof -ti tcp:P | cat host.pid | xargs kill` the
          // pids come from the file, and the port never constrained them. The same holds when
          // the producer's stdout or this consumer's stdin is redirected away from the pipe.
          const feeder = index > 0 ? pipeline[index - 1] : undefined;
          const producer = feeder && keepsStdout(feeder) && keepsStdin(invocation) ? lsofSelection(feeder) : undefined;
          if (producer) {
            pids.push(...producer.pids);
            ports.push(...producer.ports);
          } else {
            unresolved = true;
          }
        }
        // Inline operands still count, but they never make stdin readable.
        const operands = killer.operands === undefined ? undefined : signalOperands(killer.operands);
        if (operands) pids.push(...operands.pids);
        else {
          unresolved = true;
          // A port selection names this kill's targets only when the kill consumes it.
          for (const evidence of invocation.argumentEvidence ?? []) {
            const selection = consumedSelection(evidence);
            if (!selection) continue;
            pids.push(...selection.pids);
            ports.push(...selection.ports);
          }
        }
        continue;
      }

      if (isServiceStop(invocation)) {
        stops = true;
        ports.push(...servicePorts(invocation.operands));
      }
    }
  }

  return { pids, ports, unresolved, stops };
}

/**
 * @returns {readonly {stopClass: boolean, unresolved: boolean, pids: number[], ports: number[],
 *   deployments: {deploymentId?: string, projectRoot?: string}[], text: string}[]}
 */
export function analyseCommands(raw, cwd, observations = {}) {
  raw = String(raw ?? '');
  const observed = executedInvocations(raw, { cwd, builtinContext: true });
  const chained = executionChainInvocations(raw, { cwd, builtinContext: true });
  observed.pipelines.push(...chained.pipelines);
  const quiet = { stopClass: false, unresolved: false, pids: [], ports: [], deployments: [], text: raw };
  const deployments = stoppedDeploymentsIn(observed.pipelines.flat(), cwd);
  const { pids, ports, unresolved, stops } = resolveStopTargets(observed.pipelines, observations);
  const namesNothing = pids.length === 0 && ports.length === 0 && deployments.length === 0;
  const commands =
    deployments.length === 0 && !stops
      ? [quiet]
      : [{ stopClass: true, unresolved: unresolved || namesNothing, pids, ports, deployments, text: raw }];
  return commands;
}

export function hasPatternKiller(raw, cwd) {
  return executedInvocations(raw, { cwd, builtinContext: true })
    .pipelines.flat()
    .some(({ name }) => PATTERN_KILLERS.has(name));
}
