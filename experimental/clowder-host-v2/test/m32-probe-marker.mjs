import assert from 'node:assert/strict';

// Restored packages can start probing before the HTTP listener opens.
// The launcher writes its preflight in this same process before importing Host.
export function restartBoundary(preflight, instance, listening, prior, stops) {
  assert.equal(stops.length, 1);
  const [stop] = stops;
  assert.equal(stop.pid, prior.pid);
  assert.notEqual(prior.pid, listening.pid);
  assert.ok(prior.lastLine < stop.line && stop.line < listening.line);
  assert.equal(preflight.instance, instance);
  assert.equal(preflight.flavor, 'slow');
  assert.equal(preflight.dataExists, true);
  assert.equal(preflight.pid, listening.pid);
  const at = Date.parse(preflight.at);
  assert.ok(stop.at <= at && at <= listening.at);
  return { pid: listening.pid, at, line: stop.line };
}

// The worker posts native.spawn to the host. The child can consume the
// request before the host thread records that event. Bind both to this boot.
export function verifyStall(marker, launch, host, carrier, outcome, observedAt) {
  assert.ok(Number.isSafeInteger(host.pid) && Number.isSafeInteger(launch.pid));
  assert.equal(marker.parentPid, host.pid);
  assert.equal(marker.pid, launch.pid);
  assert.equal(marker.method, carrier === 'acp' ? 'initialize' : '--version');
  assert.ok(launch.at >= host.at && marker.at >= host.at);
  if (outcome) assert.ok(marker.at < outcome.at && launch.at < outcome.at);
  else assert.ok(marker.at <= observedAt && launch.at <= observedAt);
}
