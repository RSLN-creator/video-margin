'use strict';

/**
 * Paired blind-evaluation runner.
 *
 * Live model API calls run only when explicitly invoked on the user's local machine; CI tests pure functions and output formats only.
 * By default, use the frozen 3.5.1 baseline and the current candidate prompt module.
 *
 * Example:
 *   DEEPSEEK_API_KEY=... node tools/golden-set-paired-live.cjs --limit 2 --runs 2
 *   node tools/golden-set-paired-live.cjs --samples /private/eval/samples.json --runs 3
 *
 * The `--samples` JSON can be an array or an object shaped as `{ "samples": [...] }`.
 * Each sample must include at least a `key` and `subtitles`/`frames`, and must explicitly declare its provenance.
 * Use `real-course` / `real-media` samples only when you have permission to send them to DeepSeek and authorize reviewers to read them.
 *
 * Write output to the operating system's temporary directory (or `--out-dir`) to avoid accidentally committing real classroom material:
 *   `*.reviewer-*.json`: anonymized review packages that can be shared with individual reviewers.
 *   `*.blind-key.json`: private mapping; do not share until all reviews are complete.
 *   `*.raw.json`: contains baseline/candidate labels and model metadata; only the coordinator may read it.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const { GOLDEN_SAMPLES } = require('../ai/golden-set');
const { buildAll, requestStats } = require('../ai/golden-set-runner');
const { evaluateNote } = require('../ai/note-quality-rubric');
const { parseDraft } = require('../ai/response-parser');
const {
  normalizeModelCatalogResponse,
  findModelMetadata,
  calculateModelBudgets,
  estimateInputTokens,
} = require('../ai/model-capabilities');
const { modelCost } = require('../pricing');
const { createBlindReviewPackets } = require('../ai/evaluation-pairing');

const API_BASE = 'https://api.deepseek.com';
const DEFAULT_MODEL = 'deepseek-flash';
const DEFAULT_BASELINE = 'ai/prompts/follow-note-baseline-3.5.1.js';
const DEFAULT_CANDIDATE = 'ai/prompts/follow-note.js';

function parseArgs(argv) {
  const args = {
    model: DEFAULT_MODEL,
    baselineModule: DEFAULT_BASELINE,
    candidateModule: DEFAULT_CANDIDATE,
    samples: null,
    // No --samples means a 2-sample constructed smoke run by default.
    // A supplied dataset runs in full unless the user explicitly sets --limit.
    limit: null,
    confirmDeepSeekSend: false,
    runs: 1,
    outDir: null,
    reviewers: ['reviewer-1', 'reviewer-2'],
    inputBudgetPercent: 100,
    outputBudgetPercent: 100,
    timeoutMs: 90000,
  };
  const valueOptions = new Set([
    '--model', '--baseline-module', '--candidate-module',
    '--samples', '--limit', '--runs', '--out-dir', '--reviewers',
    '--input-budget-percent', '--output-budget-percent', '--timeout-ms',
  ]);
  for (let i = 0; i < argv.length; i += 1) {
    const option = argv[i];
    if (option === '--confirm-deepseek-send') {
      args.confirmDeepSeekSend = true;
      continue;
    }
    if (!valueOptions.has(option)) throw new Error(`未知参数：${option}`);
    const value = argv[i + 1];
    if (!value || value.startsWith('--')) throw new Error(`${option} 缺少参数值`);
    i += 1;
    if (option === '--model') args.model = value;
    else if (option === '--baseline-module') args.baselineModule = value;
    else if (option === '--candidate-module') args.candidateModule = value;
    else if (option === '--samples') args.samples = value;
    else if (option === '--out-dir') args.outDir = value;
    else if (option === '--reviewers') args.reviewers = value.split(',').map((item) => item.trim()).filter(Boolean);
    else if (option === '--input-budget-percent') args.inputBudgetPercent = Number(value);
    else if (option === '--output-budget-percent') args.outputBudgetPercent = Number(value);
    else if (option === '--timeout-ms') args.timeoutMs = Number(value);
    else if (option === '--limit') {
      args.limit = Number(value);
      if (!Number.isInteger(args.limit) || args.limit < 0) {
        throw new Error('--limit 必须是非负整数；0 表示全部样本');
      }
    } else if (option === '--runs') {
      args.runs = Number(value);
      if (!Number.isInteger(args.runs) || args.runs < 1 || args.runs > 10) {
        throw new Error('--runs 必须是 1–10 的整数');
      }
    }
  }
  if (!args.model.trim()) throw new Error('--model 不能为空');
  for (const [name, value] of [
    ['--input-budget-percent', args.inputBudgetPercent],
    ['--output-budget-percent', args.outputBudgetPercent],
  ]) {
    if (!Number.isInteger(value) || value < 10 || value > 100) {
      throw new Error(`${name} 必须是 10–100 的整数百分比`);
    }
  }
  if (!Number.isInteger(args.timeoutMs) || args.timeoutMs < 5000 || args.timeoutMs > 300000) {
    throw new Error('--timeout-ms 必须是 5000–300000 毫秒');
  }
  if (args.reviewers.length < 2 || new Set(args.reviewers).size !== args.reviewers.length) {
    throw new Error('--reviewers 至少需要两个不同的评审者 ID');
  }
  return args;
}

function selectSamples(samples, args) {
  if (!Array.isArray(samples) || samples.length === 0) throw new Error('没有可运行的样本');
  if (args.limit === null) return args.samples ? samples : samples.slice(0, 2);
  return args.limit === 0 ? samples : samples.slice(0, args.limit);
}

function createPrivateRunDirectory(baseDirectory, {
  timestamp = new Date().toISOString().replace(/[:.]/g, '-'),
  suffix = crypto.randomBytes(4).toString('hex'),
} = {}) {
  const parent = path.resolve(baseDirectory);
  fs.mkdirSync(parent, { recursive: true });
  const directory = path.join(parent, `video-margin-paired-eval-${timestamp}-${suffix}`);
  fs.mkdirSync(directory, { recursive: false, mode: 0o700 });
  if (process.platform !== 'win32') fs.chmodSync(directory, 0o700);
  return directory;
}

function readKey() {
  if (process.env.DEEPSEEK_API_KEY) return process.env.DEEPSEEK_API_KEY.trim();
  const file = path.join(os.homedir(), '.dsh', '.credentials.yaml');
  if (!fs.existsSync(file)) return '';
  const text = fs.readFileSync(file, 'utf8');
  const match = /^\s*DEEPSEEK_API_KEY:\s*(\S+)\s*$/m.exec(text);
  return match ? match[1].trim() : '';
}

async function fetchOfficialModelMetadata({ key, model, timeoutMs = 15000 } = {}) {
  if (typeof key !== 'string' || !key.trim()) throw new Error('读取官方模型能力需要 API Key');
  if (typeof model !== 'string' || !model.trim()) throw new Error('读取官方模型能力需要模型 ID');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error('GET /models 超时')), timeoutMs);
  try {
    const response = await fetch(`${API_BASE}/models`, {
      method: 'GET',
      headers: { Authorization: `Bearer ${key.trim()}` },
      signal: controller.signal,
    });
    const raw = await response.text();
    if (!response.ok) throw new Error(`GET /models HTTP ${response.status}: ${raw.slice(0, 240)}`);
    let payload;
    try { payload = JSON.parse(raw); }
    catch { throw new Error('DeepSeek /models 返回的不是有效 JSON'); }
    const models = normalizeModelCatalogResponse(payload);
    const metadata = findModelMetadata(models, model);
    if (!metadata) throw new Error(`DeepSeek /models 未返回所选模型：${model}`);
    if (!Number.isSafeInteger(metadata.contextWindow) || metadata.contextWindow <= 0
      || !Number.isSafeInteger(metadata.maxOutputTokens) || metadata.maxOutputTokens <= 0) {
      throw new Error(`模型 ${model} 缺少可用 context_window/max_output_tokens，不能建立可靠预算`);
    }
    return {
      source: `${API_BASE}/models`,
      fetchedAt: new Date().toISOString(),
      metadata,
    };
  } finally {
    clearTimeout(timer);
  }
}

function loadPromptModule(modulePath) {
  const resolved = path.resolve(process.cwd(), modulePath);
  // eslint-disable-next-line import/no-dynamic-require, global-require
  const promptLib = require(resolved);
  for (const field of ['buildSystemPrompt', 'buildUserMessage', 'preferenceHash', 'PROMPT_VERSION']) {
    if (!promptLib || (typeof promptLib[field] !== 'function' && field !== 'PROMPT_VERSION')) {
      throw new Error(`提示词模块缺少导出：${field} (${resolved})`);
    }
  }
  if (!promptLib.PROMPT_VERSION) throw new Error(`提示词模块没有 PROMPT_VERSION：${resolved}`);
  return { promptLib, resolved, sha256: sha256(fs.readFileSync(resolved)) };
}

function validateSamples(samples) {
  if (!Array.isArray(samples) || samples.length === 0) throw new Error('样本必须是非空数组');
  const sampleKeys = new Set();
  for (const sample of samples) {
    if (!sample || typeof sample !== 'object' || Array.isArray(sample)) throw new Error('样本必须是对象');
    if (typeof sample.key !== 'string' || !sample.key.trim()) throw new Error('每个样本必须有非空 key');
    if (sampleKeys.has(sample.key)) throw new Error(`样本 key 重复：${sample.key}`);
    sampleKeys.add(sample.key);
    if (!sample.provenance) throw new Error(`样本 ${sample.key} 必须显式标注 provenance`);
    if (!['real-course', 'real-media', 'real-note', 'constructed'].includes(sample.provenance)) {
      throw new Error(`样本 ${sample.key} 的 provenance 不受支持：${sample.provenance}`);
    }
    if (sample.outputLanguage && !['zh-CN', 'en', 'source'].includes(sample.outputLanguage)) {
      throw new Error(`样本 ${sample.key} 的 outputLanguage 不受支持：${sample.outputLanguage}`);
    }
    if (sample.subtitles !== undefined && !Array.isArray(sample.subtitles)) {
      throw new Error(`样本 ${sample.key} 的 subtitles 必须是数组`);
    }
    if (sample.frames !== undefined && !Array.isArray(sample.frames)) {
      throw new Error(`样本 ${sample.key} 的 frames 必须是数组`);
    }
    const evidenceIds = new Set();
    for (const [index, cue] of (sample.subtitles ?? []).entries()) {
      if (!cue || typeof cue.id !== 'string' || !cue.id.trim()) {
        throw new Error(`样本 ${sample.key} 的 subtitles[${index}] 缺少 evidence id`);
      }
      if (evidenceIds.has(cue.id)) throw new Error(`样本 ${sample.key} 的 evidence id 重复：${cue.id}`);
      evidenceIds.add(cue.id);
      if (!Number.isFinite(cue.startMs) || !Number.isFinite(cue.endMs) || cue.endMs < cue.startMs) {
        throw new Error(`样本 ${sample.key} 的 subtitles[${index}] 时间范围无效`);
      }
      if (typeof cue.text !== 'string' || !cue.text.trim()) {
        throw new Error(`样本 ${sample.key} 的 subtitles[${index}] 文本为空`);
      }
    }
    for (const [index, frame] of (sample.frames ?? []).entries()) {
      if (!frame || typeof frame.evidenceId !== 'string' || !frame.evidenceId.trim()) {
        throw new Error(`样本 ${sample.key} 的 frames[${index}] 缺少 evidenceId`);
      }
      if (evidenceIds.has(frame.evidenceId)) throw new Error(`样本 ${sample.key} 的 evidence id 重复：${frame.evidenceId}`);
      evidenceIds.add(frame.evidenceId);
      if (!Number.isFinite(frame.atMs) || frame.atMs < 0) {
        throw new Error(`样本 ${sample.key} 的 frames[${index}] 时间无效`);
      }
    }
    if (!evidenceIds.size) throw new Error(`样本 ${sample.key} 没有字幕或画面证据`);
    for (const field of ['taskInstruction', 'contextView', 'courseNoteContext', 'speechGap', 'mediaType', 'sourceLanguage', 'transcriptLanguage']) {
      if (sample[field] !== undefined && typeof sample[field] !== 'string') {
        throw new Error(`样本 ${sample.key} 的 ${field} 必须是字符串`);
      }
    }
  }
  return samples;
}

function loadSamples(filePath) {
  if (!filePath) return validateSamples(GOLDEN_SAMPLES);
  const raw = JSON.parse(fs.readFileSync(path.resolve(filePath), 'utf8'));
  const samples = Array.isArray(raw) ? raw : raw?.samples;
  return validateSamples(samples);
}

async function callModel({
  key, model, system, message, signal, allowedEvidenceIds, maxTokens, timeoutMs = 90000,
}) {
  if (!Number.isSafeInteger(maxTokens) || maxTokens <= 0) throw new Error('缺少有效的官方输出预算 max_tokens');
  const controller = new AbortController();
  const forwardAbort = () => controller.abort(signal?.reason);
  if (signal?.aborted) forwardAbort();
  else signal?.addEventListener('abort', forwardAbort, { once: true });
  const timer = setTimeout(() => controller.abort(new Error(`模型请求超过 ${timeoutMs}ms`)), timeoutMs);
  const started = Date.now();
  try {
    const response = await fetch(`${API_BASE}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${key}`,
      },
      body: JSON.stringify({
        model,
        messages: [
          { role: 'system', content: system },
          { role: 'user', content: message },
        ],
        max_tokens: maxTokens,
        stream: false,
        thinking: { type: 'disabled' },
        temperature: 0.3,
      }),
      signal: controller.signal,
    });
    const elapsedMs = Date.now() - started;
    const raw = await response.text();
    if (!response.ok) {
      return { status: 'request-failed', code: `HTTP_${response.status}`, reason: raw.slice(0, 400), elapsedMs };
    }
    let data;
    try { data = JSON.parse(raw); }
    catch { return { status: 'bad-response-json', reason: raw.slice(0, 400), elapsedMs }; }
    const text = String(data?.choices?.[0]?.message?.content ?? '').trim();
    const finishReason = data?.choices?.[0]?.finish_reason ?? null;
    const actualModel = data?.model ?? model;
    const usage = data?.usage ?? null;
    const cost = modelCost(actualModel, usage);
    const parsed = parseDraft(text, { finishReason, allowedEvidenceIds });
    if (!parsed.ok) {
      return {
        status: 'parse-failed',
        reason: parsed.reason,
        detail: parsed.detail ?? null,
        raw: text.slice(0, 600),
        elapsedMs,
        finishReason,
        usage,
        actualModel,
        cost,
      };
    }
    const markdown = parsed.draft.markdown;
    return {
      status: 'ok',
      markdown,
      draft: parsed.draft,
      evaluation: evaluateNote(markdown),
      elapsedMs,
      finishReason,
      usage,
      actualModel,
      cost,
    };
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', forwardAbort);
  }
}
function sha256(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

async function runPair({
  key, model, sample, runIndex, baseline, candidate, budget, timeoutMs = 90000,
  invokeModel = callModel, chooseOrder = null,
}) {
  if (!budget || !Number.isSafeInteger(budget.maxOutputTokens) || !Number.isSafeInteger(budget.maxInputTokens)) {
    throw new Error('runPair 必须接收已由官方模型元数据计算的输入/输出预算');
  }
  const customPrompt = [
    sample.customPrompt ?? '',
    sample.taskInstruction ? `本次用户明确任务指令：
${sample.taskInstruction}` : '',
  ].filter(Boolean).join('\n\n');
  const baselineBuilt = buildAll([sample], { promptLib: baseline.promptLib, customPrompt })[0];
  const candidateBuilt = buildAll([sample], { promptLib: candidate.promptLib, customPrompt })[0];
  const evidenceHash = sha256(JSON.stringify(sample));
  const baselineInput = sha256(`${baselineBuilt.system}

${baselineBuilt.message}`);
  const candidateInput = sha256(`${candidateBuilt.system}

${candidateBuilt.message}`);
  const order = chooseOrder ? chooseOrder() : (crypto.randomInt(0, 2) === 0 ? ['baseline', 'candidate'] : ['candidate', 'baseline']);
  if (!Array.isArray(order) || order.length !== 2 || new Set(order).size !== 2 || !order.includes('baseline') || !order.includes('candidate')) {
    throw new Error('chooseOrder 必须返回 baseline/candidate 的完整排列');
  }
  const allowedEvidenceIds = new Set([
    ...(sample.subtitles ?? []).map((cue) => cue.id),
    ...(sample.frames ?? []).map((frame) => frame.evidenceId),
  ].filter(Boolean));
  const builds = { baseline: baselineBuilt, candidate: candidateBuilt };
  const inputHashes = { baseline: baselineInput, candidate: candidateInput };
  const inputEstimates = Object.fromEntries(['baseline', 'candidate'].map((variant) => {
    const built = builds[variant];
    return [variant, estimateInputTokens({
      text: `${built.system}
${built.message}`,
      imageCount: 0, // this evaluator neither reads nor sends frame pixels
    })];
  }));
  const outcomes = {};
  for (const variant of order) {
    const built = builds[variant];
    const estimate = inputEstimates[variant];
    if (estimate.estimatedTotalTokens > budget.maxInputTokens) {
      outcomes[variant] = {
        status: 'input-budget-exceeded',
        reason: `输入估算 ${estimate.estimatedTotalTokens} 超过配置输入预算 ${budget.maxInputTokens}；证据未裁剪或删除`,
        elapsedMs: 0,
        estimatedInputTokens: estimate.estimatedTotalTokens,
      };
      continue;
    }
    try {
      outcomes[variant] = await invokeModel({
        key,
        model,
        system: built.system,
        message: built.message,
        signal: new AbortController().signal,
        allowedEvidenceIds,
        maxTokens: budget.maxOutputTokens,
        timeoutMs,
      });
      outcomes[variant].estimatedInputTokens = estimate.estimatedTotalTokens;
    } catch (error) {
      outcomes[variant] = {
        status: 'request-error',
        reason: error?.message || String(error),
        elapsedMs: null,
        estimatedInputTokens: estimate.estimatedTotalTokens,
      };
    }
  }
  return {
    sampleKey: sample.key,
    evidenceHash,
    runIndex,
    sample: {
      title: sample.title ?? '',
      categories: sample.categories ?? [],
      mediaType: sample.mediaType ?? 'unknown',
      provenance: sample.provenance ?? 'unspecified',
      outputLanguage: sample.outputLanguage ?? 'zh-CN',
      goal: sample.goal ?? 'follow-note',
      sourceLanguage: sample.sourceLanguage ?? null,
      transcriptLanguage: sample.transcriptLanguage ?? null,
      taskInstruction: sample.taskInstruction ?? '',
      subtitles: sample.subtitles ?? [],
      contextView: sample.contextView ?? '',
      courseNoteContext: sample.courseNoteContext ?? '',
      speechGap: sample.speechGap ?? '',
      range: sample.range ?? null,
      frames: (sample.frames ?? []).map((frame) => ({
        evidenceId: frame.evidenceId ?? null,
        atMs: frame.atMs ?? null,
        note: frame.note ?? null,
      })),
      evidenceLimitations: (sample.frames ?? []).length
        ? ['当前 paired harness 的 frame 仅作为时间标记；实际图像像素没有发送给模型。']
        : [],
    },
    budget: {
      inputPercent: budget.inputPercent,
      outputPercent: budget.outputPercent,
      inputTokens: budget.maxInputTokens,
      outputMaxTokens: budget.maxOutputTokens,
      providerOutputLimit: budget.providerOutputLimit,
      contextWindow: budget.contextWindow,
      source: budget.source,
    },
    baseline: {
      promptVersion: baseline.promptLib.PROMPT_VERSION,
      promptModule: path.basename(baseline.resolved),
      promptSha256: baseline.sha256,
      requestHash: inputHashes.baseline,
      stats: requestStats(baselineBuilt),
      ...inputEstimates.baseline,
      ...outcomes.baseline,
    },
    candidate: {
      promptVersion: candidate.promptLib.PROMPT_VERSION,
      promptModule: path.basename(candidate.resolved),
      promptSha256: candidate.sha256,
      requestHash: inputHashes.candidate,
      stats: requestStats(candidateBuilt),
      ...inputEstimates.candidate,
      ...outcomes.candidate,
    },
    executionOrder: order,
  };
}


function summarize(pairs) {
  const variants = ['baseline', 'candidate'];
  return Object.fromEntries(variants.map((variant) => {
    const rows = pairs.map((pair) => pair[variant]);
    const successful = rows.filter((row) => row.status === 'ok');
    const measuredLatency = rows.filter((row) => Number.isFinite(row.elapsedMs));
    const usageRows = rows.filter((row) => row.usage && typeof row.usage === 'object');
    const sum = (items, selector) => items.reduce((total, row) => total + (Number(selector(row)) || 0), 0);
    const costRows = rows.filter((row) => row.cost
      && Array.isArray(row.cost.hit) && Array.isArray(row.cost.miss) && Array.isArray(row.cost.output));
    const costLow = costRows.reduce((total, row) => total
      + row.cost.hit[0] + row.cost.miss[0] + row.cost.output[0], 0);
    const costHigh = costRows.reduce((total, row) => total
      + row.cost.hit[1] + row.cost.miss[1] + row.cost.output[1], 0);
    return [variant, {
      successCount: successful.length,
      failureCount: rows.length - successful.length,
      averageLatencyMs: measuredLatency.length ? Math.round(sum(measuredLatency, (row) => row.elapsedMs) / measuredLatency.length) : null,
      estimatedInputTokens: sum(rows, (row) => row.estimatedInputTokens),
      inputTokens: sum(usageRows, (row) => row.usage?.prompt_tokens),
      outputTokens: sum(usageRows, (row) => row.usage?.completion_tokens),
      totalTokens: sum(usageRows, (row) => row.usage?.total_tokens),
      costKnownCount: costRows.length,
      estimatedCostUsd: costRows.length ? {
        low: Math.round(costLow * 1e8) / 1e8,
        high: Math.round(costHigh * 1e8) / 1e8,
      } : null,
    }];
  }));
}


async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!args.confirmDeepSeekSend) {
    throw new Error('真实模型评测会把样本发送给 DeepSeek；确认授权后添加 --confirm-deepseek-send 才会继续');
  }
  const key = readKey();
  if (!key) throw new Error('未找到 DEEPSEEK_API_KEY（环境变量或 ~/.dsh/.credentials.yaml）');

  const baseline = loadPromptModule(args.baselineModule);
  const candidate = loadPromptModule(args.candidateModule);
  if (baseline.resolved === candidate.resolved) throw new Error('baseline 与 candidate 指向相同提示词模块，不能执行成对对照');
  if (baseline.promptLib.PROMPT_VERSION === candidate.promptLib.PROMPT_VERSION) {
    throw new Error('baseline 与 candidate 的 PROMPT_VERSION 相同；请先递增候选版本，避免无效对照');
  }
  const samples = selectSamples(loadSamples(args.samples), args);
  const catalog = await fetchOfficialModelMetadata({ key, model: args.model });
  const budget = calculateModelBudgets({
    metadata: catalog.metadata,
    inputPercent: args.inputBudgetPercent,
    outputPercent: args.outputBudgetPercent,
    taskOutputCap: null,
  });
  if (!budget.available || !Number.isSafeInteger(budget.maxInputTokens) || !Number.isSafeInteger(budget.maxOutputTokens)) {
    throw new Error('官方模型能力不足以计算本次盲评的输入/输出预算；拒绝静默退回旧固定 max_tokens');
  }

  const pairs = [];
  for (const sample of samples) {
    for (let runIndex = 1; runIndex <= args.runs; runIndex += 1) {
      process.stdout.write(`· ${sample.key} #${runIndex}: baseline/candidate … `);
      const pair = await runPair({
        key, model: args.model, sample, runIndex, baseline, candidate, budget, timeoutMs: args.timeoutMs,
      });
      pairs.push(pair);
      process.stdout.write(`${pair.baseline.status} / ${pair.candidate.status} (order: ${pair.executionOrder.join(' → ')})\n`);
    }
  }

  const blinded = createBlindReviewPackets(pairs, { reviewerIds: args.reviewers });
  const generatedAt = new Date().toISOString();
  const outDir = createPrivateRunDirectory(args.outDir || os.tmpdir());
  const rawReport = {
    schemaVersion: 1,
    generatedAt,
    model: args.model,
    modelMetadata: {
      source: catalog.source,
      fetchedAt: catalog.fetchedAt,
      contextWindow: catalog.metadata.contextWindow,
      providerOutputLimit: catalog.metadata.maxOutputTokens,
      inputModalities: catalog.metadata.inputModalities,
      outputModalities: catalog.metadata.outputModalities,
    },
    request: {
      inputBudgetPercent: budget.inputPercent,
      outputBudgetPercent: budget.outputPercent,
      inputBudgetTokens: budget.maxInputTokens,
      maxTokens: budget.maxOutputTokens,
      temperature: 0.3,
      thinking: 'disabled',
      timeoutMs: args.timeoutMs,
      inputEstimateMethod: 'DeepSeek character-ratio heuristic; not provider tokenizer',
    },
    promptModules: {
      baseline: { version: baseline.promptLib.PROMPT_VERSION, file: baseline.resolved, sha256: baseline.sha256 },
      candidate: { version: candidate.promptLib.PROMPT_VERSION, file: candidate.resolved, sha256: candidate.sha256 },
    },
    sampleProvenance: samples.reduce((acc, sample) => {
      const keyName = sample.provenance ?? 'unspecified';
      acc[keyName] = (acc[keyName] ?? 0) + 1;
      return acc;
    }, {}),
    runCountPerSample: args.runs,
    pairCount: pairs.length,
    summary: summarize(pairs),
    pairs,
    disclosure: [
      '这是一项模型输出对照实验，不是人工评分结论。',
      'baseline/candidate 使用同一模型、官方元数据、输入/输出预算比例、max_tokens、temperature、thinking 与超时；每组调用顺序随机化。',
      'Token 输入预检是字符比例启发式，不是官方 tokenizer；模型响应 usage 才是实际 token 计量。',
      '成本使用仓库定价表估算；未识别模型计价表时会明确标为未知，不伪造成本数值。',
      '默认只抽取前 2 条构造样本；显式提供 --samples 时默认跑完整文件。constructed 与 real-course/real-media/real-note 分开汇总。',
      '当前 runner 不向模型发送 frame 像素；frames 只作为时间标记，不能用于评估视觉理解能力。',
      'candidate 可以接受 courseNoteContext；只有样本实际提供完整目标笔记时，实验才覆盖该能力。',
      '自动机器筛查不能替代人工事实、逻辑、教学价值与证据归属评分。',
      '请求及原始输出可能含个人/版权材料；只在具备发送和评审授权时执行，并限制输出目录访问。',
    ],
  };

  const prefix = path.join(outDir, 'paired-evaluation');
  const files = {
    raw: `${prefix}.raw.json`,
    blindKey: `${prefix}.blind-key.json`,
    reviewers: blinded.packets.map((packet) => ({
      reviewerId: packet.reviewerId,
      file: `${prefix}.${packet.reviewerId}.json`,
      packet,
    })),
  };
  fs.writeFileSync(files.raw, JSON.stringify(rawReport, null, 2), { mode: 0o600 });
  fs.writeFileSync(files.blindKey, JSON.stringify({
    schemaVersion: 1,
    generatedAt,
    warning: '私有解盲映射：所有评审提交前不得分享或打开。',
    mappings: blinded.privateKey,
  }, null, 2), { mode: 0o600 });
  for (const reviewer of files.reviewers) {
    fs.writeFileSync(reviewer.file, JSON.stringify(reviewer.packet, null, 2), { mode: 0o600 });
  }

  const failures = pairs.filter((pair) => pair.baseline.status !== 'ok' || pair.candidate.status !== 'ok').length;
  console.log(`\n配对完成：${pairs.length} 组，失败配对 ${failures} 组。`);
  console.log(`模型：${args.model}；baseline：${baseline.promptLib.PROMPT_VERSION}；candidate：${candidate.promptLib.PROMPT_VERSION}`);
  console.log(`输入预算：${budget.inputPercent}% (${budget.maxInputTokens})；输出预算：${budget.outputPercent}% (${budget.maxOutputTokens})`);
  console.log(`输出目录：${outDir}`);
  console.log('请把各 reviewer JSON 分别交给不同评审者；blind-key 与 raw JSON 不得分享给评审者。');
  if (failures) process.exitCode = 1;
}
if (require.main === module) {
  main().catch((error) => {
    console.error('成对评测失败：', error.message);
    process.exitCode = 1;
  });
}

module.exports = {
  parseArgs,
  fetchOfficialModelMetadata,
  loadSamples,
  validateSamples,
  loadPromptModule,
  selectSamples,
  createPrivateRunDirectory,
  callModel,
  runPair,
  summarize,
};
