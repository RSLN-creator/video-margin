'use strict';

/**
 * Assemble the 2.0 pipeline against Obsidian's real storage and model services.
 *
 * This is the only composition layer between main.js and PipelineCoordinator.
 * main.js creates it, resumes/drains it during onload, and disposes it during
 * onunload. Evidence capture, note persistence, and model requests stay outside
 * main.js and remain owned by their respective modules.
 *
 * Data flow:
 *   coordinator.ingest(segment) -> queued job
 *   coordinator.drain() -> generation -> validation -> commit
 *
 * Invariants:
 * - settings.pipeline2 is an internal assembly flag, not a user-facing toggle.
 *   When false, report that setup is incomplete; do not tell users to enable a
 *   setting that no longer exists.
 * - Write only to vaults allowed by settings.pipeline2VaultScope. Real vaults
 *   require explicit authorization; isolated test vaults may be enabled by pipeline2.
 * - Keep all Obsidian API calls in this adapter so lower layers remain host-independent.
 * - Read model credentials through the plugin's SecretStorage integration; never
 *   persist or log credentials here.
 */

const path = require('node:path');

const { PipelineCoordinator } = require('../application/pipeline-coordinator');
const { StudySessionState } = require('../application/study-session-state');
const { JobStore } = require('../infrastructure/job-store');
const { AssetStore } = require('../infrastructure/asset-store');
const { createCoverageStore } = require('../infrastructure/coverage-store');
const { createCourseTranscriptStore } = require('../infrastructure/course-transcript-store');
const { createCourseSemanticTimelineStore } = require('../infrastructure/course-semantic-timeline-store');
const assembler = require('../note/markdown-assembler');
const contextLib = require('../domain/course-context');
const audioEvidence = require('../domain/audio-evidence');
const {
  finalizeCourseAssets,
  collectReferencedAssetPaths,
  mergeManagedSection,
  stripManagedSection,
  attachmentNotePath,
  INDEX_START,
  INDEX_END,
} = require('../application/course-asset-retention');
const evidenceLib = require('../ai/evidence-builder');
const parserLib = require('../ai/response-parser');
const formulaGuard = require('../ai/formula-guard');
const numberGuard = require('../domain/number-guard');
const retryLib = require('../ai/retry-policy');
const promptLib = require('../ai/prompts/follow-note');
const embedSanitizer = require('../note/embed-sanitizer');
const visualEmbedder = require('../note/visual-embedder');
const visualCoordinatorLib = require('../application/visual-asset-coordinator');
const visualPlanner = require('../ai/visual-region-planner');
const visualCompleteness = require('../ai/visual-completeness');
const visualSemanticSelectorLib = require('../ai/visual-semantic-selector');
const { VisualPipelineBridge } = require('../application/visual-pipeline-bridge');
const externalImageLib = require('../application/external-image-coordinator');
const imageNecessityLib = require('../domain/image-necessity');
const imageDownloadLib = require('../adapters/image-download');
const imageSearchProviderLib = require('../adapters/image-search-provider');
const deepseekImageSearch = require('../adapters/deepseek-image-search');
const deepseekTextImageSearch = require('../adapters/deepseek-text-image-search');
const wikimediaImageSearch = require('../adapters/wikimedia-image-search');
const externalImageJudge = require('../adapters/external-image-judge');
const frameLayoutLib = require('../adapters/frame-layout');
const frameCropperLib = require('../adapters/frame-cropper');
const { courseAssetKey } = require('../domain/asset-key');
const { resolveModelRequestConfig } = require('../ai/model-request-config');
const { findModelMetadata, estimateInputTokens } = require('../ai/model-capabilities');
const { ERROR_KIND } = require('../contracts');
const { createHash } = require('node:crypto');

const JOB_STORE_FILE = 'job-store.json';
const COVERAGE_FILE = 'coverage.json';
const COURSE_TRANSCRIPT_DIR = 'course-transcripts';
const COURSE_SEMANTIC_TIMELINE_DIR = 'course-semantic-timeline';
const COURSE_OUTLINES_FILE = 'course-outlines.json';
const ASSET_DIR = 'Video Notes/_assets';

const sha256 = (text) => createHash('sha256').update(String(text ?? '')).digest('hex');

/**
 * Create the visual-asset bridge.
 *
 * The bridge can host two independently enabled sources:
 * 1. Video-frame crops (settings.visualAssets): capture -> layout analysis -> crop.
 * 2. External image search (settings.imageSearchText / imageSearchByImage):
 *    provider search -> safe download.
 *
 * Return null when both sources are disabled. Assemble the bridge when either source
 * is enabled because VisualPipelineBridge.enabled evaluates videoReady || externalReady.
 *
 * Keep this assembly condition aligned with createExternalImageRuntime(): this layer
 * decides whether to construct the bridge, while the bridge selects the active source.
 *
 * Create platform functions here and inject them at runtime; never store functions
 * in settings, which must remain serializable.
 *
 * @param {object} deps
 * @param {object} deps.settings Plugin settings (configuration values only)
 * @param {() => object|null} deps.getModel Model adapter
 * @param {(input:object) => Promise<Uint8ClampedArray>} [deps.decodeFrame] Platform frame decoder
 * @param {(input:object) => Promise<object>} [deps.decodeCrop] Platform decode-and-crop function
 * @param {(input:object) => Promise<Buffer>} [deps.encodeImage] Platform image encoder
 * @param {object|null} [deps.externalImages] External-image coordinator created by createExternalImageRuntime()
 * @returns {VisualPipelineBridge|null}
 */
function createVisualBridge({
  settings, getModel, assetStore, onState = null,
  decodeFrame = null, decodeCrop = null, encodeImage = null,
  externalImages = null,
} = {}) {
  const videoEnabled = settings?.visualAssets === true;
  // External sources use the same switches as createExternalImageRuntime(); either enabled source activates the bridge.
  const externalEnabled = settings?.imageSearchText === true || settings?.imageSearchByImage === true;
  if (!videoEnabled && !externalEnabled) return null;

  /**
   * Create video crop components only when video-frame visuals are enabled.
   *
   * Avoid unconditional construction: crop and layout components hold platform decoders such as canvas and createImageBitmap.
   * They add overhead on hosts that do not provide those capabilities.
   * External-only image search must not report missing video-decoder capabilities.
   * Otherwise users may misdiagnose an image-search failure as a video-capture failure.
   */
  let visualCoordinator = null;
  let layoutExtractor = null;
  let semanticSelector = null;
  // Image content fingerprint: dHash serves deduplication only; without a decoder it is null and dedup
  // falls back to topic plus timestamp.
  const fingerprintBuffer = typeof decodeFrame === 'function'
    ? async ({ buffer, mime }) => {
      const rgba = await decodeFrame({ buffer, mime, gridWidth: 32, gridHeight: 32 });
      return require('../ai/image-fingerprint').dhashFromRgba(rgba, 32, 32);
    }
    : null;
  if (videoEnabled) {
    // Prefer the platform decoder when available (including JPEG/WebP); otherwise use the built-in PNG implementation.
    // If neither path is available, report UNSUPPORTED_FORMAT instead of silently returning the original frame.
    // If neither path is available, report UNSUPPORTED_FORMAT instead of silently returning the original frame.
    const cropper = frameCropperLib.createFrameCropper({ decodeCrop, encode: encodeImage });

    /**
     * Layout extraction uses the platform frame decoder.
     *
     * Return an extractor even when no decoder is available; each invocation reports NO_DECODER.
     * Return an extractor even when no decoder is available; each invocation reports NO_DECODER.
     * This lets the bridge initialize and reports frame-specific failures through diagnostics.
     * This allows the bridge to initialize and reports frame-specific failures through diagnostics.
     */
    layoutExtractor = async ({ buffer, mime }) => {
      const gridWidth = Number(settings?.visualGridWidth ?? frameLayoutLib.DEFAULT_GRID_WIDTH);
      return frameLayoutLib.extractLayout({ buffer, mime, gridWidth, decode: decodeFrame });
    };

    if (settings?.visualSemanticSelection === true) {
      const selectorModel = modelAdapter(getModel);
      semanticSelector = async ({
        frameBuffer, frameMime, target, subtitles, geometryCandidates,
        signal, maxCalls, maxRegions,
      }) => {
        if (!Buffer.isBuffer(frameBuffer) || !frameBuffer.length || !frameMime) {
          throw new Error('语义选框缺少可用的原始帧图片');
        }
        const image = `data:${frameMime};base64,${frameBuffer.toString('base64')}`;
        const usage = { promptTokens: 0, completionTokens: 0, totalTokens: 0 };
        const selected = await visualSemanticSelectorLib.selectSemanticRegions({
          image,
          target,
          subtitles,
          geometryCandidates,
          maxCalls,
          maxRegions,
          callVision: async ({ image: sourceImage, prompt, signal: requestSignal }) => {
            const generated = await selectorModel.generate({
              system: '你是课堂截图的语义区域定位器。严格按用户要求返回 JSON，不解释、不生成 OCR 之外的推测。',
              message: prompt,
              images: [sourceImage],
              signal: requestSignal || signal,
              maxTokensCap: 768,
              disableThinking: true,
              requireImageInput: true,
            });
            const params = generated?.requestParams || {};
            if (params.imageInputSupported === false || params.omittedImageCount > 0
              || params.unavailableImageCount > 0) {
              throw new Error('当前所选模型未实际接收到图片，语义选框已回退');
            }
            const actual = params.actualUsage || {};
            for (const key of ['promptTokens', 'completionTokens', 'totalTokens']) {
              if (Number.isFinite(actual[key]) && actual[key] > 0) usage[key] += actual[key];
            }
            return generated.raw;
          },
        });
        return { ...selected, usage };
      };
    }

    visualCoordinator = new visualCoordinatorLib.VisualAssetCoordinator({
      assetStore,
      planner: visualPlanner,
      completeness: visualCompleteness,
      cropper,
      fingerprinter: fingerprintBuffer,
      semanticSelector,
      onState,
      onError: typeof onState === 'function' ? null : null,
    });
  }

  return new VisualPipelineBridge({
    visualCoordinator,
    embedder: visualEmbedder,
    assetStore,
    onState,
    // The bridge owns the order of layout extraction followed by planning;
    // the coordinator receives plain data through VisualAssetCoordinator.plan({ layouts }).
    layoutExtractor,
    // Respect the configured attempt limit; explain the concept in text when no useful visual is found.
    maxAttemptsPerTopic: Number(settings?.visualMaxAttempts ?? 3),
    // Pass the external-image coordinator into the bridge; omitting it would leave externalReady permanently false.
    // Without this dependency, the bridge cannot invoke the configured external-image path.
    // Keep this runtime wiring covered by integration tests, not only constructor-level unit tests.
    // Cover this runtime wiring with integration tests; direct constructor tests can bypass this dependency seam.
    externalImages,
    imageFingerprint: fingerprintBuffer,
    semanticSelectionEnabled: settings?.visualSemanticSelection === true,
    // Connect the image-need planner so existing video frames can satisfy requests and formula-only derivations can avoid web search.
    // Without the planner, external searches would run directly from every raw model request.
    imageNeedPlanner: require('../ai/image-need-planner'),
    imageNecessity: imageNecessityLib,
    externalImagePolicy: settings?.externalImagePolicy || 'whitelist',
  });
}

/**
 * Create the external-image coordinator for hosted image search.
 *
 * Text search and reverse image search are enabled independently:
 * - Text search uses DeepSeek Search + Fetch and is billed per successful request.
 * - Reverse image search uses the hosted image_search tool and incurs model-token usage.
 *
 * Return null when external image search is disabled.
 *
 * License policy: settings.imageSearchPersonalStudy may allow personal-study use
 * with source attribution and an uncertainty marker. Unknown licenses remain
 * rejected by default.
 */
function createExternalImageRuntime({ settings, getModel, assetStore, onState = null, requestUrl = null } = {}) {
  const textEnabled = settings?.imageSearchText === true;
  const imageEnabled = settings?.imageSearchByImage === true;
  if (!textEnabled && !imageEnabled) return null;

  // Image download: with Obsidian requestUrl this uses the Chromium network stack (including the system
  // proxy), otherwise it falls back to Node's pinned-address transport. In practice Node https ignores
  // the proxy and Commons direct links end in ECONNRESET, which is why external images never downloaded.
  const configuredMaxBytes = Number(settings?.imageDownloadLimits?.maxBytes);
  const maxBytes = Number.isFinite(configuredMaxBytes) && configuredMaxBytes > 0
    ? configuredMaxBytes
    : 8 * 1024 * 1024;
  const fetchImpl = typeof requestUrl === 'function'
    ? async (url, init = {}) => {
      if (init.signal?.aborted) throw new Error('request aborted');
      const timeoutMs = Number(settings?.imageDownloadLimits?.timeoutMs) || 15000;
      let timer = null;
      let onAbort = null;
      const timeout = new Promise((resolve, reject) => {
        timer = setTimeout(() => reject(new Error('image request timeout')), timeoutMs);
        if (init.signal) {
          onAbort = () => reject(new Error('request aborted'));
          init.signal.addEventListener('abort', onAbort, { once: true });
        }
      });
      let response;
      try {
        response = await Promise.race([
          requestUrl({ url, method: init.method || 'GET', headers: init.headers || {}, throw: false }),
          timeout,
        ]);
      } finally {
        if (timer) clearTimeout(timer);
        if (onAbort) init.signal.removeEventListener('abort', onAbort);
      }
      if (init.signal?.aborted) throw new Error('request aborted');
      const buffer = Buffer.from(response.arrayBuffer || new ArrayBuffer(0));
      // requestUrl buffers internally, so the stream limiter downstream cannot
      // protect memory; reject oversized responses at this boundary.
      if (buffer.length > maxBytes) throw new Error(`image exceeds ${maxBytes} bytes`);
      const headerValue = (name) => {
        const key = String(name || '').toLowerCase();
        const headers = response.headers || {};
        const found = Object.keys(headers).find((item) => item.toLowerCase() === key);
        return found ? String(headers[found]) : null;
      };
      return {
        status: response.status,
        headers: { get: headerValue },
        body: (async function* body() { if (buffer.length) yield buffer; })(),
        async arrayBuffer() {
          return buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength);
        },
        cancel: async () => {},
      };
    }
    : null;
  const downloader = imageDownloadLib.createImageDownloader({
    limits: settings?.imageDownloadLimits || {},
    ...(fetchImpl ? { fetchImpl } : {}),
  });

  // Text image search requires a non-empty searchProvider in resolve(). When text
  // search is disabled, provide a stub that always reports NOT_CONFIGURED. Do not
  // use an empty generic provider: that means the user supplied a bad endpoint,
  // while the stub means the feature is off; the UI must distinguish them.
  // External images query Wikimedia Commons first: it provides direct image URLs
  // and per-image licenses, and results match textbook/circuit topics better.
  // DeepSeek web search returned unrelated page images in real samples, so it is
  // only a fallback when Commons has no result.
  const deepseekSearch = textEnabled
    ? deepseekTextImageSearch.createDeepSeekTextImageSearch({ model: getModel() })
    : null;
  const commonsSearch = wikimediaImageSearch.createWikimediaImageSearch({
    requestJson: typeof requestUrl === 'function'
      ? async (url) => {
        const res = await Promise.race([
          requestUrl({ url, method: 'GET', throw: false }),
          new Promise((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error('Commons request timeout')), 15000);
            if (typeof timer.unref === 'function') timer.unref();
          }),
        ]);
        if (!res || res.status !== 200) throw new Error(`HTTP ${res?.status ?? 'unknown'}`);
        return typeof res.json === 'object' && res.json ? res.json : JSON.parse(res.text);
      }
      : null,
  });
  const searchProvider = textEnabled
    ? {
      provider: 'wikimedia+deepseek',
      async search(args) {
        const commons = await commonsSearch.search(args);
        if (commons?.ok && Array.isArray(commons.results) && commons.results.length) return commons;
        const fallback = await deepseekSearch.search(args);
        if (fallback?.ok && Array.isArray(fallback.results) && fallback.results.length) return fallback;
        return {
          ok: false,
          code: 'EMPTY',
          reason: `Commons：${commons?.reason || '没有结果'}；DeepSeek：${fallback?.reason || '没有结果'}`,
        };
      },
    }
    : {
      provider: 'disabled',
      async search() {
        return {
          ok: false,
          code: 'NOT_CONFIGURED',
          reason: '未启用文字搜图（设置里的「联网搜图」未打开），本次不做外部图片补充',
        };
      },
    };

  const imageSearchProvider = imageEnabled
    ? deepseekImageSearch.createDeepSeekImageSearch({ model: getModel() })
    : null;
  const policy = String(settings?.externalImagePolicy || 'whitelist');
  const allowedHosts = policy === 'whitelist'
    ? (Array.isArray(settings?.externalImageWhitelist) ? settings.externalImageWhitelist : [])
    : [];

  return externalImageLib.createExternalImageCoordinator({
    searchProvider,
    imageSearchProvider,
    downloader,
    assetStore,
    personalStudy: settings?.imageSearchPersonalStudy === true,
    allowedHosts,
    probeImageSize: frameLayoutLib.probeImageSize,
    judge: externalImageJudge.createExternalImageJudge({
      model: getModel(),
      modelName: settings?.model || 'deepseek-flash',
    }),
    onState,
  });
}

/**
 * Determine whether the 2.0 pipeline may be enabled for a vault.
 *
 * Real user vaults require explicit settings.pipeline2AllowRealVault authorization.
 * Isolated test vaults may be enabled by settings.pipeline2.
 *
 * This is a hard safety boundary: real vaults are not modified by default.
 */
function vaultAllowed(app, settings) {
  const name = app?.vault?.getName?.() ?? '';
  const realName = String(settings?.pipeline2RealVault || '');
  const isRealVault = Boolean(realName) && name === realName;
  // An empty/mismatched formal-vault marker is not proof that this is a test
  // vault. Keep the historical allow-by-default behavior, but report the real
  // reason so a formal vault with a blank marker never renders as "isolated".
  if (!isRealVault) return { ok: true, scope: 'unmarked' };
  if (settings?.pipeline2AllowRealVault === true) return { ok: true, scope: 'real', explicit: true };
  return { ok: false, scope: 'real', reason: `当前库「${name}」被标记为正式库，未显式授权 2.0 自动写入` };
}

/** Adapt Obsidian vault file operations to the JobStore read/write/backup contract. */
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

/**
 * Wire persistent storage for the course coverage index.
 *
 * Keep coverage in a separate file because its records are append-only and
 * independent of job lifecycle. The index must survive job cleanup; otherwise
 * replaying a course would write the entire lesson again.
 */
function obsidianCoverageStore(app, dir) {
  const adapter = app.vault.adapter;
  const file = path.posix.join(dir, COVERAGE_FILE);
  return createCoverageStore({
    read: async () => (await adapter.exists(file) ? adapter.read(file) : null),
    write: async (text) => { await ensureDir(adapter, dir); await adapter.write(file, text); },
  });
}

/** Create a course transcript archive independent of JobStore and coverage state. */
function courseTranscriptArchivePath(dir, courseId) {
  return path.posix.join(dir, COURSE_TRANSCRIPT_DIR, `${sha256(courseId)}.json`);
}

function obsidianCourseTranscriptStore(app, dir) {
  const adapter = app.vault.adapter;
  return createCourseTranscriptStore({
    read: async (courseId) => {
      const file = courseTranscriptArchivePath(dir, courseId);
      return (await adapter.exists(file)) ? adapter.read(file) : null;
    },
    write: async (courseId, text) => {
      const file = courseTranscriptArchivePath(dir, courseId);
      await ensureDir(adapter, path.posix.dirname(file));
      await adapter.write(file, text);
    },
  });
}

function courseSemanticTimelinePath(dir, courseId) {
  return path.posix.join(dir, COURSE_SEMANTIC_TIMELINE_DIR, `${sha256(courseId)}.json`);
}

/** Persist one outline ledger keyed by video/course identity so restarts reuse the same baseline. */
function obsidianOutlinePersistence(app, dir) {
  const adapter = app.vault.adapter;
  const file = path.posix.join(dir, COURSE_OUTLINES_FILE);
  const readAll = async () => {
    if (!(await adapter.exists(file))) return { version: 1, outlines: {} };
    const parsed = JSON.parse(await adapter.read(file));
    if (!parsed || typeof parsed !== 'object' || !parsed.outlines || typeof parsed.outlines !== 'object') {
      throw new Error('课程大纲索引格式无效，拒绝覆盖原文件');
    }
    return parsed;
  };
  return {
    async load(key) {
      const data = await readAll();
      return data.outlines[key] || null;
    },
    async save(record) {
      const data = await readAll();
      data.outlines[record.key] = record;
      await ensureDir(adapter, dir);
      await adapter.write(file, JSON.stringify(data));
    },
  };
}

/** Create course semantic-timeline storage independent of JobStore and the transcript archive. */
function obsidianCourseSemanticTimelineStore(app, dir) {
  const adapter = app.vault.adapter;
  return createCourseSemanticTimelineStore({
    read: async (courseId) => {
      const file = courseSemanticTimelinePath(dir, courseId);
      return (await adapter.exists(file)) ? adapter.read(file) : null;
    },
    write: async (courseId, text) => {
      const file = courseSemanticTimelinePath(dir, courseId);
      await ensureDir(adapter, path.posix.dirname(file));
      await adapter.write(file, text);
    },
  });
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
    // Read audio through the adapter rather than the vault because attachment folders may contain non-Markdown files.
    readBinary: async (p) => Buffer.from(await adapter.readBinary(p)),
    listDir: (p) => adapter.list(p),
    removePath: (p) => adapter.remove(p),
    removeEmptyDir: async (p) => {
      if (!(await adapter.exists(p))) return false;
      const listing = await adapter.list(p);
      if ((listing?.files?.length || 0) > 0) return false;
      await adapter.rmdir(p, false);
      return true;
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
 * Delete or unwrap a plugin-generated attachment index, never a user-owned note.
 * Returns { removed, stripped }: removed means the file was deleted; stripped keeps user prose.
 */
async function removeManagedAttachmentNote(app, attachmentPath) {
  const existing = app.vault.getAbstractFileByPath(attachmentPath);
  if (!existing) return { removed: false, stripped: false };
  if (existing.extension !== 'md') return { removed: false, stripped: false };
  const previous = await app.vault.read(existing);
  const stripped = stripManagedSection(previous);
  if (!stripped.managed) return { removed: false, stripped: false };
  if (stripped.hasUserContent) {
    await app.vault.modify(existing, stripped.text);
    return { removed: false, stripped: true };
  }
  if (typeof app.vault.delete === 'function') await app.vault.delete(existing);
  else if (typeof app.vault.trash === 'function') await app.vault.trash(existing, false);
  else if (typeof app.vault.adapter?.remove === 'function') await app.vault.adapter.remove(attachmentPath);
  else throw new Error('当前 Vault 不支持删除附件索引');
  return { removed: true, stripped: false };
}

/**
 * Read and write notes through the Obsidian Vault API so the editor and pipeline
 * operate on the same file contents.
 *
 * Commit with compare-before-write: reject the update if disk content no longer
 * matches the pre-generation snapshot. This is the final guard against overwriting
 * concurrent user edits.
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
 * Finish course attachments after a note completes.
 *
 * Reference discovery must include vault-wide resolved links, not just the
 * target note; otherwise cleanup can delete assets used by another note. A
 * missing/unreadable target or a user-owned attachment target fails closed.
 */
async function finalizeObsidianCourseAssets({
  app, assetStore, jobStore, targetPath, courseTitle, policy,
} = {}) {
  const file = app.vault.getAbstractFileByPath(targetPath);
  if (!file || file.extension !== 'md') throw new Error('目标笔记不存在，拒绝清理附件');
  const jobs = await jobStore.all();
  const targetJobs = jobs.filter((job) => job.targetPath === targetPath);
  const courseAssetKeys = [...new Set(targetJobs.map((job) => job.courseAssetKey).filter(Boolean))];
  if (!courseAssetKeys.length) {
    return { policy, removed: [], failed: [], retained: [], attachmentPath: null };
  }
  const markdown = await app.vault.read(file);
  const referenced = collectReferencedAssetPaths({
    markdown,
    markdownPath: targetPath,
    assetDirectory: ASSET_DIR,
    resolvedLinks: app.metadataCache?.resolvedLinks || {},
  });
  return finalizeCourseAssets({
    policy,
    courseAssetKeys,
    targetPath,
    courseTitle: courseTitle || file.basename,
    jobs: targetJobs,
    allJobs: jobs,
    referencedPaths: [...referenced],
    assetStore,
    removeAttachmentNote: (attachmentPath) => removeManagedAttachmentNote(app, attachmentPath),
    upsertAttachmentNote: async (attachmentPath, section) => {
      const existing = app.vault.getAbstractFileByPath(attachmentPath);
      if (existing) {
        if (existing.extension !== 'md') throw new Error('附件索引路径已被非 Markdown 文件占用');
        const previous = await app.vault.read(existing);
        if (!previous.includes(INDEX_START) || !previous.includes(INDEX_END)) {
          throw new Error('附件索引名称已被用户笔记占用，未修改该笔记');
        }
        const updated = mergeManagedSection(previous, section);
        if (updated !== previous) await app.vault.modify(existing, updated);
        return;
      }
      const dir = path.posix.dirname(attachmentPath);
      if (typeof app.vault.create === 'function') {
        await app.vault.create(attachmentPath, mergeManagedSection('', section));
      } else {
        await ensureDir(app.vault.adapter, dir);
        await app.vault.adapter.write(attachmentPath, mergeManagedSection('', section));
      }
    },
  });
}

/**
 * Release one deleted note's generated attachments without touching other notes' links.
 *
 * Pending jobs for the deleted path still protect their recoverable evidence; only
 * committed visuals no longer referenced anywhere, the managed index, and empty dirs go.
 */
async function cleanupDeletedObsidianCourseArtifacts({
  app, assetStore, jobStore, targetPath,
} = {}) {
  if (!targetPath || app.vault.getAbstractFileByPath(targetPath)) {
    return { skipped: true, removed: [], failed: [], retained: [], attachmentPath: null };
  }
  const jobs = typeof jobStore?.all === 'function' ? await jobStore.all() : [];
  const targetJobs = jobs.filter((job) => (job?.targetPath ?? job?.evidence?.targetPath) === targetPath);
  const courseAssetKeys = [...new Set(targetJobs.map((job) => job.courseAssetKey).filter(Boolean))];
  if (!courseAssetKeys.length) {
    return { removed: [], failed: [], retained: [], attachmentPath: null };
  }
  const attachmentPath = attachmentNotePath(targetPath);
  const resolvedLinks = {};
  for (const [source, links] of Object.entries(app.metadataCache?.resolvedLinks || {})) {
    if (source === targetPath || source === attachmentPath) continue;
    resolvedLinks[source] = links;
  }
  const referenced = collectReferencedAssetPaths({
    markdown: '',
    markdownPath: targetPath,
    assetDirectory: ASSET_DIR,
    resolvedLinks,
  });
  return finalizeCourseAssets({
    policy: 'cleanup',
    courseAssetKeys,
    targetPath,
    jobs: [],
    allJobs: jobs,
    referencedPaths: [...referenced],
    assetStore,
    removeAttachmentNote: (candidate) => removeManagedAttachmentNote(app, candidate),
  });
}

/**
 * Adapt coordinator input ({ system, message, images }) into a real DeepSeek
 * chat/completions request.
 *
 * Do not reuse the legacy ModelAdapter.generate(): it accepts the old
 * frames/subtitle/from/at/context/title shape and builds its own prompt. The 2.0
 * prompt is built centrally by ai/prompts/follow-note and has a different contract.
 * Reuse only the legacy adapter's transport methods.
 *
 * @param {() => object} getModel Returns the legacy ModelAdapter exposing post/key/name
 */
function modelAdapter(getModel, readImageAsDataUrl = null) {
  return {
    get name() {
      return getModel()?.name || 'deepseek';
    },
    generate: async ({
      system, message, images = [], signal, maxTokensCap = null, disableThinking = false,
      requireImageInput = false, cacheKey = null,
    }) => {
      const model = getModel();
      if (!model) throw errorWithKind('模型未就绪', ERROR_KIND.BAD_REQUEST);
      // Missing credentials are an authentication failure, not a malformed request;
      // report auth so the user is directed to configure the API key.
      if (typeof model.key === 'function' && !model.key()) {
        throw errorWithKind('未配置 API Key：设置 → Video Margin → 密钥', ERROR_KIND.AUTH);
      }

      const settings = model.plugin?.settings ?? {};
      const modelId = settings.model || 'deepseek-flash';
      const modelMetadata = findModelMetadata(settings.modelCatalogCache?.models, modelId);
      const inputModalitiesKnown = Array.isArray(modelMetadata?.inputModalities);
      const imageInputSupported = inputModalitiesKnown
        ? modelMetadata.inputModalities.includes('image')
        : null;
      const content = [{ type: 'text', text: message }];
      const imageDetail = settings.detail || 'high';
      let omittedImageCount = 0;
      let unavailableImageCount = 0;
      if (imageInputSupported === false) {
        // Do not send images to text-only models; record that the model did not receive visual evidence.
        omittedImageCount = images.length;
      } else {
        for (const image of images) {
          // The coordinator provides an evidence path; the model request needs a data URL.
          // Skip an unreadable frame without failing the segment; subtitle evidence remains usable.
          const url = typeof image === 'string' && image.startsWith('data:')
            ? image
            : (readImageAsDataUrl ? await readImageAsDataUrl(image).catch(() => null) : null);
          if (url) content.push({ type: 'image_url', image_url: { url, detail: imageDetail } });
          else unavailableImageCount += 1;
        }
      }

      // Semantic region selection must never proceed on a text-only approximation:
      // otherwise a text response could be mistaken for visual coordinates.
      if (requireImageInput && (images.length === 0 || omittedImageCount > 0
        || unavailableImageCount > 0 || !content.some((part) => part.type === 'image_url'))) {
        throw errorWithKind(
          '当前模型未实际接收到原始图片；已取消语义选框并回退几何方案',
          ERROR_KIND.BAD_REQUEST,
        );
      }

      // Output budgets are defined in ai/model-request-config rather than duplicated here.
      // Historical budget measurements and rationale are documented with that shared configuration.
      // High reasoning effort consumes the same output budget and can leave insufficient room for note content.
      // Even with reasoning disabled, a segment with many subtitle cues plus JSON overhead can exceed a small budget.
      // This was reproduced in a real run with effort=none and a truncated/blocked response.
      // Preserve truncation detection and BLOCKED handling; a larger budget does not eliminate truncation risk.
      const requestConfig = resolveModelRequestConfig({ task: 'follow', settings, modelMetadata });
      if (maxTokensCap !== null && (!Number.isSafeInteger(maxTokensCap) || maxTokensCap <= 0)) {
        throw errorWithKind('maxTokensCap 必须是正安全整数', ERROR_KIND.BAD_REQUEST);
      }
      const effectiveMaxTokens = maxTokensCap === null
        ? requestConfig.maxTokens
        : Math.min(requestConfig.maxTokens, maxTokensCap);
      const estimate = estimateInputTokens({
        text: `${system || ''}\n${message || ''}`,
        imageCount: content.filter((part) => part.type === 'image_url').length,
      });
      const budgetGuidance = [];
      if (requestConfig.inputBudgetTokens !== null && Number.isFinite(requestConfig.inputBudgetTokens)) {
        budgetGuidance.push(
          `本次输入预算约 ${requestConfig.inputBudgetTokens} tokens，当前输入估算约 ${estimate.estimatedTotalTokens} tokens（启发式估算，不是官方 tokenizer）；输出 max_tokens 硬上限为 ${effectiveMaxTokens}。请根据材料难度与用户目标自行决定实际输出长度，不要为了用满预算而扩写，也不要静默省略证据、推理步骤或知识联系。`,
        );
      } else {
        budgetGuidance.push(
          `当前未取得所选模型的官方上下文元数据；本次使用保守回退 max_tokens=${effectiveMaxTokens}，不要据此推断模型实际上下文窗口。`,
        );
      }
      if (omittedImageCount > 0) {
        budgetGuidance.push(
          `当前模型官方声明不接受图片输入。本段有 ${omittedImageCount} 张截图未发送；你没有看到这些画面，不得依据截图推断板书、公式、图表或题目内容，只能使用实际收到的文字证据。`,
        );
      }
      if (unavailableImageCount > 0) {
        budgetGuidance.push(
          `另有 ${unavailableImageCount} 张截图文件未能读取并发送；你没有看到这些画面，不能对其中的板书、符号、图表或题目内容作视觉判断。`,
        );
      }
      const budgetDirective = `本轮运行时预算与能力提示：${budgetGuidance.join(' ')}`;
      const finalEstimate = estimateInputTokens({
        text: `${system || ''}\n${message || ''}\n${budgetDirective}`,
        imageCount: content.filter((part) => part.type === 'image_url').length,
      });
      if (Number.isFinite(requestConfig.inputBudgetTokens)
        && finalEstimate.estimatedTotalTokens > requestConfig.inputBudgetTokens) {
        throw errorWithKind(
          `加入请求说明后的输入估算约 ${finalEstimate.estimatedTotalTokens} tokens，超过输入预算 ${requestConfig.inputBudgetTokens}。未自动删除证据；请调整预算或输入内容后重试。`,
          ERROR_KIND.BAD_REQUEST,
        );
      }
      content.push({ type: 'text', text: budgetDirective });
      if (!disableThinking && Array.isArray(modelMetadata?.supportedEffortLevels)
        && settings.effort && settings.effort !== 'none'
        && !modelMetadata.supportedEffortLevels.includes(settings.effort)) {
        throw errorWithKind(
          `当前模型不支持 reasoning_effort=${settings.effort}；官方支持档位为 ${modelMetadata.supportedEffortLevels.join(', ')}。请在设置中选择受支持的档位。`,
          ERROR_KIND.BAD_REQUEST,
        );
      }
      const body = {
        model: modelId,
        messages: [
          { role: 'system', content: system || '' },
          { role: 'user', content },
        ],
        max_tokens: effectiveMaxTokens,
        stream: false,
      };
      // Stable cache identity: all segments of one course send the same user value so gateways with
      // cache affinity or prefix caching route the requests onto the same context.
      if (cacheKey) body.user = String(cacheKey).slice(0, 64);
      if (disableThinking || settings.effort === 'none') {
        body.thinking = { type: 'disabled' };
        body.temperature = disableThinking ? 0.1 : 0.3;
      } else if (settings.effort) {
        body.thinking = { type: 'enabled' };
        body.reasoning_effort = settings.effort;
      }

      const data = await model.post('/chat/completions', body, 90000, signal);
      const choice = data?.choices?.[0];
      return {
        raw: choice?.message?.content ?? '',
        finishReason: choice?.finish_reason ?? 'stop',
        /**
         * Return the generation parameters actually used by this request for the coordinator
         * to record in the Job ledger.
         *
         * Resolve the request body and the ledger metadata from one shared configuration.
         * If each layer resolves settings independently, a later request change can leave
         * the Job describing parameters that were never sent.
         *
         * Store thinking as a concise contract value rather than the raw provider object:
         * - 'disabled' means reasoning is off.
         * - `enabled:<effort>` means reasoning is enabled with the selected effort.
         * - null means no thinking mode was selected because settings.effort is empty.
         */
        requestParams: {
          model: body.model,
          maxTokens: body.max_tokens,
          outputBudgetTokens: body.max_tokens,
          preferredOutputTokens: Math.min(requestConfig.preferredOutputTokens || body.max_tokens, body.max_tokens),
          omittedImageCount,
          unavailableImageCount,
          imageInputSupported,
          inputBudgetTokens: requestConfig.inputBudgetTokens,
          inputBudgetPercent: requestConfig.inputBudgetPercent,
          outputBudgetPercent: requestConfig.outputBudgetPercent,
          modelCatalogFetchedAt: settings.modelCatalogCache?.fetchedAt || null,
          modelContextWindow: requestConfig.modelContextWindow,
          modelBudgetSource: requestConfig.modelBudgetSource,
          providerOutputLimit: modelMetadata?.maxOutputTokens ?? null,
          providerInputModalities: modelMetadata?.inputModalities ?? null,
          estimatedInputTokens: finalEstimate.estimatedTotalTokens,
          inputEstimateMethod: finalEstimate.method,
          actualUsage: data?.usage ? (() => {
            const details = data.usage.prompt_tokens_details || {};
            const hitRaw = details.prompt_cache_hit_tokens
              ?? details.cached_tokens
              ?? data.usage.prompt_cache_hit_tokens;
            const missRaw = details.prompt_cache_miss_tokens
              ?? data.usage.prompt_cache_miss_tokens;
            return {
              promptTokens: Number(data.usage.prompt_tokens) || null,
              completionTokens: Number(data.usage.completion_tokens) || null,
              totalTokens: Number(data.usage.total_tokens) || null,
              promptCacheHitTokens: Number.isFinite(Number(hitRaw)) ? Number(hitRaw) : 0,
              // Keep null when the provider omits the field so pricing can derive
              // misses from prompt tokens instead of trusting a fabricated zero.
              promptCacheMissTokens: missRaw == null || !Number.isFinite(Number(missRaw)) ? null : Number(missRaw),
              reasoningTokens: Number(data.usage.completion_tokens_details?.reasoning_tokens) || 0,
            };
          })() : null,
          thinking: body.thinking
            ? (body.thinking.type === 'enabled' ? `enabled:${body.reasoning_effort ?? ''}` : 'disabled')
            : null,
          // Record image detail only when this request actually sends an image; otherwise keep it null.
          imageDetail: content.some((part) => part.type === 'image_url') ? imageDetail : null,
        },
      };
    },
  };
}

/** Attach the contract-defined error kind so retry/classify can route the failure correctly. */
function errorWithKind(message, kind) {
  const error = new Error(message);
  // Use the lowercase contract enum value, not a literal such as 'AUTH':
  // outcomeFor compares against ERROR_KIND.AUTH exactly; case mismatches become non-retryable failures.
  error.kind = kind;
  return error;
}

/**
 * Adapt persisted audio evidence for DeepSeek ASR.
 *
 * Do not reuse the legacy follow.collectEvidence path. It combines audio retrieval,
 * WAV assembly, request execution, and prompt construction in the generation flow.
 * Its output is a prompt string, while 2.0 requires timestamped transcript evidence
 * in the bundle. Reuse only the ModelAdapter transport methods (post/asr).
 *
 * Contract:
 * - Derive transcript timestamps from the actual audio coverage; do not guess word-level timing.
 * - Return skipped when no API key is configured; missing configuration is not an ASR failure.
 * - Return failures to the coordinator for explicit fallback and user-facing reporting.
 */
function speechAdapter(getModel, readBytes) {
  return {
    /**
     * @param {object} input
     * @param {Buffer} input.buffer Persisted audio bytes
     * @param {{startMs:number,endMs:number}} input.range Playback interval covered by the audio
     * @returns {Promise<{text:string,startMs:number,endMs:number}>}
     */
    transcribe: async ({ buffer, range, signal }) => {
      const model = getModel();
      if (!model || typeof model.asr !== 'function') {
        const error = new Error('语音转写不可用：模型适配器没有 asr 能力');
        error.skipped = true;
        throw error;
      }
      // Missing credentials mean ASR is not configured, not that transcription failed.
      // Direct the user to configure the key for the first case and check connectivity for the second.
      if (typeof model.key === 'function' && !model.key()) {
        const error = new Error('未配置 API Key，无法做语音转写');
        error.skipped = true;
        error.kind = ERROR_KIND.AUTH;
        throw error;
      }
      const blob = new Blob([buffer], { type: 'audio/wav' });
      const text = await model.asr(blob, signal);
      return {
        text: String(text ?? '').trim(),
        startMs: Math.max(0, Math.round(Number(range?.startMs) || 0)),
        endMs: Math.max(0, Math.round(Number(range?.endMs) || 0)),
      };
    },
    readBytes,
  };
}

/**
 * Read binary data from a vault-relative path for transcription.
 */
function obsidianReadBytes(app) {
  return async (vaultPath) => {
    const file = app.vault.getAbstractFileByPath(vaultPath);
    if (!file) return null;
    const buffer = await app.vault.readBinary(file);
    return Buffer.from(buffer);
  };
}

/* ------------------------------------------------------------------ */
/* Platform image capabilities (Obsidian canvas) */
/* ------------------------------------------------------------------ */

/**
 * Draw an ImageBitmap or HTMLImageElement onto an offscreen canvas.
 *
 * Prefer createImageBitmap because decoding can occur off the main thread and avoid
 * blocking the UI. Follow processes one or two frames per segment; decoding through
 * an img element can visibly stall playback. Fall back to Blob + Image when
 * createImageBitmap is unavailable.
 *
 * @param {Buffer} buffer Image bytes
 * @param {string|null} mime Detected MIME type; do not trust the declared value
 */
async function toDrawable(buffer, mime) {
  const blob = new Blob([buffer], { type: mime || 'image/png' });
  if (typeof createImageBitmap === 'function') {
    return { source: await createImageBitmap(blob), close: () => {} };
  }
  const url = URL.createObjectURL(blob);
  try {
    const image = await new Promise((resolve, reject) => {
      const element = new Image();
      element.onload = () => resolve(element);
      element.onerror = () => reject(new Error('图片解码失败（浏览器 Image 无法解析该字节）'));
      element.src = url;
    });
    return { source: image, close: () => URL.revokeObjectURL(url) };
  } catch (error) {
    URL.revokeObjectURL(url);
    throw error;
  }
}

function makeCanvas(width, height) {
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(width));
  canvas.height = Math.max(1, Math.round(height));
  return canvas;
}

/**
 * Decode an image for layout analysis into an RGBA grid with the requested dimensions.
 *
 * Let canvas drawImage perform scaling in one pass using its native interpolation.
 * This is substantially faster than decoding the full image and downsampling in JavaScript.
 */
function canvasFrameDecoder() {
  return async ({ buffer, mime, gridWidth, gridHeight }) => {
    const drawable = await toDrawable(buffer, mime);
    try {
      const canvas = makeCanvas(gridWidth, gridHeight);
      const ctx = canvas.getContext('2d', { willReadFrequently: true });
      if (!ctx) throw new Error('无法获取 2D 上下文');
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(drawable.source, 0, 0, canvas.width, canvas.height);
      const data = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
      // Copy ImageData.data because it is a pooled view that may be overwritten before asynchronous use.
      return new Uint8ClampedArray(data);
    } finally {
      drawable.close();
    }
  };
}

/**
 * Decode and crop in one pass after reading the original frame dimensions.
 *
 * Use the canvas crop path rather than decoding through canvasFrameDecoder and slicing
 * in JavaScript. Canvas is required for JPEG/WebP decoding, and crop coordinates are
 * expressed in original-image pixels. A single drawImage call produces the crop at
 * its target dimensions and performs scaling.
 */
function canvasCropDecoder() {
  return async ({ buffer, mime, rect }) => {
    const drawable = await toDrawable(buffer, mime);
    try {
      const source = drawable.source;
      const sourceWidth = source.width || source.naturalWidth || 0;
      const sourceHeight = source.height || source.naturalHeight || 0;
      if (!sourceWidth || !sourceHeight) throw new Error('拿不到原图尺寸');
      const x = Math.max(0, Math.min(sourceWidth - 1, Math.floor(rect.x)));
      const y = Math.max(0, Math.min(sourceHeight - 1, Math.floor(rect.y)));
      const width = Math.max(1, Math.min(sourceWidth - x, Math.round(rect.width)));
      const height = Math.max(1, Math.min(sourceHeight - y, Math.round(rect.height)));

      const canvas = makeCanvas(width, height);
      const ctx = canvas.getContext('2d', { willReadFrequently: true });
      if (!ctx) throw new Error('无法获取 2D 上下文');
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(source, x, y, width, height, 0, 0, width, height);
      const data = ctx.getImageData(0, 0, width, height).data;
      return { width, height, data: new Uint8ClampedArray(data) };
    } finally {
      drawable.close();
    }
  };
}

/**
 * Encode RGBA pixels as PNG bytes.
 *
 * Use PNG to preserve fine strokes such as formulas, subscripts, and line art.
 * JPEG ringing around text edges becomes more visible after another compression pass.
 * AssetStore manages the storage cost; the encoder should not trade away image fidelity.
 */
async function canvasImageEncoder({ width, height, data }) {
  const canvas = makeCanvas(width, height);
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('无法获取 2D 上下文');
  const imageData = ctx.createImageData(width, height);
  imageData.data.set(data);
  ctx.putImageData(imageData, 0, 0);
  const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/png'));
  if (!blob) throw new Error('canvas.toBlob 没有返回数据');
  return Buffer.from(await blob.arrayBuffer());
}

/**
 * Create the 2.0 pipeline. Return null when disabled or disallowed for the current vault.
 *
 * @param {object} options
 * @param {object} options.app Obsidian App
 * @param {object} options.settings Plugin settings object, shared for reads and writes
 * @param {() => object|null} options.getModel Returns the model adapter exposing generate()
 * @param {(state:object) => void} [options.onState]
 * @param {() => string} [options.getPreferences]
 * Missing preference provider means the user has not configured a custom preference.
 * Do not fall back to settings.prompt; the default prompt is not a user preference.
 */
function createPipeline2({ app, settings, getModel, onState = null, getPreferences = null, requestUrl = null }) {
  // The settings page no longer exposes an enable-pipeline toggle. A false
  // settings.pipeline2 therefore means configuration is not ready: either an old
  // data.json has not run the setupPipeline2 migration, or the caller skipped it.
  // Say "not ready", not "disabled", or users will search for a removed setting.
  if (settings?.pipeline2 !== true) {
    return { enabled: false, reason: '链路配置未就绪：settings.pipeline2 未迁移完成' };
  }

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

  /** Store evidence paths only; read and convert the bytes to data URLs immediately before the model request. */
  const readImageAsDataUrl = async (vaultPath) => {
    const file = app.vault.getAbstractFileByPath(vaultPath);
    if (!file) throw new Error(`截图不存在：${vaultPath}`);
    const buffer = await app.vault.readBinary(file);
    const ext = String(file.extension || 'png').toLowerCase();
    const mime = ext === 'jpg' || ext === 'jpeg' ? 'image/jpeg' : `image/${ext}`;
    return `data:${mime};base64,${Buffer.from(buffer).toString('base64')}`;
  };

  // The course coverage index records whether this content has already been written; this differs from per-job idempotency.
  const coverage = obsidianCoverageStore(app, stateDir);
  const transcriptStore = obsidianCourseTranscriptStore(app, stateDir);
  const semanticTimelineStore = obsidianCourseSemanticTimelineStore(app, stateDir);

  // External image search is optional; null means the bridge uses video crops only.
  // Create it before the visual bridge so it can be injected as an external source.
  const externalImages = createExternalImageRuntime({ settings, getModel, assetStore, onState: null, requestUrl });

  const coordinator = new PipelineCoordinator({
    jobStore,
    assetStore,
    coverage,
    transcriptStore,
    semanticTimelineStore,
    outlinePersistence: obsidianOutlinePersistence(app, stateDir),
    // ASR is the supported evidence source when subtitles are missing.
    transcriber: speechAdapter(getModel, obsidianReadBytes(app)),
    // Use the same codec implementation for audio persistence to keep the storage contract consistent.
    audio: audioEvidence,
    // Deterministic formula guard: verify differential terms against evidence when prompt guidance is insufficient.
    guardFormula: (draft, bundle) => {
      const check = formulaGuard.checkDifferentialEvidence(draft, bundle);
      if (check.ok) return { draft, softened: false };
      return formulaGuard.softenUnsupportedDifferentials(draft, { missing: check.missing });
    },
    // Numeric guard: verify dates and counts against evidence when prompt guidance is insufficient.
    guardNumbers: (draft, bundle) => {
      const evidenceText = (bundle?.subtitles ?? []).map((cue) => cue.text).join(' ');
      const result = numberGuard.annotateUnsupportedNumbers(draft, evidenceText);
      return { draft: result.draft, added: result.added };
    },
    model: modelAdapter(getModel, readImageAsDataUrl),
    assembler,
    context: contextLib,
    notes,
    evidence: evidenceLib,
    parser: parserLib,
    retry: retryLib,
    prompt: promptLib,
    /**
     * Provide the user's writing preferences (F-02).
     *
     * Read preferences in the composition layer and inject them into the coordinator.
     * application/ must not require Obsidian or depend on the shape of plugin settings.
     * The provider is a function so each new generation observes saved preference changes
     * without requiring a plugin reload.
     *
     * Keep an empty preference distinct from the built-in default prompt. Treating the
     * default prompt as a user preference would duplicate hundreds of characters in every
     * request. DEFAULT_PROMPT belongs to main.js, which passes getPreferences explicitly.
     *
     * When no preference source is supplied, return an empty string. Do not fall back to
     * settings.prompt: a missing dependency must not silently inject the built-in prompt
     * as a custom user preference.
     */
    getPreferences: typeof getPreferences === 'function' ? getPreferences : (() => ''),
    // Output language is independent of writing preferences and is read from the explicit setting for each segment.
    getOutputLanguage: () => settings?.outputLanguage ?? 'zh-CN',
    // Read context strategy for each segment so saved changes apply without reloading the plugin.
    getContextStrategy: () => settings?.contextStrategy,
    // The same model metadata determines both the request budget and whether full-note context must be compacted.
    // Return only budget values here; context compaction remains owned by application/domain.
    getInputBudgetTokens: () => resolveModelRequestConfig({
      task: 'follow',
      settings,
      modelMetadata: findModelMetadata(
        settings?.modelCatalogCache?.models,
        settings?.model || 'deepseek-flash',
      ),
    }).inputBudgetTokens,
    // Enforce the asset-reference allowlist: remove every model-authored ![[...]] path that cannot be verified.
    // This enforces the rule that AI cannot choose filesystem paths (IMPLEMENTATION_RULES §5.2).
    embedSanitizer,
    assetPrefix: ASSET_DIR,
    // Visual assets are disabled by default through settings.visualAssets.
    // When enabled, layout extraction and cropping use the platform capabilities injected here:
    // decodeFrame decodes a frame into an RGBA grid for layout analysis.
    // decodeCrop decodes and crops a frame in one pass, including JPEG/WebP.
    // encodeImage encodes the cropped result as PNG.
    // These functions use Obsidian canvas. The pipeline can still initialize without them,
    // and the extractor then reports NO_DECODER instead of leaving an enabled visual feature with no explanation.
    visualBridge: createVisualBridge({
      settings,
      getModel,
      assetStore,
      onState: null,
      decodeFrame: canvasFrameDecoder(),
      decodeCrop: canvasCropDecoder(),
      encodeImage: (input) => canvasImageEncoder(input),
      externalImages,
    }),
    // Keep the external-image coordinator on the main coordinator for diagnostics and later direct use.
    externalImages,
    onState: (snapshot) => {
      // Use one state path: coordinator snapshots update StudySessionState, and the UI subscribes to it.
      // update() rejects unknown groups; this callback writes only the pipeline group.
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
    semanticTimelineStore,
    paths: {
      stateDir,
      jobStore: path.posix.join(stateDir, JOB_STORE_FILE),
      coverage: path.posix.join(stateDir, COVERAGE_FILE),
      transcripts: path.posix.join(stateDir, COURSE_TRANSCRIPT_DIR),
      semanticTimeline: path.posix.join(stateDir, COURSE_SEMANTIC_TIMELINE_DIR),
      outlines: path.posix.join(stateDir, COURSE_OUTLINES_FILE),
      assets: ASSET_DIR,
    },
    /** Retain or clean generated course attachments after a note completes. */
    finalizeCourseAssets: (args) => finalizeObsidianCourseAssets({ app, assetStore, jobStore, ...args }),
    /** Release generated residue after the user deletes a course note. */
    cleanupDeletedCourseAssets: (args) => cleanupDeletedObsidianCourseArtifacts({ app, assetStore, jobStore, ...args }),
    /** Recover interrupted state when the plugin loads; do not issue model requests implicitly. */
    resume: () => coordinator.resume(),
    /** Let the caller decide when to drain the queue so plugin startup does not spend API credits. */
    drain: () => coordinator.drain(),
    dispose: () => coordinator.dispose(),
  };
}

module.exports = {
  createPipeline2,
  finalizeObsidianCourseAssets,
  cleanupDeletedObsidianCourseArtifacts,
  removeManagedAttachmentNote,
  createVisualBridge,
  createExternalImageRuntime,
  vaultAllowed,
  obsidianNotes,
  obsidianJobStore,
  obsidianAssetStore,
  obsidianCourseTranscriptStore,
  obsidianOutlinePersistence,
  courseTranscriptArchivePath,
  obsidianCourseSemanticTimelineStore,
  courseSemanticTimelinePath,
  speechAdapter,
  obsidianReadBytes,
  JOB_STORE_FILE,
  ASSET_DIR,
};
