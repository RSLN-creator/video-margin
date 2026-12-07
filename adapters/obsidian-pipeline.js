'use strict';

/**
 * 2.0 运行链路装配：把新架构接到 Obsidian 的真实存储与模型上。
 *
 * 这个模块是什么：`main.js` 到 `PipelineCoordinator` 之间唯一的组装层。
 * `main.js` 只负责创建它、在 onload 时 resume/drain、在 onunload 时 dispose；
 * 任何"证据怎么取、笔记怎么写、模型怎么调"都不回到 `main.js` 里。
 *
 * 关键数据流：
 *   createPipeline2({ app, settings, model, noteFolder }) → { coordinator, state, ... }
 *   coordinator.ingest(segment) → 任务入账（queued）
 *   coordinator.drain()         → 生成 → 校验 → 提交
 *
 * 不可违反的约束：
 *   - 默认**不启用**：settings.pipeline2 !== true 时本模块返回 null，旧链路照常工作。
 *   - 只写 settings.pipeline2VaultScope 允许的库；正式库需要显式开关，隔离库默认放行。
 *   - 所有 Obsidian API 调用集中在本文件，下层模块仍然不依赖 Obsidian。
 *   - 模型密钥从 Settings 读，本模块不落盘、不打印。
 */

const path = require('node:path');

const { PipelineCoordinator } = require('../application/pipeline-coordinator');
const { StudySessionState } = require('../application/study-session-state');
const { JobStore } = require('../infrastructure/job-store');
const { AssetStore } = require('../infrastructure/asset-store');
const assembler = require('../note/markdown-assembler');
const contextLib = require('../domain/course-context');
const evidenceLib = require('../ai/evidence-builder');
const parserLib = require('../ai/response-parser');
const retryLib = require('../ai/retry-policy');
const promptLib = require('../ai/prompts/follow-note');
const { createHash } = require('node:crypto');

const JOB_STORE_FILE = 'job-store.json';
const ASSET_DIR = 'Video Notes/_assets';

const sha256 = (text) => createHash('sha256').update(String(text ?? '')).digest('hex');

/**
 * 判断某个库是否允许启用 2.0 链路。
 *
 * 正式库（用户日常笔记）必须显式打开 settings.pipeline2AllowRealVault，
 * 其余（隔离测试库）按 settings.pipeline2 即可启用。
 * 这条判断是 P1 的硬边界：默认不碰正式库。
 */
function vaultAllowed(app, settings) {
  const name = app?.vault?.getName?.() ?? '';
  const realName = String(settings?.pipeline2RealVault || '');
  const isRealVault = Boolean(realName) && name === realName;
  if (!isRealVault) return { ok: true, scope: 'isolated' };
  if (settings?.pipeline2AllowRealVault === true) return { ok: true, scope: 'real', explicit: true };
  return { ok: false, scope: 'real', reason: `当前库「${name}」被标记为正式库，未显式授权 2.0 自动写入` };
}

/** Obsidian vault adapter → JobStore 需要的 read/write/backup。 */
function obsidianJobStore(app, dir) {
  const adapter = app.vault.adapter;
  const file = path.posix.join(dir, JOB_STORE_FILE);
  return new JobStore({
    read: async () => (await adapter.exists(file) ? adapter.read(file) : null),
    write: async (text) => { await ensureDir(adapter, dir); await adapter.write(file, text); },
    backup: async (text) => {
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      await adapter.write(path.posix.join(dir, `job-store.backup-${stamp}.json`), text);
    },
  });
}

async function ensureDir(adapter, dir) {
  const parts = String(dir).split('/').filter(Boolean);
  let current = '';
  for (const part of parts) {
    current = current ? `${current}/${part}` : part;
    if (!(await adapter.exists(current))) await adapter.mkdir(current);
  }
}

function obsidianAssetStore(app, baseDir) {
  const adapter = app.vault.adapter;
  return new AssetStore({
    exists: (p) => adapter.exists(p),
    mkdir: (p) => adapter.mkdir(p),
    writeBinary: async (p, buffer) => {
      const dir = path.posix.dirname(p);
      await ensureDir(adapter, dir);
      await adapter.writeBinary(p, buffer);
    },
    usedBytes: async () => {
      let total = 0;
      const walk = (folder) => {
        for (const child of folder.children ?? []) {
          if (child.children) walk(child);
          else total += child.stat?.size ?? 0;
        }
      };
      const root = app.vault.getAbstractFileByPath(baseDir);
      if (root) walk(root);
      return total;
    },
    baseDir,
  });
}

/**
 * 笔记读写：走 Obsidian 的 Vault API，保证编辑器看到的是同一份内容。
 *
 * commit 用比较后写入：磁盘内容必须仍等于写前快照，否则拒绝——
 * 这是并发编辑的最后一道闸门。
 */
function obsidianNotes(app) {
  return {
    read: async (p) => {
      const file = app.vault.getAbstractFileByPath(p);
      if (!file) return null;
      return app.vault.read(file);
    },
    commit: async (job, raw, text) => {
      const file = app.vault.getAbstractFileByPath(job.targetPath);
      if (!file) throw new Error(`目标笔记不存在：${job.targetPath}`);
      const current = await app.vault.read(file);
      if (current !== raw) throw new Error('笔记在提交前已改变');
      await app.vault.modify(file, text);
    },
  };
}

/**
 * 模型适配：把 settings 里的模型/密钥包装成 coordinator 需要的 generate()。
 *
 * 只做一件事：把 system/message/images 发给旧链路已有的 ModelAdapter。
 * 不在这里做截断判断、重试或落盘——那些属于 ai/ 与 coordinator。
 */
function modelAdapter(getModel) {
  return {
    name: 'deepseek-flash',
    generate: async ({ system, message, images, signal }) => {
      const model = getModel();
      if (!model) throw new Error('模型未就绪');
      const raw = await model.generate({ system, message, images, signal });
      return { raw: typeof raw === 'string' ? raw : raw?.text ?? '', finishReason: raw?.finishReason ?? 'stop' };
    },
  };
}

/**
 * 创建 2.0 链路。返回 null 表示未启用或当前库不允许。
 *
 * @param {object} options
 * @param {object} options.app Obsidian App
 * @param {object} options.settings 插件设置（读写同一个对象）
 * @param {() => object|null} options.getModel 返回带 generate() 的模型适配器
 * @param {(state:object) => void} [options.onState]
 */
function createPipeline2({ app, settings, getModel, onState = null }) {
  if (settings?.pipeline2 !== true) return { enabled: false, reason: '设置中未开启 2.0 链路' };

  const allowed = vaultAllowed(app, settings);
  if (!allowed.ok) return { enabled: false, reason: allowed.reason, scope: allowed.scope };

  if (!getModel || typeof getModel !== 'function') {
    throw new Error('createPipeline2 需要 getModel');
  }

  const pluginDir = `${app.vault.configDir}/plugins/video-margin`;
  const stateDir = `${pluginDir}/pipeline2`;
  const jobStore = obsidianJobStore(app, stateDir);
  const assetStore = obsidianAssetStore(app, ASSET_DIR);
  const notes = obsidianNotes(app);
  const state = new StudySessionState({ throttleMs: 0, onListenerError: null });

  const coordinator = new PipelineCoordinator({
    jobStore,
    assetStore,
    model: modelAdapter(getModel),
    assembler,
    context: contextLib,
    notes,
    evidence: evidenceLib,
    parser: parserLib,
    retry: retryLib,
    prompt: promptLib,
    onState: (snapshot) => {
      // 状态出口只有一个：coordinator 的快照推给 StudySessionState，UI 再订阅它。
      // update() 对未知分组会抛错，这里只写 pipeline 这一组。
      state.update({ pipeline: snapshot.pipeline });
      if (onState) onState(snapshot);
    },
  });

  return {
    enabled: true,
    scope: allowed.scope,
    coordinator,
    state,
    jobStore,
    assetStore,
    notes,
    paths: { stateDir, jobStore: path.posix.join(stateDir, JOB_STORE_FILE), assets: ASSET_DIR },
    /** 插件加载时整理中断状态；不隐式发请求。 */
    resume: () => coordinator.resume(),
    /** 由调用方决定何时排空，避免插件启动即烧 API。 */
    drain: () => coordinator.drain(),
    dispose: () => coordinator.dispose(),
  };
}

module.exports = { createPipeline2, vaultAllowed, obsidianNotes, obsidianJobStore, obsidianAssetStore, JOB_STORE_FILE, ASSET_DIR };
