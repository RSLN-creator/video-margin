'use strict';

const {
  findCovering, appendCoverage, coverageKey, coveredRanges, DEFAULT_THRESHOLD,
} = require('../domain/coverage-index');

/**
 * Persistence adapter for the course-coverage index.
 *
 * This module connects the pure decisions in domain/coverage-index to persistent storage.
 * Coverage records live in a separate coverage.json file, independent of the job ledger:
 * - The job ledger records the processing state of each segment and remains available after the job completes.
 * - The coverage index records which course time ranges have been written to which notes. It is append-only and used for deduplication.
 *
 * Invariants:
 * - Append only after a successful commit, guaranteed by the caller. Never record failed or uncommitted jobs.
 * - Reject newer schemaVersion values using the same rollback protection as job-store.
 * - Record each jobId once. A job containing multiple intervals must be persisted atomically.
 * - Never treat a read failure as an empty index. Prefer an explicit error over rewriting content that may already be covered.
 */

const COVERAGE_SCHEMA_VERSION = 1;
const COVERAGE_MAX_SUPPORTED = COVERAGE_SCHEMA_VERSION;
const EMPTY = () => ({ schemaVersion: COVERAGE_SCHEMA_VERSION, records: [] });

function validatePersistedRecords(records) {
  if (!Array.isArray(records)) {
    throw new Error('coverage.json 的 records 必须是数组；拒绝把损坏账本当成空索引');
  }
  for (const [index, record] of records.entries()) {
    const field = `coverage.json.records[${index}]`;
    if (!record || typeof record !== 'object' || Array.isArray(record)) {
      throw new Error(`${field} 必须是对象`);
    }
    if (typeof record.key !== 'string' || !record.key.trim()) {
      throw new Error(`${field}.key 缺失；拒绝丢弃覆盖身份`);
    }
    if (!Number.isSafeInteger(record.startMs) || record.startMs < 0
      || !Number.isSafeInteger(record.endMs) || record.endMs <= record.startMs) {
      throw new Error(`${field} 时间范围非法；拒绝忽略覆盖记录`);
    }
    if (typeof record.jobId !== 'string' || !record.jobId.trim()) {
      throw new Error(`${field}.jobId 缺失；拒绝忽略幂等身份`);
    }
    if (record.parentJobId !== undefined && record.parentJobId !== null
      && (typeof record.parentJobId !== 'string' || !record.parentJobId.trim())) {
      throw new Error(`${field}.parentJobId 非法`);
    }
  }
  return records;
}

function createCoverageStore({ read, write, threshold = DEFAULT_THRESHOLD }) {
  if (typeof read !== 'function' || typeof write !== 'function') {
    throw new Error('createCoverageStore 需要 read 与 write');
  }
  let cache = null;
  let loadPromise = null;

  async function load() {
    if (cache) return cache;
    // Concurrent find()/all()/appendMany() during the first read must share one
    // disk snapshot. Otherwise a slower stale read can overwrite the in-memory
    // cache after an append has already persisted a newer index.
    if (!loadPromise) {
      loadPromise = (async () => {
        const text = await read();
        if (!text) {
          cache = EMPTY();
          return cache;
        }
        let parsed;
        try {
          parsed = JSON.parse(text);
        } catch (error) {
          throw new Error(`coverage.json 无法解析，已停止覆盖判定以免重复写入：${error.message}`);
        }
        const version = Number(parsed?.schemaVersion ?? 0);
        if (version > COVERAGE_MAX_SUPPORTED) {
          throw new Error(
            `coverage.json 的 schemaVersion=${version} 高于本版支持的 ${COVERAGE_MAX_SUPPORTED}，`
            + '拒绝载入。请升级插件，不要用旧版覆盖新格式。',
          );
        }
        const records = validatePersistedRecords(parsed?.records);
        cache = { schemaVersion: COVERAGE_SCHEMA_VERSION, records };
        return cache;
      })();
    }
    try {
      return await loadPromise;
    } finally {
      loadPromise = null;
    }
  }

  async function persist(next) {
    await write(JSON.stringify(next, null, 2));
    cache = next;
  }

  // Serialize coverage-index writes so concurrent batches cannot overwrite one another from the same stale snapshot.
  let mutationTail = Promise.resolve();
  function serializeMutation(operation) {
    const task = mutationTail.then(operation);
    mutationTail = task.then(() => undefined, () => undefined);
    return task;
  }

  /**
   * Atomically record all covered intervals produced by one job.
   *
   * Apply and validate the entire batch on an in-memory copy, then persist once.
   * This prevents a partial ledger where the first two intervals are written but the third fails.
   */
  async function appendManyUnlocked(entries = []) {
    if (!Array.isArray(entries) || entries.length === 0) {
      throw new Error('appendMany 需要至少一个覆盖区间');
    }
    const data = await load();
    let next = data.records.slice();
    for (const [index, entry] of entries.entries()) {
      if (!entry || typeof entry !== 'object') {
        throw new Error(`appendMany[${index}] 必须是对象`);
      }
      next = appendCoverage(next, {
        ...entry,
        committedAtMs: entry.committedAtMs ?? Date.now(),
      });
    }
    if (next.length === data.records.length) {
      return { appended: false, total: data.records.length, entries: entries.length };
    }
    await persist({ schemaVersion: COVERAGE_SCHEMA_VERSION, records: next });
    return { appended: true, total: next.length, entries: entries.length };
  }

  function appendMany(entries = []) {
    return serializeMutation(() => appendManyUnlocked(entries));
  }

  return {
    threshold,

    /** Check whether a segment is already covered. */
    async find({ segment }) {
      const data = await load();
      return findCovering({ segment, records: data.records, threshold });
    },

    /** Record one interval; repeated calls with the same jobId are idempotent. */
    async append(args) {
      return appendMany([args]);
    },

    /** Atomically record all new intervals produced by one job. */
    appendMany,

    /** Return intervals already covered by a note within a course for diagnostics and the UI. */
    async rangesFor({ media, targetPath }) {
      const data = await load();
      return coveredRanges(data.records, { media, targetPath });
    },

    /** Return all records for diagnostics. */
    async all() {
      const data = await load();
      return data.records.slice();
    },

    /**
     * Remove coverage records for a jobId. Call this only after the user explicitly confirms the action in coverage reconciliation.
     * Return the number of records actually removed; all intervals belonging to that jobId are removed together.
     */
    async removeByJobIds(jobIds) {
      return serializeMutation(async () => {
        const ids = new Set((Array.isArray(jobIds) ? jobIds : []).map(String).filter(Boolean));
        const data = await load();
        if (!ids.size) return { removed: 0, total: data.records.length };
        const next = data.records.filter((record) => !ids.has(String(record.jobId)));
        const removed = data.records.length - next.length;
        if (removed) await persist({ schemaVersion: COVERAGE_SCHEMA_VERSION, records: next });
        return { removed, total: next.length };
      });
    },

    /** Used by tests and explicit course-record cleanup. */
    async clear() {
      return serializeMutation(async () => {
        // Drain an in-progress initial read before replacing the snapshot, or its
        // late completion could resurrect the pre-clear cache in memory.
        await load();
        await persist(EMPTY());
      });
    },

    /** Test-only: discard the in-memory cache and force the next operation to read from disk. */
    _reset() {
      cache = null;
    },

    schemaVersion: COVERAGE_SCHEMA_VERSION,
    _coverageKey: coverageKey,
  };
}

module.exports = {
  createCoverageStore,
  COVERAGE_SCHEMA_VERSION,
  COVERAGE_MAX_SUPPORTED,
};
