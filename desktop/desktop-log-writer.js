const fs = require('node:fs');
const { randomUUID } = require('node:crypto');
const path = require('node:path');

const UUID = '[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}';
const SEGMENT_LABEL = 'Managed desktop.log segment ';
const SEGMENT_RECORD = new RegExp(
  `^\\[[^\\]\\r\\n]{24}\\] \\[desktop\\] ${SEGMENT_LABEL.replace('.', '\\.')}(${UUID})\\n`,
);
const ARCHIVE_SUFFIX = new RegExp(`^([1-9]\\d{0,14})\\.(${UUID})\\.log$`);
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

  const prepareNewSegment = (line, now, deferRotation) => {
    const active = fs.lstatSync(filename, { throwIfNoEntry: false });
    if (!active || (active.isFile() && active.size === 0)) return { archives: undefined };
    if (now < retryAt || active.size + Buffer.byteLength(line) <= maxBytes) return;
    const id = active.isFile() && readSegmentId(filename);
    if (!id) {
      deferRotation('unmanaged active log; preserve it during a stopped maintenance window');
      return;
    }
    const archives = listArchives();
    const sequence = (archives[0]?.sequence ?? 0) + 1;
    const name = `${archivePrefix}${sequence}.${id}.log`;
    fs.renameSync(filename, path.join(directory, name));
    archives.unshift({ name, sequence, id });
    return { archives };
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

    let segment;
    try {
      segment = prepareNewSegment(line, now, deferRotation);
    } catch (error) {
      deferRotation(error.code ?? error.message);
    }

    // A new segment identifies itself on disk before the first service record.
    const header = segment ? record(`${SEGMENT_LABEL}${randomUUID()}`) : '';
    try {
      fs.appendFileSync(filename, header + warning + line);
      writeIssue = undefined;
    } catch (error) {
      const reason = error.code ?? error.message;
      if (reason !== writeIssue) reportDiagnostic(`Warning: desktop.log append failed (${reason})`);
      writeIssue = reason;
      return;
    }
    if (segment) {
      retryAt = 0;
      rotationIssue = undefined;
    }
    pruneArchivesIfDue(now, segment?.archives);
  };
}

module.exports = { createDesktopLogWriter, createDesktopLogRetentionPreference, DESKTOP_LOG_RETENTION_DAYS };
