'use strict';

/**
 * Persist classroom-segment jobs so the queue can be recovered after a plugin restart.
 *
 * This module implements a JSON-backed job ledger with atomic writes, schema migration, and state-machine validation.
 *
 * Data flow: enqueue(job) -> persist -> restore through loadAll() after restart -> persist each state transition.
 *
 * Invariants:
 * - Store serializable data only. Reject DOM nodes, Promises, player instances, functions, and other live objects.
 * - A read failure must never return an empty ledger that could overwrite the previous data. Corruption is thrown
 *   to the caller so the user can be informed.
 * - Writes are atomic: write a temporary file first, then rename it into place.
 * - Never delete jobs silently. Pruning committed jobs requires an explicit call to prune().
 */

const { JOB_STATUS, validateJob, canTransition } = require('../contracts');

/**
 * Independent schema version for the persisted job ledger.
 *
 * This is separate from contracts.SCHEMA_VERSION: the contract describes runtime object shapes, while this
 * version describes the on-disk format of job-store.json. They may evolve independently, but both require
 * explicit version numbers and migration paths.
 *
 * Current version 1 format: { schemaVersion: 1, jobs: {...}, order: [...] }.
 * Job objects use the shape defined by contracts schema version 2.
 *
 * Compatibility guarantees:
 * 1. Additive changes only: new versions may add optional job fields or top-level metadata. Required-field changes
 *    must increment JOB_SCHEMA_VERSION and provide a migration; they must not rely on permissive readers.
 * 2. Preserve unknown fields: migrations, patches, and transitions copy the existing object instead of rebuilding
 *    it from an allowlist. Otherwise an older plugin could erase fields written by a newer version.
 * 3. Reject newer schemas without downgrade: if schemaVersion exceeds the current version, throw and leave the
 *    file unchanged. This protects rollback: an older plugin must refuse to rewrite a newer ledger and erase state.
 * 4. State enums are additive: unknown states do not crash, get guessed, or get rewritten. Record them in
 *    dataWarnings.unknownStatus for the caller while preserving the original job in the ledger.
 */
const JOB_SCHEMA_VERSION = 1;

/** Highest schema version accepted on read; newer files are rejected as described in compatibility guarantee 3. */
const JOB_SCHEMA_MAX_SUPPORTED = JOB_SCHEMA_VERSION;

/** Reject values that cannot be serialized, including cycles, functions, Promises, and DOM nodes. */
function assertSerializable(value, path = 'job') {
  const seen = new WeakSet();
  const walk = (node, where) => {
    if (node === null || node === undefined) return;
    const type = typeof node;
    if (type === 'function') throw new Error(`${where} 含函数，不可持久化`);
    if (type === 'symbol' || type === 'bigint') throw new Error(`${where} 含 ${type}，不可持久化`);
    if (type !== 'object') return;
    if (node instanceof Promise) throw new Error(`${where} 含 Promise，不可持久化`);
    if (node instanceof Date) throw new Error(`${where} 含 Date，请先转毫秒整数`);
    if (typeof node.then === 'function') throw new Error(`${where} 含 thenable，不可持久化`);
    if (node.nodeType && node.nodeName) throw new Error(`${where} 含 DOM 节点，不可持久化`);
    if (seen.has(node)) throw new Error(`${where} 存在循环引用`);
    seen.add(node);
    if (Array.isArray(node)) {
      node.forEach((child, i) => walk(child, `${where}[${i}]`));
      return;
    }
    for (const [key, child] of Object.entries(node)) walk(child, `${where}.${key}`);
  };
  walk(value, path);
}

class JobStore {
/**
 * @param {object} deps
 * @param {() => Promise<string|null>} deps.read Read the raw file contents; return null when the file is absent.
 * @param {(text:string) => Promise<void>} deps.write Write the new contents atomically.
 * @param {(text:string) => Promise<void>} deps.backup Back up the file before migration.
 */
  constructor({ read, write, backup = null }) {
    this.read = read;
    this.write = write;
    this.backup = backup;
    this.data = null;
    this.tail = Promise.resolve();
/** Read-only load diagnostics, such as unknown states, for UI display; they do not affect persistence. */
    this.dataWarnings = null;
  }

/**
 * Serialize all reads and writes so concurrent persistence operations cannot overwrite each other.
 *
 * `tail` exists only to sequence operations; it does not swallow errors. Each caller still receives its task's
 * rejection, while the queue catches the tail rejection so later operations can continue.
 * Store the most recent failure in `lastError` for diagnostics.
 */
  run(operation) {
    const task = this.tail.then(async () => {
      if (!this.data) await this.load();
      return operation(this.data, () => this.flush());
    });
    this.tail = task.then(
      () => { this.lastError = null; },
      (error) => { this.lastError = error; },
    );
    return task;
  }

  async load() {
    const raw = await this.read();
    if (raw == null || !String(raw).trim()) {
      this.data = { schemaVersion: JOB_SCHEMA_VERSION, jobs: {}, order: [] };
      return this.data;
    }
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch (error) {
      throw new Error(`任务账本损坏，拒绝覆盖：${error.message}`);
    }
    this.data = await this.migrate(parsed, raw);
    return this.data;
  }

/**
 * Migrate the persisted schema. Propagate every error; never swallow a failure and return an empty ledger.
 *
 * Storage ownership must remain separate:
 * - Job queue and recovery state belong to this file.
 * - Note commit state belongs to note-ledger.json, owned by the legacy NoteLedger (version 1).
 * - Course indexing and viewing progress belong to course-state.json.
 *
 * Do not move or rewrite the `notes` field here. It belongs to note-ledger.json; rewriting it into the v2 shape
 * would cause the legacy NoteLedger to reject the file.
 */
  async migrate(parsed, rawText) {
    if (!parsed || typeof parsed !== 'object') throw new Error('任务账本顶层不是对象');

    // Check the object structure before its version number. The legacy note ledger uses `version: 1`, while
    // this ledger uses `schemaVersion: 1`; equal numbers do not imply compatible formats.
    const looksLikeLedger = !Object.hasOwn(parsed, 'jobs');
    const version = parsed.schemaVersion ?? parsed.version ?? JOB_SCHEMA_VERSION;

    // Rollback protection: refuse files written by a newer version and leave them unchanged.
    // Best-effort parsing would let old code ignore new fields and silently erase newer state on the next write.
    if (!looksLikeLedger && typeof version === 'number' && version > JOB_SCHEMA_MAX_SUPPORTED) {
      throw new Error(
        `任务账本版本 ${version} 高于本插件支持的 ${JOB_SCHEMA_MAX_SUPPORTED}，`
        + '拒绝读取以免覆盖更新的数据。请升级插件，或先备份该文件再手动处理。',
      );
    }

    if (!looksLikeLedger && version === JOB_SCHEMA_VERSION) {
      if (typeof parsed.jobs !== 'object') throw new Error('任务账本 jobs 不是对象');
      if (!Array.isArray(parsed.order)) parsed.order = Object.keys(parsed.jobs);
      // Record unknown states without rewriting them; the caller decides how to notify the user.
      this.auditUnknownJobFields(parsed);
      return parsed;
    }

    // For legacy note-ledger or earlier mixed formats, migrate only job-related data.
    // Do not copy or rewrite notes; note-ledger.json remains exclusively owned by the legacy NoteLedger.
    if (looksLikeLedger && (version === 1 || parsed.notes !== undefined)) {
      if (typeof this.backup === 'function') await this.backup(rawText);
      const migrated = {
        schemaVersion: JOB_SCHEMA_VERSION,
        jobs: parsed.jobs && typeof parsed.jobs === 'object' ? parsed.jobs : {},
        order: Array.isArray(parsed.order) ? parsed.order : [],
        migratedFromVersion: 1,
        migratedAt: new Date().toISOString(),
      };
      if (parsed.notes) migrated.containsLegacyNotes = true;
      await this.write(JSON.stringify(migrated, null, 2));
      return migrated;
    }

    throw new Error(`不支持的任务账本版本：${version}`);
  }

/**
 * Inspect the ledger without changing it and find states unknown to this version.
 * Do not modify data or write to disk; preserve the values exactly as read.
 */
  auditUnknownJobFields(data) {
    const known = new Set(Object.values(JOB_STATUS));
    const unknownStatus = [];
    for (const [jobId, job] of Object.entries(data.jobs ?? {})) {
      if (!job || typeof job !== 'object') continue;
      if (!known.has(job.status)) unknownStatus.push({ jobId, status: job.status });
    }
    // Always replace the diagnostics object, even when empty, so warnings from a previous load cannot leak into this one.
    this.dataWarnings = { unknownStatus };
    return { unknownStatus };
  }

  async flush() {
    if (!this.data) return;
    const text = JSON.stringify(this.data, null, 2);
    await this.write(text);
  }

/** Add a job. A duplicate jobId returns the existing job without overwriting it; this is the first idempotency layer. */
  async enqueue(job) {
    validateJob(job);
    assertSerializable(job);
    return this.run(async (data, flush) => {
      if (data.jobs[job.jobId]) return data.jobs[job.jobId];
      data.jobs[job.jobId] = job;
      data.order.push(job.jobId);
      await flush();
      return job;
    });
  }

/**
 * Transition a job to a new state. Reject invalid transitions instead of attempting a best-effort update.
 * @param {string} jobId
 * @param {string} to
 * @param {object} [patch] Additional fields written in the same operation (attempts, lastError, promptVersion, ...).
 */
  async transition(jobId, to, patch = {}) {
    return this.run(async (data, flush) => {
      const job = data.jobs[jobId];
      if (!job) throw new Error(`任务不存在：${jobId}`);
      const check = canTransition(job.status, to);
      if (!check.ok) throw new Error(`状态迁移被拒绝：${check.reason}`);
      const next = { ...job, ...patch, status: to, updatedAtMs: patch.updatedAtMs ?? job.updatedAtMs };
      validateJob(next);
      assertSerializable(next);
      data.jobs[jobId] = next;
      await flush();
      return next;
    });
  }

  async get(jobId) {
    return this.run(async (data) => data.jobs[jobId] ?? null);
  }

/**
 * Update job fields without changing its state. Use this for metadata such as targetPath that does not affect
 * the job's current stage.
 *
 * Unlike transition(), patch() does not pass through the state machine and must not change `status`; otherwise
 * it would become a back door around state validation. The updated job still passes validateJob(), including
 * all required fields for its current state.
 */
  async patch(jobId, fields = {}) {
    if (Object.hasOwn(fields, 'status')) throw new Error('patch 不允许改状态，请使用 transition');
    return this.run(async (data, flush) => {
      const job = data.jobs[jobId];
      if (!job) throw new Error(`任务不存在：${jobId}`);
      const next = { ...job, ...fields };
      validateJob(next);
      assertSerializable(next);
      data.jobs[jobId] = next;
      await flush();
      return next;
    });
  }

  async all() {
    return this.run(async (data) => data.order.map((id) => data.jobs[id]).filter(Boolean));
  }

/** Jobs eligible for recovery; blocked and cancelled jobs are excluded from automatic processing. */
  async outstanding() {
    const jobs = await this.all();
    return jobs.filter((job) => job.status !== JOB_STATUS.COMMITTED
      && job.status !== JOB_STATUS.FAILED
      && job.status !== JOB_STATUS.CANCELLED);
  }

  async failed() {
    const jobs = await this.all();
    return jobs.filter((job) => job.status === JOB_STATUS.FAILED);
  }

/** Jobs requiring human action. The automatic scheduler must not retry BLOCKED jobs. */
  async blocked() {
    const jobs = await this.all();
    return jobs.filter((job) => job.status === JOB_STATUS.BLOCKED);
  }

  async counts() {
    const jobs = await this.all();
    const out = { total: jobs.length, pending: 0, blocked: 0, cancelled: 0, failed: 0, committed: 0 };
    for (const job of jobs) {
      if (job.status === JOB_STATUS.COMMITTED) out.committed += 1;
      else if (job.status === JOB_STATUS.FAILED) out.failed += 1;
      else if (job.status === JOB_STATUS.BLOCKED) out.blocked += 1;
      else if (job.status === JOB_STATUS.CANCELLED) out.cancelled += 1;
      else out.pending += 1;
    }
    return out;
  }

  /**
   * Read queue counts and the newest successfully committed note in one serialized
   * ledger read. The UI receives only the target path and commit timestamp, not jobs.
   */
  async summary() {
    return this.run(async (data) => {
      const jobs = data.order.map((id) => data.jobs[id]).filter(Boolean);
      const counts = { total: jobs.length, pending: 0, blocked: 0, cancelled: 0, failed: 0, committed: 0 };
      let latestCommitted = null;
      for (const job of jobs) {
        if (job.status === JOB_STATUS.COMMITTED) {
          counts.committed += 1;
          if (job.targetPath && Number.isInteger(job.updatedAtMs)
            && (!latestCommitted || job.updatedAtMs >= latestCommitted.updatedAtMs)) {
            latestCommitted = { targetPath: job.targetPath, updatedAtMs: job.updatedAtMs };
          }
        } else if (job.status === JOB_STATUS.FAILED) counts.failed += 1;
        else if (job.status === JOB_STATUS.BLOCKED) counts.blocked += 1;
        else if (job.status === JOB_STATUS.CANCELLED) counts.cancelled += 1;
        else counts.pending += 1;
      }
      return { counts, latestCommitted };
    });
  }

/**
 * Explicitly prune committed jobs only.
 * Return the number of retained jobs (uncommitted or failed) so the UI can report what remains.
 */
  async prune({ keepMs = 7 * 24 * 3600 * 1000, nowMs = Date.now() } = {}) {
    return this.run(async (data, flush) => {
      let removed = 0;
      let kept = 0;
      for (const id of [...data.order]) {
        const job = data.jobs[id];
        if (!job) continue;
        const expired = job.status === JOB_STATUS.COMMITTED && nowMs - job.updatedAtMs > keepMs;
        if (expired) {
          delete data.jobs[id];
          data.order = data.order.filter((x) => x !== id);
          removed += 1;
        } else {
          kept += 1;
        }
      }
      if (removed) await flush();
      return { removed, kept };
    });
  }
}

module.exports = { JobStore, assertSerializable, JOB_SCHEMA_VERSION, JOB_SCHEMA_MAX_SUPPORTED };
