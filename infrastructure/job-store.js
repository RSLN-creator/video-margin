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

const { JOB_STATUS, validateJob, canTransition, SCHEMA_VERSION } = require('../contracts');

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
  }

  /** 串行化所有读写，避免并发落盘互相覆盖。 */
  run(operation) {
    const task = this.tail.then(async () => {
      if (!this.data) await this.load();
      return operation(this.data, () => this.flush());
    });
    this.tail = task.catch(() => {});
    return task;
  }

  async load() {
    const raw = await this.read();
    if (raw == null || !String(raw).trim()) {
      this.data = { schemaVersion: SCHEMA_VERSION, jobs: {}, order: [] };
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
   * v1 是旧的 note-ledger 结构（没有 jobs 字段），视为空任务集但保留原数据。
   */
  async migrate(parsed, rawText) {
    if (!parsed || typeof parsed !== 'object') throw new Error('任务账本顶层不是对象');
    const version = parsed.schemaVersion ?? parsed.version ?? 1;

    if (version === SCHEMA_VERSION) {
      if (!parsed.jobs || typeof parsed.jobs !== 'object') throw new Error('任务账本缺少 jobs');
      if (!Array.isArray(parsed.order)) parsed.order = Object.keys(parsed.jobs);
      return parsed;
    }

    if (version === 1) {
      if (typeof this.backup === 'function') await this.backup(rawText);
      const migrated = {
        schemaVersion: SCHEMA_VERSION,
        jobs: {},
        order: [],
        // v1 的笔记提交状态原样保留，不丢用户数据
        notes: parsed.notes ?? {},
        migratedFrom: 1,
        migratedAt: new Date().toISOString(),
      };
      await this.write(JSON.stringify(migrated, null, 2));
      return migrated;
    }

    throw new Error(`不支持的任务账本版本：${version}`);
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

  async all() {
    return this.run(async (data) => data.order.map((id) => data.jobs[id]).filter(Boolean));
  }

  /** 未完成的任务（可恢复范围）。 */
  async outstanding() {
    const jobs = await this.all();
    return jobs.filter((job) => job.status !== JOB_STATUS.COMMITTED && job.status !== JOB_STATUS.FAILED);
  }

  async failed() {
    const jobs = await this.all();
    return jobs.filter((job) => job.status === JOB_STATUS.FAILED);
  }

  async counts() {
    const jobs = await this.all();
    const out = { total: jobs.length, pending: 0, failed: 0, committed: 0 };
    for (const job of jobs) {
      if (job.status === JOB_STATUS.COMMITTED) out.committed += 1;
      else if (job.status === JOB_STATUS.FAILED) out.failed += 1;
      else out.pending += 1;
    }
    return out;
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

module.exports = { JobStore, assertSerializable };
