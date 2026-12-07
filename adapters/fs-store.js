'use strict';

/**
 * 真实文件系统适配器：把 2.0 架构所需的四个存储接口落到 Node fs 上。
 *
 * 这个模块是什么：job-store / asset-store / notes.commit 的**真实磁盘**实现，
 * 供 P1-A 的崩溃注入测试与后续 Obsidian 适配器共用同一套契约。
 *
 * 关键数据流：
 *   createFsStores({ root }) → { jobStore, assetStore, notes, paths }
 *   jobStore.read/write  → <root>/job-store.json（临时文件 + rename 原子替换）
 *   assetStore.writeBinary → <root>/<baseDir>/<course>/<assetId>.<ext>
 *   notes.read/commit      → <root>/<笔记相对路径>
 *
 * 不可违反的约束：
 *   - 写入必须原子：先写 `<file>.tmp-<pid>-<seq>`，fsync 后 rename。中途崩溃只能留下
 *     临时文件，绝不能留下半个 job-store.json——那是数据丢失的唯一入口。
 *   - 只允许在 root 之内读写；resolve 后越界直接抛错，防止路径穿越写到用户其他笔记。
 *   - 不做任何"读不到就返回空"的兜底：不存在返回 null，读失败抛错。
 *
 * 为什么单独一个文件而不是塞进 JobStore：JobStore 只认 read/write 两个函数，
 * 把 fs 细节留在适配器里，测试可以换成内存实现而不改被测代码。
 */

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');

const { JobStore } = require('../infrastructure/job-store');
const { AssetStore } = require('../infrastructure/asset-store');
const assembler = require('../note/markdown-assembler');

/** 把库内相对路径解析到 root 之内；越界即抛错，不静默夹紧。 */
function resolveInside(root, relative) {
  const abs = path.resolve(root, String(relative));
  const rootWithSep = path.resolve(root) + path.sep;
  if (abs !== path.resolve(root) && !abs.startsWith(rootWithSep)) {
    throw new Error(`路径越界，拒绝访问：${relative}`);
  }
  return abs;
}

let atomicSeq = 0;

/**
 * 原子写：写临时文件 → fsync → rename。
 *
 * fsync 是必须的：rename 本身在多数文件系统上原子，但如果不先 fsync，
 * 断电后可能出现"文件名已就位、内容还是空的"——那比没有文件更糟。
 */
async function atomicWriteFile(absPath, data) {
  const dir = path.dirname(absPath);
  await fsp.mkdir(dir, { recursive: true });
  atomicSeq += 1;
  const tmp = `${absPath}.tmp-${process.pid}-${atomicSeq}`;
  const handle = await fsp.open(tmp, 'w');
  try {
    await handle.writeFile(data);
    await handle.sync();
  } finally {
    await handle.close();
  }
  await fsp.rename(tmp, absPath);
}

/** 递归统计目录字节数；目录不存在按 0 计。 */
async function dirSize(dir) {
  let total = 0;
  let entries;
  try {
    entries = await fsp.readdir(dir, { withFileTypes: true });
  } catch (error) {
    if (error.code === 'ENOENT') return 0;
    throw error;
  }
  for (const entry of entries) {
    const child = path.join(dir, entry.name);
    if (entry.isDirectory()) total += await dirSize(child);
    else {
      try {
        total += (await fsp.stat(child)).size;
      } catch (error) {
        // 并发删除属正常：统计不是一致快照，缺一个文件不影响配额判断
        if (error.code !== 'ENOENT') throw error;
      }
    }
  }
  return total;
}

/**
 * 创建一整套真实磁盘存储。
 *
 * @param {object} options
 * @param {string} options.root 库根目录（测试用临时目录，接入时是 vault 根）
 * @param {string} [options.baseDir] 附件相对目录
 * @param {number} [options.quotaBytes]
 */
function createFsStores({ root, baseDir = 'Video Notes/_assets', quotaBytes } = {}) {
  if (!root) throw new Error('createFsStores 需要 root');
  const absRoot = path.resolve(root);
  const jobStorePath = path.join(absRoot, 'job-store.json');

  const jobStore = new JobStore({
    read: async () => {
      try {
        return await fsp.readFile(jobStorePath, 'utf8');
      } catch (error) {
        if (error.code === 'ENOENT') return null;
        throw error;
      }
    },
    write: async (text) => { await atomicWriteFile(jobStorePath, text); },
    backup: async (text) => {
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      await atomicWriteFile(path.join(absRoot, `job-store.backup-${stamp}.json`), text);
    },
  });

  const assetStore = new AssetStore({
    exists: async (p) => fs.existsSync(resolveInside(absRoot, p)),
    mkdir: async (p) => { await fsp.mkdir(resolveInside(absRoot, p), { recursive: true }); },
    writeBinary: async (p, buffer) => { await atomicWriteFile(resolveInside(absRoot, p), buffer); },
    readBinary: async (p) => fsp.readFile(resolveInside(absRoot, p)),
    usedBytes: async () => dirSize(resolveInside(absRoot, baseDir)),
    baseDir,
    ...(quotaBytes ? { quotaBytes } : {}),
  });

  /**
   * 笔记读写。
   *
   * commit 用「比较后写入」：磁盘内容必须仍等于写前快照，否则拒绝——
   * 这是并发生效的最后一道闸门，不依赖时间窗口。
   */
  const notes = {
    read: async (p) => {
      try {
        return await fsp.readFile(resolveInside(absRoot, p), 'utf8');
      } catch (error) {
        if (error.code === 'ENOENT') return null;
        throw error;
      }
    },
    commit: async (job, raw, text) => {
      const abs = resolveInside(absRoot, job.targetPath);
      const current = await notes.read(job.targetPath);
      if (current !== raw) throw new Error('笔记在提交前已改变');
      await atomicWriteFile(abs, text);
    },
  };

  return {
    jobStore,
    assetStore,
    notes,
    assembler,
    paths: { root: absRoot, jobStore: jobStorePath, assets: path.resolve(absRoot, baseDir) },
  };
}

module.exports = { createFsStores, atomicWriteFile, resolveInside, dirSize };
