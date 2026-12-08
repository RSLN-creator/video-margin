'use strict';

/**
 * 任务存储：持久化课堂片段任务，插件重启可恢复。
 *
 * 这个模块是什么：JSON 文件上的任务账本，带原子写、版本迁移、状态机校验。
 *
 * 关键数据流：enqueue(job) → 落盘 → 重启后 loadAll 恢复 → 状态迁移写回。
 *
 * 不可违反的约束：
 *   - 只保存可序列化数据；DOM、Promise、播放器实例、函数一律拒绝，不是"尽量"。
 *   - 读取失败绝不返回空账本覆盖旧数据。损坏即抛错，由调用方提示用户。
 *   - 写入必须原子：先写临时文件再 rename。
 *   - 不静默删除任务；只有 committed 状态的清理需要显式调用 prune。
 */

const { JOB_STATUS, validateJob, canTransition } = require('../contracts');

/**
 * 任务账本的独立 schema 版本。
 *
 * 与 contracts.SCHEMA_VERSION 分开：契约描述的是运行时对象形状，
 * 这里描述的是 job-store.json 的磁盘格式。两者可以不同步演进，
 * 但都必须各自有明确版本号与迁移路径。
 *
 * ------------------------------------------------------------------
 * 版本 1（当前）：{ schemaVersion: 1, jobs: {...}, order: [...] }
 *   任务对象为 contracts.SchemaVersion 2 的形状。
 *
 * 兼容承诺（写入即生效，不是"以后再说"）：
 *   1. **只增不减**：新版本只允许给任务对象加可选字段或给顶层加元数据。
 *      必填字段变化必须升 JOB_SCHEMA_VERSION 并提供迁移，不得靠读侧宽容蒙混。
 *   2. **未知字段原样保留**：迁移与 patch/transition 都用展开复制，
 *      不重建对象、不白名单裁剪——否则未来版本写下的字段会被旧代码读到一次就抹掉。
 *   3. **高版本拒绝，不降级**：读到 schemaVersion > 当前值即抛错并保持文件原样，
 *      绝不"尽力解析"。这条正是回退保护：装回旧版插件时它会明确拒绝，
 *      而不是忽略新字段后把账本重写回旧形状、把新状态抹掉。
 *   4. **状态枚举只增**：读侧遇到未知状态不崩溃、不猜测、不改写，
 *      只记入 dataWarnings.unknownStatus 供调用方提示；任务本身原样留在账本里，
 *      不会因为本版不认识而被删除或降级。
 */
const JOB_SCHEMA_VERSION = 1;

/** 读取时能接受的最高版本。高于它一律拒绝载入，见上方兼容承诺第 3 条。 */
const JOB_SCHEMA_MAX_SUPPORTED = JOB_SCHEMA_VERSION;

/** 拒绝不可序列化的值。循环引用、函数、Promise、DOM 节点都会被拦下。 */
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
   * @param {() => Promise<string|null>} deps.read 读取原始文本，不存在返回 null
   * @param {(text:string) => Promise<void>} deps.write 原子写入
   * @param {(text:string) => Promise<void>} deps.backup 迁移前备份
   */
  constructor({ read, write, backup = null }) {
    this.read = read;
    this.write = write;
    this.backup = backup;
    this.data = null;
    this.tail = Promise.resolve();
    /** 载入时的只读体检结果（未知状态等），供 UI 提示，不影响读写。 */
    this.dataWarnings = null;
  }

  /**
   * 串行化所有读写，避免并发落盘互相覆盖。
   *
   * tail 只用来"排队"，不负责吞错：每个调用方拿到的 task 仍会正常 reject，
   * 队列本身则继续接受下一次操作（所以这里必须捕获，否则后续操作全部连锁失败）。
   * 链上最近一次失败记录在 lastError 里，供诊断用。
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
   * 版本迁移。任何异常向上抛，绝不吞掉后返回空账本。
   *
   * 存储归属（不可混淆）：本文件只管任务队列与任务恢复。
   * 笔记提交状态归 note-ledger.json（由旧 NoteLedger 独占，version 1），
   * 课程索引与观看进度归 course-state.json。
   * 因此这里**不再**搬运或改写 notes 字段——那会让旧 NoteLedger 读到 v2 结构后拒绝工作。
   */
  async migrate(parsed, rawText) {
    if (!parsed || typeof parsed !== 'object') throw new Error('任务账本顶层不是对象');

    // 先按结构判断，再看版本号。旧 note-ledger 的 `version: 1` 与本账本的
    // `schemaVersion: 1` 数值相同但形状不同，只看版本号会把旧笔记账本误当成本账本。
    const looksLikeLedger = !Object.hasOwn(parsed, 'jobs');
    const version = parsed.schemaVersion ?? parsed.version ?? JOB_SCHEMA_VERSION;

    // 回退保护：文件由更高版本写过时，拒绝载入并保持文件原样。
    // 绝不"尽力解析"——那会让旧代码忽略新字段后把账本重写回旧形状，静默抹掉新状态。
    if (!looksLikeLedger && typeof version === 'number' && version > JOB_SCHEMA_MAX_SUPPORTED) {
      throw new Error(
        `任务账本版本 ${version} 高于本插件支持的 ${JOB_SCHEMA_MAX_SUPPORTED}，`
        + '拒绝读取以免覆盖更新的数据。请升级插件，或先备份该文件再手动处理。',
      );
    }

    if (!looksLikeLedger && version === JOB_SCHEMA_VERSION) {
      if (typeof parsed.jobs !== 'object') throw new Error('任务账本 jobs 不是对象');
      if (!Array.isArray(parsed.order)) parsed.order = Object.keys(parsed.jobs);
      // 未知状态只记录计数，不改写：读到什么就保留什么，由调用方决定如何提示。
      this.auditUnknownJobFields(parsed);
      return parsed;
    }

    // 旧笔记账本或早期混存形态：迁移只保留任务侧数据。
    // notes 不复制、不改写——它归 note-ledger.json，由旧 NoteLedger 独占。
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
   * 只读体检：找出本版不认识的状态，供调用方提示。
   * 不修改 data，不写盘——读到什么就留什么。
   */
  auditUnknownJobFields(data) {
    const known = new Set(Object.values(JOB_STATUS));
    const unknownStatus = [];
    for (const [jobId, job] of Object.entries(data.jobs ?? {})) {
      if (!job || typeof job !== 'object') continue;
      if (!known.has(job.status)) unknownStatus.push({ jobId, status: job.status });
    }
    // 总是写入（哪怕为空），避免上一次载入的告警残留到这一次
    this.dataWarnings = { unknownStatus };
    return { unknownStatus };
  }

  async flush() {
    if (!this.data) return;
    const text = JSON.stringify(this.data, null, 2);
    await this.write(text);
  }

  /** 新增任务。重复 jobId 直接返回既有任务，不覆盖——幂等的第一层。 */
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
   * 状态迁移。非法迁移抛错，不"尽力而为"。
   * @param {string} jobId
   * @param {string} to
   * @param {object} [patch] 同时写入的字段（attempts、lastError、promptVersion…）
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
   * 只更新字段、不改状态。用于补写 targetPath 这类"不改变任务所处阶段"的信息。
   *
   * 与 transition 的区别：transition 必须过状态机，patch 不动 status（也不允许动，
   * 否则就成了绕过状态机的后门）。写完仍走 validateJob，状态相关的必填约束照旧生效。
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

  /** 未完成的任务（可恢复范围）。blocked 与 cancelled 另算，不混进待处理。 */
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

  /** 需要人处理的任务：BLOCKED 不会被自动调度器重试。 */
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
   * 清理已提交任务。必须显式调用，且只清 committed。
   * 返回被保留的（未提交/失败）任务数，便于 UI 提示。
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
