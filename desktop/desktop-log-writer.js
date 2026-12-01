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

function createDesktopLogWriter(
  filename,
  { maxBytes = 32 * 1024 * 1024, archiveCount = 4, reportDiagnostic = console.error } = {},
) {
  const directory = path.dirname(filename);
  const archivePrefix = `${path.basename(filename)}.`;
  let retryAt = 0;
  let rotationIssue;
  let writeIssue;
  const listArchives = () =>
    fs
      .readdirSync(directory, { withFileTypes: true })
      .flatMap((entry) => {
        if (!entry.isFile() || !entry.name.startsWith(archivePrefix)) return [];
        const match = ARCHIVE_SUFFIX.exec(entry.name.slice(archivePrefix.length));
        return match ? [{ name: entry.name, sequence: Number(match[1]), id: match[2] }] : [];
      })
      .sort((a, b) => b.sequence - a.sequence);

  const pruneArchives = (archives) => {
    try {
      let retained = 0;
      for (const { name, id } of archives ?? listArchives()) {
        const candidate = path.join(directory, name);
        try {
          // A filename alone never makes a file eligible for retention cleanup.
          if (readSegmentId(candidate) === id && retained++ >= archiveCount) fs.unlinkSync(candidate);
        } catch (error) {
          reportDiagnostic(`Warning: desktop.log archive cleanup deferred (${error.code ?? error.message})`);
        }
      }
    } catch (error) {
      reportDiagnostic(`Warning: desktop.log archive cleanup deferred (${error.code ?? error.message})`);
    }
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
    if (!segment) return;
    retryAt = 0;
    rotationIssue = undefined;

    pruneArchives(segment.archives);
  };
}

module.exports = { createDesktopLogWriter };
