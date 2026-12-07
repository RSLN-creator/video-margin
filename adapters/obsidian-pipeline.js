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
const { createCoverageStore } = require('../infrastructure/coverage-store');
const assembler = require('../note/markdown-assembler');
const contextLib = require('../domain/course-context');
const audioEvidence = require('../domain/audio-evidence');
const evidenceLib = require('../ai/evidence-builder');
const parserLib = require('../ai/response-parser');
const formulaGuard = require('../ai/formula-guard');
const retryLib = require('../ai/retry-policy');
const promptLib = require('../ai/prompts/follow-note');
const embedSanitizer = require('../note/embed-sanitizer');
const visualEmbedder = require('../note/visual-embedder');
const visualCoordinatorLib = require('../application/visual-asset-coordinator');
const visualPlanner = require('../ai/visual-region-planner');
const visualCompleteness = require('../ai/visual-completeness');
const { VisualPipelineBridge } = require('../application/visual-pipeline-bridge');
const externalImageLib = require('../application/external-image-coordinator');
const imageDownloadLib = require('../adapters/image-download');
const imageSearchProviderLib = require('../adapters/image-search-provider');
const deepseekImageSearch = require('../adapters/deepseek-image-search');
const deepseekTextImageSearch = require('../adapters/deepseek-text-image-search');
const { ERROR_KIND } = require('../contracts');
const { createHash } = require('node:crypto');

const JOB_STORE_FILE = 'job-store.json';
const COVERAGE_FILE = 'coverage.json';
const ASSET_DIR = 'Video Notes/_assets';

const sha256 = (text) => createHash('sha256').update(String(text ?? '')).digest('hex');

/**
 * 创建视觉素材桥。
 *
 * 只有**整条能力都就绪**时才返回 bridge，否则返回 null。
 *
 * 为什么坚持"全有或全无"：视觉链路需要两个宿主侧组件——
 * 版面线索提取器（OCR 文本框、图形连通块、播放器 UI 遮挡区）
 * 与 canvas 裁剪器。这两件都还没实现。
 * 若硬接一个缺件版本，`enabled` 会是 true 但每次 materialize 都失败，
 * 于是**每一段笔记都多出一行"待补充图示"**——那比不接更糟，因为它污染正文。
 *
 * 所以这里显式检查两个注入点是否都在，缺一个就返回 null，
 * 让 coordinator 的 enrichVisuals 走"零改动"分支（行为与未引入视觉能力前一致）。
 *
 * @param {object} deps
 * @param {object} deps.settings 插件设置
 * @param {() => object|null} deps.getModel 模型适配器
 * @param {object} deps.assetStore
 * @returns {VisualPipelineBridge|null}
 */
function createVisualBridge({ settings, getModel, assetStore, onState = null } = {}) {
  if (settings?.visualAssets !== true) return null;

  // 两个宿主侧注入点：未提供就整层停用（见上方注释）。
  const layoutExtractor = settings?.visualLayoutExtractor || null;
  const cropper = settings?.visualCropper || null;
  if (typeof layoutExtractor !== 'function' || typeof cropper !== 'function') {
    return null;
  }

  const visualCoordinator = new visualCoordinatorLib.VisualAssetCoordinator({
    assetStore,
    planner: visualPlanner,
    completeness: visualCompleteness,
    cropper,
    onState,
  });

  return new VisualPipelineBridge({
    visualCoordinator,
    embedder: visualEmbedder,
    assetStore,
    onState,
    // 配图尝试上限：一个知识点试 N 次拿不到就转文字讲解（用户明确要求）。
    maxAttemptsPerTopic: Number(settings?.visualMaxAttempts ?? 3),
  });
}

/**
 * 创建外部图片协调器（联网搜图）。
 *
 * 两条检索方式都能接，但**按设置分别启用**：
 *   - 文字搜图（DeepSeek Search+Fetch，按次计费）→ settings.imageSearchText
 *   - 以图搜图（DeepSeek 联网工具 image_search，免费只算 token）→ settings.imageSearchByImage
 *
 * 返回 null 表示未启用，调用方据此不做外部补充。
 *
 * 许可策略：settings.imageSearchPersonalStudy 为 true 时按"个人学习自用"放宽
 * 许可未知的图（强制带来源与待核实标记）；默认 false 保持严格拒绝。
 */
function createExternalImageRuntime({ settings, getModel, assetStore, onState = null } = {}) {
  const textEnabled = settings?.imageSearchText === true;
  const imageEnabled = settings?.imageSearchByImage === true;
  if (!textEnabled && !imageEnabled) return null;

  const downloader = imageDownloadLib.createImageDownloader({
    limits: settings?.imageDownloadLimits || {},
  });

  // 关键词搜图的 provider：resolve() 要求非空 searchProvider。
  // 未启用文字搜图时给一个**永远返回未配置**的占位，
  // 而不是 createSearchProvider({})——后者虽然也报 NOT_CONFIGURED，
  // 但它的语义是"用户把地址填错了"，而这个占位的语义是"功能没开"，
  // 两者在 UI 上该给的提示不同。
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

  return externalImageLib.createExternalImageCoordinator({
    searchProvider,
    imageSearchProvider,
    downloader,
    assetStore,
    personalStudy: settings?.imageSearchPersonalStudy === true,
    onState,
  });
}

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

/**
 * 课程覆盖索引的持久化接线。
 *
 * 独立文件而非塞进 job-store：覆盖记录只增、与任务生命周期无关，
 * 而且要在任务被清理后仍然有效（否则重播会把整门课再写一遍）。
 */
function obsidianCoverageStore(app, dir) {
  const adapter = app.vault.adapter;
  const file = path.posix.join(dir, COVERAGE_FILE);
  return createCoverageStore({
    read: async () => (await adapter.exists(file) ? adapter.read(file) : null),
    write: async (text) => { await ensureDir(adapter, dir); await adapter.write(file, text); },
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
    // 转写要读回音频；走 adapter 而不是 vault，因为附件目录里可能有非 Markdown 文件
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
 * 模型适配：把 coordinator 的 { system, message, images } 变成一次真实的
 * DeepSeek chat/completions 调用。
 *
 * 为什么不复用旧链路的 ModelAdapter.generate：它的入参是旧链路的整包
 * （frames/subtitle/from/at/context/title），并自己拼提示词；
 * 2.0 的提示词由 ai/prompts/follow-note 统一生成，两者入参形状不同。
 * 硬套会把"没配密钥"这类错误推到错误分类上去。这里只借用它的传输能力。
 *
 * @param {() => object} getModel 返回旧链路 ModelAdapter（提供 post/key/name）
 */
function modelAdapter(getModel, readImageAsDataUrl = null) {
  return {
    get name() {
      return getModel()?.name || 'deepseek';
    },
    generate: async ({ system, message, images = [], signal }) => {
      const model = getModel();
      if (!model) throw errorWithKind('模型未就绪', ERROR_KIND.BAD_REQUEST);
      // 没密钥是最常见的第一道坎，必须报成 auth 而不是 bad-request，
      // 否则用户看到的是"请求参数被拒绝"，完全指不到"去填密钥"。
      if (typeof model.key === 'function' && !model.key()) {
        throw errorWithKind('未配置 API Key：设置 → Video Margin → 密钥', ERROR_KIND.AUTH);
      }

      const settings = model.plugin?.settings ?? {};
      const content = [{ type: 'text', text: message }];
      for (const image of images) {
        // coordinator 给的是证据里的 path；模型要的是 data URL。
        // 这里才做一次真实读取——读不到就跳过该帧，不让整段失败：
        // 少了图仍可凭字幕生成，而整段失败会丢掉课堂内容。
        const url = typeof image === 'string' && image.startsWith('data:')
          ? image
          : (readImageAsDataUrl ? await readImageAsDataUrl(image).catch(() => null) : null);
        if (url) content.push({ type: 'image_url', image_url: { url, detail: settings.detail || 'high' } });
      }

      const body = {
        model: settings.model || 'deepseek-flash',
        messages: [
          { role: 'system', content: system || '' },
          { role: 'user', content },
        ],
        // 输出预算是硬上限，不是"期望值"。1200 曾让两类情况都触顶：
        //   1. effort=high 时 reasoning 的 token 也计入，思考一长正文就没空间；
        //   2. 即使关闭思考，一段 12–13 条字幕的课程内容 + JSON 外壳也会超过 1200。
        // 后者在真机复现过（effort=none 仍然 BLOCKED/truncated）。
        // 截断识别与 BLOCKED 保护保留不变——预算给足不等于认为截断不会发生。
        max_tokens: 4000,
        stream: false,
      };
      if (settings.effort === 'none') {
        body.thinking = { type: 'disabled' };
        body.temperature = 0.3;
      } else if (settings.effort) {
        body.thinking = { type: 'enabled' };
        body.reasoning_effort = settings.effort;
      }

      const data = await model.post('/chat/completions', body, 90000, signal);
      const choice = data?.choices?.[0];
      return {
        raw: choice?.message?.content ?? '',
        finishReason: choice?.finish_reason ?? 'stop',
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
 * 语音转写适配：把已落盘的音频交给 DeepSeek ASR。
 *
 * 为什么不复用旧链路 follow.collectEvidence：
 *   那段代码把"取音频 → 拼 WAV → 请求 → 拼提示词"全缠在生成流程里，
 *   它的产物是提示词字符串，不是证据。2.0 要的是"带区间的文本证据进 bundle"，
 *   形状完全不同。这里只借用 ModelAdapter 的请求能力（post/asr）。
 *
 * 关键约定：
 *   - 转写结果的时间区间由**音频实际覆盖范围**决定，不猜词级时间。
 *   - 没配密钥返回 skipped，不返回失败：未配置不是错误，不该让每段都报错。
 *   - 失败不抛给任务状态机，由 coordinator 决定如何降级并如实告知。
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

  const coordinator = new PipelineCoordinator({
    jobStore,
    assetStore,
    coverage,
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
    model: modelAdapter(getModel, readImageAsDataUrl),
    assembler,
    context: contextLib,
    notes,
    evidence: evidenceLib,
    parser: parserLib,
    retry: retryLib,
    prompt: promptLib,
    // 引用白名单：模型正文里任何无法证明合法的 ![[...]] 都会被移除。
    // 这是"AI 不得自行决定磁盘路径"（规范 §5.2）在提交路径上的执行点。
    embedSanitizer,
    assetPrefix: ASSET_DIR,
    // 视觉素材（Q2/Q4）。默认停用，因为它的两个宿主侧提取器尚未实现：
    // 版面线索提取（OCR/连通域/UI 遮挡区）与 canvas 裁剪器。
    // 传一个 cropper 为 null 的协调器会让 enabled=true 却在 materialize 阶段
    // 每段都失败、每段都写"待补充图示"——那比不接更糟。详见
    // docs/q4-visual-integration.md §6.1。
    visualBridge: createVisualBridge({ settings, getModel, assetStore, onState: null }),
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
    paths: { stateDir, jobStore: path.posix.join(stateDir, JOB_STORE_FILE), coverage: path.posix.join(stateDir, COVERAGE_FILE), assets: ASSET_DIR },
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
  speechAdapter,
  obsidianReadBytes,
  JOB_STORE_FILE,
  ASSET_DIR,
};
