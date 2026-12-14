'use strict';

/**
 * Namespaced JSON persistence for course-flow episodes. Reads and writes are
 * injected so the same store works with an Obsidian adapter or an in-memory
 * test harness. Writes for one episode are serialized.
 */

const SCHEMA_VERSION = 1;

function clone(value) {
  return value === null || value === undefined ? value : JSON.parse(JSON.stringify(value));
}

class CourseFlowStore {
  constructor({ read, write, now = Date.now } = {}) {
    if (typeof read !== 'function' || typeof write !== 'function') throw new TypeError('course flow store requires read and write functions');
    this.read = read;
    this.write = write;
    this.now = now;
    this.tails = new Map();
    this.lastSerialized = new Map();
    this.lastBackgroundError = null;
  }

  async load(episodeId) {
    const raw = await this.read(episodeId);
    if (raw === null || raw === undefined || raw === '') return null;
    let parsed;
    try {
      parsed = JSON.parse(String(raw));
    } catch (error) {
      throw new Error(`course flow state for ${episodeId} is corrupt: ${error.message}`);
    }
    if (!parsed || parsed.schemaVersion !== SCHEMA_VERSION || parsed.episodeId !== episodeId) {
      throw new Error(`unsupported course flow state for ${episodeId}`);
    }
    return parsed;
  }

  save(episodeId, state) {
    const previous = this.tails.get(episodeId) || Promise.resolve();
    const rememberFailure = (error) => { this.lastBackgroundError = String(error?.message || error); };
    const task = previous.catch(rememberFailure).then(async () => {
      const base = { ...clone(state), schemaVersion: SCHEMA_VERSION, episodeId };
      const fingerprint = JSON.stringify(base);
      const payload = { ...base, updatedAtMs: this.now() };
      // Persist a compact snapshot and skip byte-identical rewrites. The full
      // append-only evidence WAL split is tracked as a separate refactor; this
      // guard already makes no-op saves produce zero storage writes.
      if (this.lastSerialized.get(episodeId) !== fingerprint) {
        await this.write(episodeId, `${JSON.stringify(payload)}\n`);
        this.lastSerialized.set(episodeId, fingerprint);
      }
      return payload;
    });
    this.tails.set(episodeId, task);
    task.finally(() => {
      if (this.tails.get(episodeId) === task) this.tails.delete(episodeId);
    }).catch(rememberFailure);
    return task;
  }

  async remove(episodeId) {
    if (typeof this.removeRaw !== 'function') return false;
    return this.removeRaw(episodeId);
  }
}

module.exports = { CourseFlowStore, SCHEMA_VERSION };
