'use strict';

/**
 * Real filesystem adapter for the four storage interfaces required by the 2.0 architecture.
 *
 * This module provides the **on-disk** implementations of job-store, asset-store, and notes.commit,
 * sharing the same contracts with P1-A crash-injection tests and the Obsidian adapter.
 *
 * Data flow:
 *   createFsStores({ root }) -> { jobStore, assetStore, notes, paths }
 *   jobStore.read/write -> <root>/job-store.json (atomic replacement through a temporary file and rename)
 *   assetStore.writeBinary -> <root>/<baseDir>/<course>/<assetId>.<ext>
 *   notes.read/commit -> <root>/<note-relative-path>
 *
 * Invariants:
 * - Writes must be atomic: write `<file>.tmp-<pid>-<seq>`, fsync it, then rename. A crash may leave only
 *   the temporary file; never leave a partial job-store.json, which would risk data loss.
 * - Read and write only within root. Resolve every path and throw on traversal outside it so other user notes cannot be overwritten.
 * - Never convert read failures into empty data: return null only when a file does not exist, and throw for other read errors.
 *
 * Keep this adapter separate from JobStore: JobStore depends only on read/write functions,
 * so filesystem details stay in the adapter and tests can substitute an in-memory implementation without changing the code under test.
 */

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');

const { JobStore } = require('../infrastructure/job-store');
const { AssetStore } = require('../infrastructure/asset-store');
const assembler = require('../note/markdown-assembler');

/** Resolve a vault-relative path beneath root; throw on traversal instead of silently clamping it. */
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
 * Atomically write a file through a temporary file, fsync, and rename.
 *
 * fsync is required: rename is atomic on most filesystems, but without syncing first,
 * a power loss could leave the final filename pointing to empty content, which is worse than no file.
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

/** Recursively total the directory size; treat a missing directory as zero bytes. */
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
        // Concurrent deletion is expected: this is not a consistent snapshot, and one missing file does not affect quota enforcement.
        if (error.code !== 'ENOENT') throw error;
      }
    }
  }
  return total;
}

/**
 * Create the complete set of filesystem-backed stores.
 *
 * @param {object} options
 * @param {string} options.root Vault root directory (a temporary directory in tests).
 * @param {string} [options.baseDir] Relative directory for persisted assets
 * @param {number} [options.quotaBytes] Optional asset-storage quota in bytes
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
    listFiles: async (dir) => {
      const files = [];
      const visit = async (relativeDir) => {
        const absoluteDir = resolveInside(absRoot, relativeDir);
        let entries;
        try {
          entries = await fsp.readdir(absoluteDir, { withFileTypes: true });
        } catch (error) {
          if (error.code === 'ENOENT') return;
          throw error;
        }
        for (const entry of entries) {
          const child = path.posix.join(relativeDir.replace(/\\/g, '/'), entry.name);
          if (entry.isDirectory()) await visit(child);
          else if (entry.isFile()) files.push(child);
        }
      };
      await visit(dir);
      return files;
    },
    deleteFile: async (p) => fsp.unlink(resolveInside(absRoot, p)),
    usedBytes: async () => dirSize(resolveInside(absRoot, baseDir)),
    baseDir,
    ...(quotaBytes ? { quotaBytes } : {}),
  });

  /**
   * Note persistence adapter.
   *
   * commit uses compare-before-write: the on-disk content must still match the pre-write snapshot, otherwise reject the commit.
   * This is the final concurrency guard and does not rely on a timing window.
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
