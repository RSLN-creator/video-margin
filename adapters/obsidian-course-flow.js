'use strict';

/**
 * Obsidian host adapters for the course-flow engine: namespaced JSON state,
 * atomic-enough note CAS through the Vault API, recoverable backups, and model
 * binding. This file is the only place where the new engine touches Obsidian.
 */

const { createHash } = require('node:crypto');
const { CourseFlowStore } = require('../application/course-flow/store');
const { CourseFlowEngine } = require('../application/course-flow/engine');
const { CourseFlowAI } = require('../ai/course-flow');

let backupSeq = 0;

function safeKey(value) {
  return createHash('sha256').update(String(value)).digest('hex').slice(0, 32);
}

function parentFolder(path) {
  const index = String(path).lastIndexOf('/');
  return index > 0 ? path.slice(0, index) : '';
}

async function ensureFolder(adapter, folder) {
  if (!folder) return;
  const parts = folder.split('/').filter(Boolean);
  let cursor = '';
  for (const part of parts) {
    cursor = cursor ? `${cursor}/${part}` : part;
    if (!(await adapter.exists(cursor))) await adapter.mkdir(cursor);
  }
}

function createNotesPort({ vault, backupDir = '', backupLimit = 3 } = {}) {
  if (!vault || typeof vault.getAbstractFileByPath !== 'function') throw new TypeError('notes port requires a vault');
  const adapter = vault.adapter || vault;
  const ensureDir = async (dir) => ensureFolder(adapter, dir);
  let indexTail = Promise.resolve();

  async function backup(file, raw, reason) {
    if (!backupDir || !raw) return null;
    const dir = `${backupDir}/${safeKey(file.path)}`;
    await ensureDir(dir);
    const stamp = `${Date.now()}-${String(++backupSeq).padStart(4, '0')}-${reason || 'edit'}`;
    await adapter.write(`${dir}/${stamp}.md`, raw);
    if (typeof adapter.list === 'function') {
      const listing = await adapter.list(dir);
      const files = (listing?.files || []).filter((path) => path.endsWith('.md')).sort();
      const max = Math.max(1, Number(backupLimit) || 3);
      for (const stale of files.slice(0, Math.max(0, files.length - max))) {
        await adapter.remove(stale);
      }
    }
    const indexPath = `${backupDir}/notes-index.json`;
    const indexTask = indexTail.catch((error) => console.warn('[video-margin] previous backup index update failed', error?.message || error)).then(async () => {
      let noteIndex = {};
      try {
        if (await adapter.exists(indexPath)) noteIndex = JSON.parse(await adapter.read(indexPath))?.notes || {};
      } catch (error) {
        console.warn('[video-margin] backup note index unreadable; rebuilding entry', error?.message || error);
      }
      noteIndex[safeKey(file.path)] = file.path;
      await adapter.write(indexPath, JSON.stringify({ schemaVersion: 1, notes: noteIndex }));
    });
    indexTail = indexTask;
    await indexTask;
    return `${dir}/${stamp}.md`;
  }

  return {
    async read({ notePath }) {
      const file = vault.getAbstractFileByPath(notePath);
      if (!file) return { exists: false, raw: '', fileId: null };
      if (file.extension !== 'md' || typeof vault.read !== 'function') throw new Error(`target is not a Markdown note: ${notePath}`);
      const raw = await vault.read(file);
      return { exists: true, raw, fileId: file.path };
    },
    async commit({ notePath, expectedRaw, exists, text, reason = 'draft' }) {
      const file = vault.getAbstractFileByPath(notePath);
      if (exists) {
        if (!file || file.extension !== 'md') throw new Error('target note disappeared during commit');
        const current = await vault.read(file);
        if (current !== expectedRaw) throw new Error('note changed during commit');
        if (reason === 'final' || reason === 'confirm-replace') await backup(file, current, reason);
        await vault.modify(file, text);
        return { fileId: file.path };
      }
      if (file) throw new Error('target note already exists');
      const folder = parentFolder(notePath);
      if (folder && typeof adapter.mkdir === 'function' && !(await adapter.exists(folder))) await ensureDir(folder);
      await vault.create(notePath, text);
      return { fileId: notePath };
    },
    backup,
  };
}

class ObsidianCourseFlow {
  constructor(plugin) {
    if (!plugin) throw new Error('ObsidianCourseFlow requires the plugin instance');
    this.plugin = plugin;
    this.engines = new Map();
    this.baseDir = `${plugin.app.vault.configDir}/plugins/video-margin/course-flow`;
    this.episodesDir = `${this.baseDir}/episodes`;
    this.backupDir = `${this.baseDir}/backups`;
    this.autoCaps = new Map();
    const notes = createNotesPort({ vault: plugin.app.vault, backupDir: this.backupDir, backupLimit: 3 });
    this.notes = {
      read: notes.read,
      backup: notes.backup,
      commit: async (args) => {
        this._requireWritableVault();
        return notes.commit(args);
      },
    };
  }

  _store() {
    const adapter = this.plugin.app.vault.adapter;
    const dir = this.episodesDir;
    const read = async (episodeId) => {
      const path = `${dir}/${safeKey(episodeId)}.json`;
      if (!(await adapter.exists(path))) return null;
      return adapter.read(path);
    };
    const write = async (episodeId, text) => {
      await ensureFolder(adapter, dir);
      await adapter.write(`${dir}/${safeKey(episodeId)}.json`, text);
    };
    return new CourseFlowStore({ read, write, now: () => Date.now() });
  }

  _ai() {
    const settings = this.plugin.settings || {};
    return new CourseFlowAI({
      getModel: () => this.plugin.model,
      modelName: settings.model || 'deepseek-flash',
    });
  }

  /** Formal-vault protection: an unmarked or explicitly allowed vault is writable. */
  vaultAuthorization() {
    const name = String(this.plugin.app?.vault?.getName?.() || '').trim();
    const realName = String(this.plugin.settings?.pipeline2RealVault || '').trim();
    if (!realName || name !== realName) return { ok: true, scope: realName ? 'other' : 'unmarked' };
    if (this.plugin.settings?.pipeline2AllowRealVault === true) return { ok: true, scope: 'real', explicit: true };
    return {
      ok: false, scope: 'real', code: 'vault-unauthorized', target: 'general-vault',
      message: `当前库「${name}」被标记为正式库；未允许自动写入课程笔记。请到 设置 → 通用 确认库授权。`,
    };
  }

  _requireWritableVault() {
    const authorization = this.vaultAuthorization();
    if (!authorization.ok) throw Object.assign(new Error(authorization.message), { code: authorization.code });
  }

  setModelName(name) {
    const modelName = String(name || '').trim();
    if (!modelName) return;
    for (const engine of this.engines.values()) {
      if (engine.ai) engine.ai.modelName = modelName;
    }
  }

  /** Apply experience settings to loaded sessions without reloading their state. */
  async applyLiveConfig(settings = this.plugin.settings || {}) {
    const authorized = this.vaultAuthorization().ok;
    for (const engine of this.engines.values()) {
      if (!engine.state?.session) continue;
      await engine.updateConfig({
        intervalSec: settings.recordIntervalSec,
        smartPointInterval: settings.courseFlowSmartPacing !== false,
        showDraft: authorized && settings.courseFlowShowDraft !== false,
        autoFinalize: settings.courseFlowAutoFinalize !== false,
      });
      const configured = Number(settings.courseFlowSoftCap);
      const cap = Number.isFinite(configured) && configured > 0
        ? configured
        : this.autoCaps.get(engine.episodeId) ?? engine.state.budget.softCap;
      if (cap !== null && cap !== undefined) await engine.updateBudget({ softCap: cap });
    }
  }

  async engine(episodeId) {
    if (this.engines.has(episodeId)) return this.engines.get(episodeId);
    const engine = new CourseFlowEngine({
      episodeId, store: this._store(), ai: this._ai(), notes: this.notes,
      clock: () => Date.now(),
    });
    await engine.load();
    this.engines.set(episodeId, engine);
    return engine;
  }

  async reset(episodeId) {
    this.engines.delete(episodeId);
  }

  _episodeForBinding(binding, file) {
    const key = String(binding?.key || binding?.identity || '').trim();
    if (!key) throw new Error('course-flow requires a bound media identity');
    const notePath = String(binding?.file?.path || file?.path || '').trim();
    if (!notePath) throw new Error('course-flow requires a target note path');
    return { episodeId: key, title: String(binding?.meta?.title || file?.basename || binding?.title || '未命名课程'), notePath };
  }

  _cuesFromBinding(binding) {
    const rows = Array.isArray(binding?.cues) ? binding.cues : [];
    const toMs = (msValue, secondsValue) => {
      if (msValue !== undefined && msValue !== null) return Math.max(0, Math.round(Number(msValue) || 0));
      return Math.max(0, Math.round((Number(secondsValue) || 0) * 1000));
    };
    return rows.map((cue, index) => ({
      startMs: toMs(cue?.sourceStartMs ?? cue?.startMs, cue?.start ?? cue?.from),
      endMs: toMs(cue?.sourceEndMs ?? cue?.endMs, cue?.end ?? cue?.to),
      text: String(cue?.text ?? cue?.content ?? '').replace(/\s+/g, ' ').trim(),
      source: cue?.source === 'asr' || cue?.source === 'transcript' ? 'asr' : 'platform_subtitle',
      ordinal: index,
    })).filter((cue) => cue.text && cue.endMs > cue.startMs);
  }

  /** First paid call preflight; pure estimate, never calls the model. */
  async preflightBinding({ binding, file, intervalSec = 45 } = {}) {
    this._requireWritableVault();
    const { episodeId, title } = this._episodeForBinding(binding, file);
    const cues = this._cuesFromBinding(binding);
    if (!cues.length) throw new Error('当前视频没有可用字幕，不能开始按知识点成稿');
    const engine = await this.engine(episodeId);
    engine.state.config.smartPointInterval = (this.plugin.settings?.courseFlowSmartPacing ?? true) !== false;
    const preflight = await engine.preflight({ title, cues, intervalSec: Math.max(5, Math.min(300, Math.round(Number(intervalSec) || 45))) });
    if (Number.isFinite(Number(preflight.defaultSoftCap))) this.autoCaps.set(episodeId, Number(preflight.defaultSoftCap));
    return { ...preflight, episodeId, title, cuesCount: cues.length, existingStatus: engine.getStatus() };
  }

  async startBinding({ binding, file, intervalSec = 45, softCap = null, reserveForFinalize = null, priorSpent = 0 } = {}) {
    this._requireWritableVault();
    const { episodeId, title, notePath } = this._episodeForBinding(binding, file);
    const cues = this._cuesFromBinding(binding);
    if (!cues.length) return { ok: false, reason: 'no-cues' };
    const engine = await this.engine(episodeId);
    engine.state.config.smartPointInterval = (this.plugin.settings?.courseFlowSmartPacing ?? true) !== false;
    engine.state.config.showDraft = (this.plugin.settings?.courseFlowShowDraft ?? true) !== false;
    engine.state.config.autoFinalize = (this.plugin.settings?.courseFlowAutoFinalize ?? true) !== false;
    let effectiveCap = softCap;
    let effectiveReserve = reserveForFinalize;
    if (!this.autoCaps.has(episodeId) || effectiveCap === null || effectiveReserve === null) {
      const quote = await engine.preflight({ title, cues, intervalSec });
      if (Number.isFinite(Number(quote.defaultSoftCap))) this.autoCaps.set(episodeId, Number(quote.defaultSoftCap));
      if (effectiveCap === null) effectiveCap = quote.defaultSoftCap;
      if (effectiveReserve === null) effectiveReserve = quote.reserveForFinalize;
    }
    return engine.start({
      title, cues, notePath, intervalSec,
      budget: { softCap: effectiveCap, reserveForFinalize: effectiveReserve ?? 0, priorSpent: Math.max(0, Number(priorSpent) || 0) },
    });
  }

  async tickAll({ nowMs = Date.now() } = {}) {
    const results = [];
    for (const engine of this.engines.values()) {
      if (!engine.state?.session) continue;
      results.push({ episodeId: engine.episodeId, ...(await engine.tick({ nowMs })) });
    }
    return results;
  }

  /**
   * Playback bridge used by the host toolbar tick. One sample reports position,
   * marks the actually played interval, advances interval pacing, and on a
   * natural end triggers the engine's own finalize/pending-update rules.
   */
  async onPlaybackSample(episodeId, { positionMs = 0, durationMs = 0, playing = false, ended = false, seeking = false, nowMs = Date.now() } = {}) {
    const engine = await this.engine(episodeId);
    if (!engine.state?.session) return { ok: false, reason: 'not-following', status: engine.getStatus() };
    const reported = engine.reportPlayback({ positionMs, durationMs, playing, ended, seeking, nowMs });
    const tickResult = await engine.tick({ nowMs, playing });
    let finish = null;
    if (reported.ended && ['following', 'stopped', 'pending_update'].includes(engine.state.phase)) {
      // Start finalization in the background so the sampler can immediately
      // render the finalizing state and expose cancel; the UI must never wait for model I/O.
      finish = engine.handleNaturalEnd({ nowMs });
      finish.catch((error) => { console.warn('[video-margin] course-flow natural finalize failed', error); });
    }
    return { ok: true, tick: tickResult, finish, status: engine.getStatus() };
  }

  async _allEngines() {
    const adapter = this.plugin.app.vault.adapter;
    if (await adapter.exists(this.episodesDir)) {
      const listing = await adapter.list(this.episodesDir);
      for (const file of listing?.files || []) {
        if (!file.endsWith('.json')) continue;
        let parsed;
        try { parsed = JSON.parse(await adapter.read(file)); } catch (error) { console.warn('[video-margin] course-flow state unreadable', file, error?.message || error); continue; }
        if (parsed?.episodeId && !this.engines.has(parsed.episodeId)) await this.engine(parsed.episodeId);
      }
    }
    return [...this.engines.values()];
  }

  async broadcastRename(oldPath, newPath) {
    const touched = [];
    for (const engine of await this._allEngines()) {
      if (engine.state?.notePath === oldPath) {
        await engine.renameNote({ newPath });
        touched.push(engine.episodeId);
      }
    }
    return touched;
  }

  async broadcastDelete(path) {
    const touched = [];
    for (const engine of await this._allEngines()) {
      if (engine.state?.notePath === path) {
        await engine.handleTargetDeleted();
        touched.push(engine.episodeId);
      }
    }
    return touched;
  }
}

/**
 * Remove legacy pipeline data from this plugin's private config directory.
 * Only plugin-owned state is touched; user Markdown notes are never deleted.
 */
async function cleanupLegacyArtifacts(plugin) {
  const adapter = plugin?.app?.vault?.adapter;
  if (!adapter) return [];
  const base = `${plugin.app.vault.configDir}/plugins/video-margin`;
  const removed = [];
  async function removePath(path) {
    if (!(await adapter.exists(path))) return;
    if (typeof adapter.list === 'function') {
      let listing = null;
      try { listing = await adapter.list(path); } catch (error) { listing = null; }
      if (listing) {
        for (const child of listing.files || []) await removePath(child);
        for (const child of listing.folders || []) await removePath(child);
        if (typeof adapter.rmdir === 'function') await adapter.rmdir(path, true);
        else if (typeof adapter.remove === 'function') await adapter.remove(path);
        removed.push(path);
        return;
      }
    }
    await adapter.remove(path);
    removed.push(path);
  }
  // note-ledger.json and playback-checkpoint.json still back live features
  // (note preview metadata and resume-last-position), so only confirmed
  // retired pipeline directories belong in this cleanup.
  for (const name of ['pipeline2', '_backup']) {
    const path = `${base}/${name}`;
    if (await adapter.exists(path)) await removePath(path);
  }
  return removed;
}

module.exports = { ObsidianCourseFlow, createNotesPort, safeKey, ensureFolder, cleanupLegacyArtifacts };
