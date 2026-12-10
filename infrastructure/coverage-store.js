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
 * 两者生命周期与语义都不同，混在一个文件里会让迁移和回滚都变复杂。
 *
 * 关键数据流：
 *   coordinator.recordCoverage(job) → append() → 读盘 → 合并 → 写盘
 *   coordinator.ingest()            → find()   → 读盘 → 判定 covered/new/partial
 *
 * 不可违反的约束：
 *   - 只在提交成功后 append（由调用方保证），失败/未提交绝不提前记录。
 *   - schemaVersion 高版本拒绝，与 job-store 同样的回退保护。
 *   - 同一 jobId 只记一次：提交恢复路径可能重复调用。
 *   - 读盘失败不能当成"没有记录"：宁可报错也不要把已覆盖的内容重写一遍。
 */

const COVERAGE_SCHEMA_VERSION = 1;
const COVERAGE_MAX_SUPPORTED = COVERAGE_SCHEMA_VERSION;

const EMPTY = () => ({ schemaVersion: COVERAGE_SCHEMA_VERSION, records: [] });

/**
 * @param {object} deps
 * @param {() => Promise<string|null>} deps.read    读原始文本；文件不存在返回 null
 * @param {(text:string) => Promise<void>} deps.write
 * @param {number} [deps.threshold]
 */
function createCoverageStore({ read, write, threshold = DEFAULT_THRESHOLD }) {
  if (typeof read !== 'function' || typeof write !== 'function') {
    throw new Error('createCoverageStore 需要 read 与 write');
  }
  // 缓存已解析的记录，避免每次 ingest 都读盘；写操作后同步更新
  let cache = null;

  async function load() {
    if (cache) return cache;
    const text = await read();
    if (!text) {
      cache = EMPTY();
      return cache;
    }
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch (error) {
      // 解析失败不能当成空索引：那会让重播把整门课再写一遍
      throw new Error(`coverage.json 无法解析，已停止覆盖判定以免重复写入：${error.message}`);
    }
    const version = Number(parsed?.schemaVersion ?? 0);
    if (version > COVERAGE_MAX_SUPPORTED) {
      throw new Error(
        `coverage.json 的 schemaVersion=${version} 高于本版支持的 ${COVERAGE_MAX_SUPPORTED}，` +
        '拒绝载入。请升级插件，不要用旧版覆盖新格式。',
      );
    }
    const records = Array.isArray(parsed?.records) ? parsed.records : [];
    cache = { schemaVersion: COVERAGE_SCHEMA_VERSION, records };
    return cache;
  }

  async function persist(next) {
    await write(JSON.stringify(next, null, 2));
    cache = next;
  }

  return {
    threshold,

    /** 查是否已被覆盖。 */
    async find({ segment }) {
      const data = await load();
      return findCovering({ segment, records: data.records, threshold });
    },

    /** 一次记录单个成功提交。同一 jobId 重复调用是幂等的。 */
    async append({ media, targetPath, range, jobId, parentJobId = null, committedAtMs = Date.now() }) {
      return this.appendMany([{
        media, targetPath, range, jobId, parentJobId, committedAtMs,
      }]);
    },

    /**
     * 原子记录一个任务产生的全部覆盖区间。
     *
     * 先在内存副本上应用并校验整个批次，再只执行一次 persist；
     * 多区间任务不会出现“前两段已写、第三段失败”的半份覆盖账本。
     */
    async appendMany(entries = []) {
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
    },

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

    /** 测试与"清除某课程记录"用。 */
    async clear() {
      await persist(EMPTY());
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
