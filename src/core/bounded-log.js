import fs from "node:fs";

export const logLimit = 5 * 1024 * 1024;

const trackedSizes = new Map();
const MAX_TRACKED_LOG_FILES = 64;

function size(file) {
  return fs.statSync(file, { throwIfNoEntry: false })?.size ?? 0;
}

function getTrackedEntry(file) {
  let entry = trackedSizes.get(file);
  if (!entry) {
    entry = { bytes: size(file), writesSinceStat: 0 };
    if (trackedSizes.size >= MAX_TRACKED_LOG_FILES) {
      const oldest = trackedSizes.keys().next().value;
      if (oldest !== undefined) trackedSizes.delete(oldest);
    }
    trackedSizes.set(file, entry);
  }
  return entry;
}

export function boundExistingLog(file) {
  const curSize = size(file);
  if (curSize > logLimit) {
    fs.truncateSync(file, logLimit);
    fs.renameSync(file, file + ".1");
  } else if (size(file + ".1") > logLimit) {
    fs.truncateSync(file + ".1", logLimit);
  }
}

const writeQueues = new Map();
const flushTimers = new Map();
const activeFlushes = new Map();
let exitHookRegistered = false;

function rotateIfNeededSync(file, entry) {
  if (entry.bytes > logLimit) {
    fs.truncateSync(file, logLimit);
    fs.renameSync(file, file + ".1");
    entry.bytes = 0;
    entry.writesSinceStat = 0;
  }
}

function flushQueueSync(file) {
  const timer = flushTimers.get(file);
  if (timer) {
    clearTimeout(timer);
    flushTimers.delete(file);
  }
  const chunks = writeQueues.get(file);
  if (!chunks || chunks.length === 0) return;
  writeQueues.delete(file);
  const entry = getTrackedEntry(file);
  if (entry.writesSinceStat >= 32) {
    entry.bytes = size(file);
    entry.writesSinceStat = 0;
  }
  rotateIfNeededSync(file, entry);
  const merged = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks);
  for (let offset = 0; offset < merged.length; offset += logLimit) {
    const chunk = merged.subarray(offset, offset + logLimit);
    if (entry.bytes + chunk.length > logLimit) {
      rotateIfNeededSync(file, entry);
      if (entry.bytes > 0) {
        fs.renameSync(file, file + ".1");
        entry.bytes = 0;
      }
    }
    fs.appendFileSync(file, chunk, { mode: 0o600 });
    entry.bytes += chunk.length;
  }
  entry.writesSinceStat += 1;
}

export function flushAllLogsSync() {
  for (const file of [...writeQueues.keys()]) {
    try {
      flushQueueSync(file);
    } catch {}
  }
}

function ensureExitHook() {
  if (exitHookRegistered) return;
  exitHookRegistered = true;
  process.once("exit", flushAllLogsSync);
}

async function flushQueueAsync(file) {
  if (activeFlushes.has(file)) return activeFlushes.get(file);
  const task = (async () => {
    try {
      while (true) {
        const chunks = writeQueues.get(file);
        if (!chunks || chunks.length === 0) break;
        writeQueues.delete(file);
        const entry = getTrackedEntry(file);
        if (entry.writesSinceStat >= 32) {
          const st = await fs.promises.stat(file).catch(() => null);
          entry.bytes = st?.size ?? 0;
          entry.writesSinceStat = 0;
        }
        if (entry.bytes > logLimit) {
          await fs.promises.truncate(file, logLimit).catch(() => {});
          await fs.promises.rename(file, file + ".1").catch(() => {});
          entry.bytes = 0;
          entry.writesSinceStat = 0;
        }
        const merged = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks);
        for (let offset = 0; offset < merged.length; offset += logLimit) {
          const chunk = merged.subarray(offset, offset + logLimit);
          if (entry.bytes + chunk.length > logLimit) {
            if (entry.bytes > logLimit) {
              await fs.promises.truncate(file, logLimit).catch(() => {});
            }
            if (entry.bytes > 0) {
              await fs.promises.rename(file, file + ".1").catch(() => {});
              entry.bytes = 0;
            }
          }
          await fs.promises.appendFile(file, chunk, { mode: 0o600 });
          entry.bytes += chunk.length;
        }
        entry.writesSinceStat += 1;
      }
    } catch {}
    finally {
      activeFlushes.delete(file);
    }
  })();
  activeFlushes.set(file, task);
  return task;
}

export function appendLog(file, data, { wholeRecord = false } = {}) {
  const bytes = Buffer.isBuffer(data) ? data : Buffer.from(data);
  if (wholeRecord && bytes.length > logLimit) return;
  ensureExitHook();
  let queue = writeQueues.get(file);
  if (!queue) {
    queue = [];
    writeQueues.set(file, queue);
  }
  queue.push(bytes);
  if (queue.length >= 32) {
    const timer = flushTimers.get(file);
    if (timer) {
      clearTimeout(timer);
      flushTimers.delete(file);
    }
    void flushQueueAsync(file);
    return;
  }
  if (!flushTimers.has(file)) {
    const timer = setTimeout(() => {
      flushTimers.delete(file);
      void flushQueueAsync(file);
    }, 50);
    timer.unref?.();
    flushTimers.set(file, timer);
  }
}

export function redirectDaemonLog(file) {
  boundExistingLog(file);
  for (const stream of [process.stdout, process.stderr]) {
    stream.write = (chunk, encoding, callback) => {
      if (typeof encoding === "function") callback = encoding;
      appendLog(file, typeof chunk === "string" ? Buffer.from(chunk, typeof encoding === "string" ? encoding : "utf8") : chunk);
      if (callback) process.nextTick(callback);
      return true;
    };
  }
}
