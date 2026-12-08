'use strict';

const SCHEMA_VERSION = 1;

function normalizePlaybackCheckpoint(value) {
  if (!value || typeof value !== 'object') throw new Error('最近播放记录格式无效');
  const path = String(value.path || '').trim().replace(/\\/g, '/');
  const parts = path.split('/');
  if (!path || path.startsWith('/') || /^[a-z]:/i.test(path)
    || parts.some((part) => !part || part === '.' || part === '..')) {
    throw new Error('最近播放记录包含无效的 Vault 路径');
  }
  if (!Number.isSafeInteger(value.positionMs) || value.positionMs < 0) {
    throw new Error('最近播放位置必须是非负毫秒整数');
  }
  const durationMs = Number.isSafeInteger(value.durationMs) && value.durationMs >= 0
    ? value.durationMs
    : 0;
  if (!Number.isSafeInteger(value.updatedAtMs) || value.updatedAtMs < 0) {
    throw new Error('最近播放时间必须是非负毫秒整数');
  }
  return { path, positionMs: value.positionMs, durationMs, updatedAtMs: value.updatedAtMs };
}

class PlaybackCheckpointStore {
  constructor({ read, write }) {
    if (typeof read !== 'function' || typeof write !== 'function') {
      throw new Error('PlaybackCheckpointStore 需要 read/write 适配器');
    }
    this.read = read;
    this.write = write;
    this.tail = Promise.resolve();
  }

  run(operation) {
    const task = this.tail.then(operation);
    this.tail = task.catch((error) => { this.lastError = error; });
    return task;
  }

  async load() {
    const raw = await this.read();
    if (raw == null || !String(raw).trim()) return null;
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch (error) {
      throw new Error(`最近播放记录损坏，拒绝覆盖：${error.message}`);
    }
    if (!parsed || typeof parsed !== 'object' || parsed.schemaVersion !== SCHEMA_VERSION
      || !Object.hasOwn(parsed, 'checkpoint')) {
      throw new Error(`不支持的最近播放记录版本或格式：${parsed?.schemaVersion ?? 'unknown'}`);
    }
    return parsed.checkpoint == null ? null : normalizePlaybackCheckpoint(parsed.checkpoint);
  }

  save(value) {
    const checkpoint = normalizePlaybackCheckpoint(value);
    return this.run(async () => {
      await this.write(JSON.stringify({ schemaVersion: SCHEMA_VERSION, checkpoint }));
      return { ...checkpoint };
    });
  }

  clear() {
    return this.run(async () => {
      await this.write(JSON.stringify({ schemaVersion: SCHEMA_VERSION, checkpoint: null }));
      return null;
    });
  }
}

module.exports = { PlaybackCheckpointStore, normalizePlaybackCheckpoint, SCHEMA_VERSION };
