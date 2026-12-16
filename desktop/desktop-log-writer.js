const fs = require('node:fs');
const { randomUUID } = require('node:crypto');
const path = require('node:path');

const UUID = '[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}';
const SEGMENT_LABEL = 'Managed desktop.log segment ';
const SEGMENT_RECORD = new RegExp(
  `^\\[[^\\]\\r\\n]{24}\\] \\[desktop\\] ${SEGMENT_LABEL.replace('.', '\\.')}(${UUID})\\n`,
);
const ARCHIVE_SUFFIX = new RegExp(`^([1-9]\\d{0,14})\\.(${UUID})\\.log$`);
const LEGACY_ARCHIVE_PREFIX = 'legacy-';
const LEGACY_ARCHIVE_SUFFIX = '.bak';
const TRUNCATION_MARKER = '… [truncated]\n';
const RETRY_DELAY_MS = 5_000;
const DESKTOP_LOG_RETENTION_DAYS = Object.freeze([7, 10, 30, 90]);
const DEFAULT_RETENTION_DAYS = DESKTOP_LOG_RETENTION_DAYS[0];
const CLEANUP_INTERVAL_MS = 60 * 60 * 1000;
const DAY_MS = 24 * CLEANUP_INTERVAL_MS;

function createDesktopLogRetentionPreference(userDataRoot, reportDiagnostic) {
  const filename = path.join(userDataRoot, 'desktop-log-retention.json');
  let days;
  let reportedIssue;
  return {
    getDays() {
      if (days !== undefined) return days;
      let saved;
      try {
        saved = JSON.parse(fs.readFileSync(filename, 'utf8'));
      } catch (error) {
        if (error.code === 'ENOENT') {
          days = DEFAULT_RETENTION_DAYS;
          reportedIssue = undefined;
        } else {
          // An unreadable preference may still hold a longer tier; keep archives
          // until the saved value can be read again instead of assuming 7 days.
          const issue = error.code ?? error.message;
          if (issue !== reportedIssue) {
            reportDiagnostic(`Warning: desktop log retention preference unreadable (${issue})`);
            reportedIssue = issue;
          }
        }
        return days;
      }
      days = DESKTOP_LOG_RETENTION_DAYS.includes(saved) ? saved : DEFAULT_RETENTION_DAYS;
      reportedIssue = undefined;
      return days;
    },
    setDays(value) {
      if (!DESKTOP_LOG_RETENTION_DAYS.includes(value)) return false;
      const temporary = `${filename}.${randomUUID()}.tmp`;
      try {
        fs.writeFileSync(temporary, `${value}\n`, { flag: 'wx' });
        fs.renameSync(temporary, filename);
        days = value;
        return true;
      } catch (error) {
        try {
          fs.unlinkSync(temporary);
        } catch {}
        reportDiagnostic(`Warning: desktop log retention preference not saved (${error.code ?? error.message})`);
        return false;
      }
    },
  };
}

function readSegmentId(filename) {
  const buffer = Buffer.alloc(128);
  const handle = fs.openSync(filename, 'r');
  try {
    const size = fs.readSync(handle, buffer, 0, buffer.length, 0);
    return SEGMENT_RECORD.exec(buffer.toString('utf8', 0, size))?.[1];
  } finally {
    fs.closeSync(handle);
  }
}

function removeExpiredArchive(candidate, id, cutoff) {
  const archive = fs.lstatSync(candidate, { throwIfNoEntry: false });
  // Use the last write, so recent records inside an older segment are retained.
  if (archive?.isFile() && archive.nlink === 1 && archive.mtimeMs < cutoff && readSegmentId(candidate) === id) {
    fs.unlinkSync(candidate);
  }
}

function removeExpiredArchives(directory, archives, cutoff) {
  let cleanupIssue;
  try {
    for (const { name, id } of archives) {
      try {
        removeExpiredArchive(path.join(directory, name), id, cutoff);
      } catch (error) {
        cleanupIssue ??= error.code ?? error.message;
      }
    }
  } catch (error) {
    cleanupIssue ??= error.code ?? error.message;
  }
  return cleanupIssue;
}

// Truncate on a UTF-8 code point boundary so a bounded active log never ends
// inside a multi-byte sequence and still carries a visible truncation marker.
function truncateUtf8(text, maxBytes) {
  if (maxBytes <= 0) return '';
  if (Buffer.byteLength(text) <= maxBytes) return text;
  const markerBytes = Buffer.byteLength(TRUNCATION_MARKER);
  const contentBudget = maxBytes - markerBytes;
  const limit = contentBudget > 0 ? contentBudget : maxBytes;
  let prefix = '';
  let used = 0;
  for (const character of text) {
    const size = Buffer.byteLength(character);
    if (used + size > limit) break;
    prefix += character;
    used += size;
  }
  return contentBudget > 0 ? prefix + TRUNCATION_MARKER : prefix;
}

function createDesktopLogWriter(
  filename,
  {
    maxBytes = 32 * 1024 * 1024,
    getRetentionDays = () => DEFAULT_RETENTION_DAYS,
    reportDiagnostic = console.error,
  } = {},
) {
  const directory = path.dirname(filename);
  const archivePrefix = `${path.basename(filename)}.`;
  let retryAt = 0;
  let rotationIssue;
  let writeIssue;
  let unmanagedIssue;
  let lastRetentionDays;
  let nextCleanupAt = 0;
  const listArchives = () =>
    fs
      .readdirSync(directory, { withFileTypes: true })
      .flatMap((entry) => {
        if (!entry.isFile() || !entry.name.startsWith(archivePrefix)) return [];
        const match = ARCHIVE_SUFFIX.exec(entry.name.slice(archivePrefix.length));
        return match ? [{ name: entry.name, sequence: Number(match[1]), id: match[2] }] : [];
      })
      .sort((a, b) => b.sequence - a.sequence);

  const pruneArchivesIfDue = (now, archives) => {
    const days = getRetentionDays();
    // An unknown preference state must never delete against the 7-day default.
    if (days === undefined) return;
    if (days === lastRetentionDays && now < nextCleanupAt) return;
    lastRetentionDays = days;
    nextCleanupAt = now + CLEANUP_INTERVAL_MS;
    let cleanupIssue;
    try {
      cleanupIssue = removeExpiredArchives(directory, archives ?? listArchives(), now - days * DAY_MS);
    } catch (error) {
      cleanupIssue = error.code ?? error.message;
    }
    if (cleanupIssue) reportDiagnostic(`Warning: desktop.log archive cleanup deferred (${cleanupIssue})`);
  };

  // Preserve an unmanaged (legacy or otherwise unrecognized) active log by
  // renaming it to a clearly non-managed archive. The bytes stay intact and
  // this name is never matched by listArchives, so retention cannot delete it.
  const archiveUnmanagedActive = (now) => {
    const timestamp = new Date(now).toISOString().replace(/[:.]/g, '-');
    for (let attempt = 0; attempt < 8; attempt += 1) {
      const name = `${archivePrefix}${LEGACY_ARCHIVE_PREFIX}${timestamp}-${randomUUID()}${LEGACY_ARCHIVE_SUFFIX}`;
      const destination = path.join(directory, name);
      if (fs.lstatSync(destination, { throwIfNoEntry: false })) continue;
      fs.renameSync(filename, destination);
      return name;
    }
    throw Object.assign(new Error('legacy desktop.log archive name unavailable'), { code: 'EEXIST' });
  };

  const classifyWrite = (lineBytes, now) => {
    const active = fs.lstatSync(filename, { throwIfNoEntry: false });
    if (!active) return { kind: 'new' };
    if (!active.isFile()) return { kind: 'non-regular' };
    if (active.size === 0) return { kind: 'new' };
    if (active.size + lineBytes <= maxBytes) return { kind: 'append' };
    let id;
    try {
      id = readSegmentId(filename);
    } catch {
      id = undefined;
    }
    // A regular active file without a readable managed header is pre-existing
    // history from an older build (or a restored file). Adopt it on rotation
    // instead of deferring forever and appending without a bound.
    if (!id) return { kind: 'adopt' };
    if (now < retryAt) return { kind: 'append' };
    return { kind: 'rotate', id };
  };

  const reportUnmanagedIssue = (key, message) => {
    if (key === unmanagedIssue) return;
    unmanagedIssue = key;
    reportDiagnostic(message);
  };

  // Returns { segment } for a fresh segment, { dropped: true } when the
  // unmanaged active file could not be preserved, or { deferral } when a
  // managed rotation failed and the caller should record the deferred state.
  const prepareSegment = (plan, now, record) => {
    if (plan.kind === 'new') {
      unmanagedIssue = undefined;
      return { segment: { warnings: [] } };
    }
    if (plan.kind === 'adopt') {
      let archivedName;
      try {
        archivedName = archiveUnmanagedActive(now);
      } catch (error) {
        const reason = error.code ?? error.message;
        reportUnmanagedIssue(
          `unmanaged:${reason}`,
          `Warning: desktop.log rotation blocked (${reason}); unmanaged active log preserved, incoming line skipped`,
        );
        return { dropped: true };
      }
      unmanagedIssue = undefined;
      const adopted = `Warning: desktop.log rotation adopted unmanaged history (archived as ${archivedName})`;
      reportDiagnostic(adopted);
      return { segment: { warnings: [record(adopted)] } };
    }
    unmanagedIssue = undefined;
    if (plan.kind !== 'rotate') return {};
    try {
      const archives = listArchives();
      const sequence = (archives[0]?.sequence ?? 0) + 1;
      const name = `${archivePrefix}${sequence}.${plan.id}.log`;
      fs.renameSync(filename, path.join(directory, name));
      archives.unshift({ name, sequence, id: plan.id });
      return { segment: { archives, warnings: [] } };
    } catch (error) {
      return { deferral: error.code ?? error.message };
    }
  };

  const composeSegmentPayload = (record, line, warnings) => {
    // A new segment identifies itself on disk before the first service record.
    const header = record(`${SEGMENT_LABEL}${randomUUID()}`);
    const warningText = warnings.join('');
    const budget = Math.max(0, maxBytes - Buffer.byteLength(header));
    const warningBytes = Buffer.byteLength(warningText);
    if (Buffer.byteLength(warningText + line) <= budget) return header + warningText + line;
    if (warningBytes < budget) return header + warningText + truncateUtf8(line, budget - warningBytes);
    // Tiny budgets cannot fit advisory lines; reportDiagnostic carries them.
    return header + truncateUtf8(line, budget);
  };

  const appendPayload = (payload) => {
    try {
      fs.appendFileSync(filename, payload);
      writeIssue = undefined;
      return true;
    } catch (error) {
      const reason = error.code ?? error.message;
      if (reason !== writeIssue) reportDiagnostic(`Warning: desktop.log append failed (${reason})`);
      writeIssue = reason;
      return false;
    }
  };

  return (line) => {
    const now = Date.now();
    const record = (message) => `[${new Date(now).toISOString()}] [desktop] ${message}\n`;
    let warning = '';
    const deferRotation = (reason) => {
      retryAt = now + RETRY_DELAY_MS;
      if (reason !== rotationIssue) warning = record(`Warning: desktop.log rotation deferred (${reason})`);
      rotationIssue = reason;
    };

    let plan;
    try {
      plan = classifyWrite(Buffer.byteLength(line), now);
    } catch (error) {
      const reason = error.code ?? error.message;
      reportUnmanagedIssue(
        `inspect:${reason}`,
        `Warning: desktop.log append skipped (active log could not be inspected: ${reason})`,
      );
      return;
    }
    if (plan.kind === 'non-regular') {
      reportUnmanagedIssue(
        'non-regular',
        'Warning: desktop.log rotation blocked (active path is not a regular file); logging paused',
      );
      return;
    }

    const prepared = prepareSegment(plan, now, record);
    if (prepared.dropped) return;
    if (prepared.deferral !== undefined) deferRotation(prepared.deferral);
    const payload = prepared.segment ? composeSegmentPayload(record, line, prepared.segment.warnings) : warning + line;
    if (!appendPayload(payload)) return;
    if (prepared.segment) {
      retryAt = 0;
      rotationIssue = undefined;
    }
    pruneArchivesIfDue(now, prepared.segment?.archives);
  };
}

module.exports = { createDesktopLogWriter, createDesktopLogRetentionPreference, DESKTOP_LOG_RETENTION_DAYS };
