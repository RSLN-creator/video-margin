'use strict';

const {
  findCovering, appendCoverage, coverageKey, coveredRanges, DEFAULT_THRESHOLD,
} = require('../domain/coverage-index');

/**
 * 课程覆盖索引的持久化适配器。
 *
 * 这个模块是什么：把 domain/coverage-index 的纯判定接到真实存储上。
 * 覆盖记录单独一个文件 `coverage.json`，与任务账本分开：
 *   - 任务账本记录"每个片段处理到哪一步"，会随任务结束后仍保留；
 *   - 覆盖索引记录"哪些课程时间范围已经写进哪篇笔记"，只增不改，用于判重。
 *
 * 不可违反的约束：
 *   - 只在提交成功后 append（由调用方保证），失败/未提交绝不提前记录。
 *   - schemaVersion 高版本拒绝，与 job-store 同样的回退保护。
 *   - 同一 jobId 只记一次；多区间任务必须一次原子写入。
 *   - 读盘失败不能当成"没有记录"：宁可报错也不要把已覆盖的内容重写一遍。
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

  // 所有覆盖索引写操作串行化，避免并发批次读到同一旧快照后互相覆盖。
  let mutationTail = Promise.resolve();
  function serializeMutation(operation) {
    const task = mutationTail.then(operation);
    mutationTail = task.then(() => undefined, () => undefined);
    return task;
  }

  /**
   * 原子记录一个任务的全部覆盖时间片。
   *
   * 先在内存副本上应用并校验整个批次，再只执行一次 persist；
   * 多区间任务不会出现"前两段已写、第三段失败"的半份覆盖账本。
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

    /** 查是否已被覆盖。 */
    async find({ segment }) {
      const data = await load();
      return findCovering({ segment, records: data.records, threshold });
    },

    /** 记录一个区间；同一 jobId 重复调用是幂等的。 */
    async append(args) {
      return appendMany([args]);
    },

    /** 一次原子记录一个任务产生的全部新增时间片。 */
    appendMany,

    /** 某篇笔记在某门课下已覆盖的区间，供诊断与 UI。 */
    async rangesFor({ media, targetPath }) {
      const data = await load();
      return coveredRanges(data.records, { media, targetPath });
    },

    /** 全量记录（诊断用）。 */
    async all() {
      const data = await load();
      return data.records.slice();
    },

    /**
     * 清除指定 jobId 的覆盖记录（只允许用户在覆盖对账里显式确认后调用）。
     * 返回实际删除条数；同一 jobId 的多区间会一起删除。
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

    /** 测试与"清除某课程记录"用。 */
    async clear() {
      return serializeMutation(async () => {
        // Drain an in-progress initial read before replacing the snapshot, or its
        // late completion could resurrect the pre-clear cache in memory.
        await load();
        await persist(EMPTY());
      });
    },

    /** 仅测试用：丢弃内存缓存，强制下次读盘。 */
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
