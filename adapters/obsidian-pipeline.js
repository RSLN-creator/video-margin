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
function createExternalImageRuntime({ settings, getModel, assetStore, onState = null } = {}) {
  const textEnabled = settings?.imageSearchText === true;
  const imageEnabled = settings?.imageSearchByImage === true;
  if (!textEnabled && !imageEnabled) return null;

  const downloader = imageDownloadLib.createImageDownloader({
    limits: settings?.imageDownloadLimits || {},
  });

  // The text-search provider requires a non-empty searchProvider in resolve().
  // When text search is disabled, provide a stub that always reports NOT_CONFIGURED.
  // Do not create an empty generic provider, which would imply a user-supplied endpoint is misconfigured.
  // The stub means the feature is disabled, which requires a different UI message.
  // Keep disabled and misconfigured states distinguishable in the UI.
  const searchProvider = textEnabled
    ? deepseekTextImageSearch.createDeepSeekTextImageSearch({ model: getModel() })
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
      requireImageInput = false,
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
         * 本次请求实际使用的生成参数，由 coordinator 写进 Job 记录。
         *
         * 为什么在这里返回、而不是让 coordinator 自己去读 settings：
         * 拼请求体与报参数必须是同一份解析结果。若两边各算一次，
         * 一旦有人改了请求体（比如给某档 effort 换 max_tokens），
         * 账本里记的仍是旧口径，「这条笔记为什么这样生成」就变成假证据。
         *
         * thinking 归一成契约外的短字符串而非原始对象，便于在任务账本里对照：
         *   'disabled'        未开启思考
         *   `enabled:<effort>` 开启思考，附推理档位
         *   null              两个分支都没走到（settings.effort 为空）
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
          actualUsage: data?.usage ? {
            promptTokens: Number(data.usage.prompt_tokens) || null,
            completionTokens: Number(data.usage.completion_tokens) || null,
            totalTokens: Number(data.usage.total_tokens) || null,
            promptCacheHitTokens: Number(data.usage.prompt_tokens_details?.prompt_cache_hit_tokens
              ?? data.usage.prompt_tokens_details?.cached_tokens) || 0,
            promptCacheMissTokens: Number(data.usage.prompt_tokens_details?.prompt_cache_miss_tokens) || 0,
            reasoningTokens: Number(data.usage.completion_tokens_details?.reasoning_tokens) || 0,
          } : null,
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

/** 给错误带上契约里的错误种类，让 retry/classify 能正确分流。 */
function errorWithKind(message, kind) {
  const error = new Error(message);
  // 必须用契约里的枚举值（小写），不是字面量 'AUTH'：
  // outcomeFor 用全等比较 ERROR_KIND.AUTH，大小写不一致就会掉进"不可重试失败"。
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
     * @param {Buffer} input.buffer 已落盘的音频字节
     * @param {{startMs:number,endMs:number}} input.range 音频覆盖的播放区间
     * @returns {Promise<{text:string,startMs:number,endMs:number}>}
     */
    transcribe: async ({ buffer, range, signal }) => {
      const model = getModel();
      if (!model || typeof model.asr !== 'function') {
        const error = new Error('语音转写不可用：模型适配器没有 asr 能力');
        error.skipped = true;
        throw error;
      }
      // 没密钥不是"转写失败"，是"还没配"。两者在界面上的提示完全不同：
      // 前者要用户去设置里填密钥，后者要用户等网络。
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

/** Obsidian 侧按库内路径读二进制，供转写使用。 */
function obsidianReadBytes(app) {
  return async (vaultPath) => {
    const file = app.vault.getAbstractFileByPath(vaultPath);
    if (!file) return null;
    const buffer = await app.vault.readBinary(file);
    return Buffer.from(buffer);
  };
}

/* ------------------------------------------------------------------ */
/* 平台图像能力（Obsidian canvas）                                     */
/* ------------------------------------------------------------------ */

/**
 * 把一个 ImageBitmap / HTMLImageElement 画到离屏 canvas。
 *
 * 为什么用 `createImageBitmap` 优先：它能在后台线程解码，不阻塞主线程——
 * 跟随流程里每次要处理 1–2 帧，用 `<img>` 解码会让 UI 卡顿可见。
 * 不支持时退回 Blob + Image，两种都能拿到可绘制源。
 *
 * @param {Buffer} buffer 图片字节
 * @param {string|null} mime 真实 MIME（魔数嗅探得到的，不信声明）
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
 * 版面分析用解码器：解成指定栅格尺寸的 RGBA。
 *
 * 缩放交给 canvas 的 `drawImage` 一次完成（自带双线性/双三次），
 * 比先解整图再在 JS 里降采样快一个量级。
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
      // 必须复制：ImageData.data 是池化视图，异步使用前可能被覆盖
      return new Uint8ClampedArray(data);
    } finally {
      drawable.close();
    }
  };
}

/**
 * 解码 + 裁剪器：一次拿到原图尺寸，直接裁出子矩形。
 *
 * 为什么不复用 canvasFrameDecoder 再在 JS 里切：JPEG/WebP 的解码只有 canvas
 * 能做，而裁剪坐标是**原图**像素，必须先知道原始尺寸才能夹取。
 * 一次 drawImage 到目标尺寸即得到裁剪结果，也顺带做了缩放。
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
 * 编码器：RGBA → PNG 字节。
 *
 * 用 PNG 而不是 JPEG：裁剪图要保留细笔划（公式、公式下标、线稿），
 * JPEG 在文字边缘的振铃会随二次压缩放大。体积代价由 AssetStore 的
 * 配额统一管理，不在编码层做有损妥协。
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
 * 创建 2.0 链路。返回 null 表示未启用或当前库不允许。
 *
 * @param {object} options
 * @param {object} options.app Obsidian App
 * @param {object} options.settings 插件设置（读写同一个对象）
 * @param {() => object|null} options.getModel 返回带 generate() 的模型适配器
 * @param {(state:object) => void} [options.onState]
 * @param {() => string} [options.getPreferences]
 *   用户写作偏好来源。缺省等价于"用户没有设置偏好"（请求里没有偏好段落），
 *   不会退回读 settings.prompt——理由见下方注入处的注释。
 */
function createPipeline2({ app, settings, getModel, onState = null, getPreferences = null }) {
  // 这个分支是 F-06 收口的后果：设置页不再有"启用链路"的开关，所以
  // settings.pipeline2 为假只可能来自两种情况——旧 data.json 还没走过 setupPipeline2
  // 的迁移，或调用方漏了那一步。两种都是**配置没就绪**，不是"用户关掉了功能"。
  // 文案必须这样说，否则用户会去设置里找那个已经被删掉的开关。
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

  /** 证据只存路径；发给模型前才按路径读成 data URL。 */
  const readImageAsDataUrl = async (vaultPath) => {
    const file = app.vault.getAbstractFileByPath(vaultPath);
    if (!file) throw new Error(`截图不存在：${vaultPath}`);
    const buffer = await app.vault.readBinary(file);
    const ext = String(file.extension || 'png').toLowerCase();
    const mime = ext === 'jpg' || ext === 'jpeg' ? 'image/jpeg' : `image/${ext}`;
    return `data:${mime};base64,${Buffer.from(buffer).toString('base64')}`;
  };

  // 课程覆盖索引：判"这段课程是否已经写过"，与任务幂等是两件事
  const coverage = obsidianCoverageStore(app, stateDir);
  const transcriptStore = obsidianCourseTranscriptStore(app, stateDir);
  const semanticTimelineStore = obsidianCourseSemanticTimelineStore(app, stateDir);

  // 联网搜图（Q3）：未启用时返回 null，桥走"只裁视频图"分支。
  // 必须在视觉桥之前创建：桥要把它作为外部补充来源注入。
  const externalImages = createExternalImageRuntime({ settings, getModel, assetStore, onState: null });

  const coordinator = new PipelineCoordinator({
    jobStore,
    assetStore,
    coverage,
    transcriptStore,
    semanticTimelineStore,
    // 语音转写：字幕缺失时的正式证据来源，不再是"暂不支持"。
    transcriber: speechAdapter(getModel, obsidianReadBytes(app)),
    // 音频落盘用同一份编解码实现，避免与新契约漂移
    audio: audioEvidence,
    // 公式补全的确定性兜底：提示词挡不住时按证据核对微分元
    guardFormula: (draft, bundle) => {
      const check = formulaGuard.checkDifferentialEvidence(draft, bundle);
      if (check.ok) return { draft, softened: false };
      return formulaGuard.softenUnsupportedDifferentials(draft, { missing: check.missing });
    },
    // 数字兜底：提示词挡不住"两年×三套=6 道"这类推算，按证据核对年份与计数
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
     * 用户写作偏好来源（F-02）。
     *
     * 为什么偏好必须由装配层取、coordinator 只收函数：
     *   application/ 不许 require('obsidian')，也不该知道 settings 的形状。
     *   上一版 coordinator 干脆不传，于是生产请求里的偏好段恒为空——
     *   用户改完设置、重新跟随，输出一模一样，且没有任何提示说明为什么。
     *
     * 为什么是函数而不是构造时的字符串快照：
     *   用户改完偏好保存、重新跟随，这一段就该用新偏好。
     *   构造时取一份会让"必须重启插件才生效"变成一个没人预期的行为。
     *
     * 空偏好与"偏好等于出厂默认"必须分开：
     *   settings.prompt 出厂时是一整段内置提示词。把出厂默认当成"用户偏好"
     *   注入，会让每条笔记都多出几百字，而它复述的正是默认写法。
     *   这条判断需要 DEFAULT_PROMPT 这个常量，它归 main.js 所有，
     *   所以由 main.js 通过 getPreferences 显式传入。
     *
     * 缺省时返回空串，而不是把 settings.prompt 原样当偏好：
     *   "没有偏好来源"就该等于"没有偏好"。退回读 settings.prompt 的话，
     *   任何漏传 getPreferences 的调用方都会静默把整段出厂默认
     *   当成用户偏好注入——又是一个"少传一个 key,行为悄悄变了"的接缝。
     */
    getPreferences: typeof getPreferences === 'function' ? getPreferences : (() => ''),
    // 输出语言与写作偏好分离，每段生成读取当前明确配置。
    getOutputLanguage: () => settings?.outputLanguage ?? 'zh-CN',
    // 上下文策略同样每次现读：改完设置重新跟随就生效，不需要重载插件。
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
    // 引用白名单：模型正文里任何无法证明合法的 ![[...]] 都会被移除。
    // 这是"AI 不得自行决定磁盘路径"（规范 §5.2）在提交路径上的执行点。
    embedSanitizer,
    assetPrefix: ASSET_DIR,
    // 视觉素材（Q2/Q4）：默认停用（settings.visualAssets）。
    // 开启后版面提取与裁剪都在这里注入的平台能力上跑：
    //   - decodeFrame：解一帧成 RGBA 栅格（版面分析用）
    //   - decodeCrop ：解一帧并裁出子矩形（一次完成，能解 JPEG/WebP）
    //   - encodeImage：把裁剪结果编码成 PNG
    // 三者都来自 Obsidian 的 canvas，缺了也能装配——那时提取器会明确报
    // NO_DECODER，而不是让"视觉功能开着却没效果"变成无从排查的状态。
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
    // 外部图片协调器本身也挂在 coordinator 上，供诊断与后续直接调用
    externalImages,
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
    semanticTimelineStore,
    paths: {
      stateDir,
      jobStore: path.posix.join(stateDir, JOB_STORE_FILE),
      coverage: path.posix.join(stateDir, COVERAGE_FILE),
      transcripts: path.posix.join(stateDir, COURSE_TRANSCRIPT_DIR),
      semanticTimeline: path.posix.join(stateDir, COURSE_SEMANTIC_TIMELINE_DIR),
      assets: ASSET_DIR,
    },
    /** 插件加载时整理中断状态；不隐式发请求。 */
    resume: () => coordinator.resume(),
    /** 由调用方决定何时排空，避免插件启动即烧 API。 */
    drain: () => coordinator.drain(),
    dispose: () => coordinator.dispose(),
  };
}

module.exports = {
  createPipeline2,
  createVisualBridge,
  createExternalImageRuntime,
  vaultAllowed,
  obsidianNotes,
  obsidianJobStore,
  obsidianAssetStore,
  obsidianCourseTranscriptStore,
  courseTranscriptArchivePath,
  obsidianCourseSemanticTimelineStore,
  courseSemanticTimelinePath,
  speechAdapter,
  obsidianReadBytes,
  JOB_STORE_FILE,
  ASSET_DIR,
};
