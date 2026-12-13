'use strict';

/**
 * 模型请求配置的**唯一来源**。
 *
 * 这个模块是什么：把"这次请求该用多少输出预算、要不要开思考、图片精度多少"
 * 从散落各处的字面量收成一张表，并让每个调用方（生产跟随、整理、Golden Set）
 * 都走同一个解析函数。
 *
 * 为什么必须收（Issue #6 的核实结论）：
 * 改之前有三处独立的 `max_tokens`，各自带一段不同的注释解释"为什么是这个数"：
 *   - adapters/obsidian-pipeline.js:372 → 4000（2.0 生产链路，唯一写入口）
 *   - main.js（整理笔记 tidy 链路）    → 4000
 *   - ai/golden-set-runner.js 与 tools/ → 4000 / 8000
 * 三处同时漂移过一次（1200 → 4000），文档里"生产=1200"的说法因此变成假事实。
 * 只要还允许各写一份，下一次改预算就会再次只改一处。
 *
 * 不可违反的约束：
 *   - 内容生成类任务使用所选模型的官方输入/输出能力和用户百分比；
 *     ping 等探针任务保留极小任务上限，不能申请模型的完整输出窗口。
 *   - 输入/输出能力边界来自所选模型的官方 /models 元数据；未取得元数据时
 *     明确退回任务档位，不猜模型窗口，也不把估算值冒充官方数值。
 *   - 每个任务基础上限都要写出来源（实测、历史触顶、任务长度），不写"经验值"。
 *   - 未知任务类型必须显式失败，不静默退回某个默认档——
 *     静默默认正是"某条链路悄悄用了错的预算"的成因。
 */

/**
 * 任务档位。
 *
 * 取值依据（不是估算）：
 *   - follow 4000：2.0 生产适配器当前值。历史证据：1200 时思考模式触顶，
 *     正文被截断（adapters/obsidian-pipeline.js 的注释记录了这两处失败），
 *     改 4000 后正常。一段 45 秒课程笔记的正文 + JSON 结构远小于 4000 token。
 *   - tidy 4000：整理链路会读入全篇受管条目并重写，输入比单段大得多；
 *     保留与 follow 相同的预算，因为它输出的是等长的重写结果而不是新内容。
 *   - golden 4000：Golden Set 评分要求输出结构化评分，长度与 follow 同级。
 *   - goldenVisual 8000：带图评分时模型要逐项描述图里看到的内容，输出更长；
 *     该值来自 tools/visual-request-live.cjs 的既有实测配置。
 *   - Judge uses 300 tokens: visual review returns short JSON, keeping its budget separate from note generation.
 *   - ping 8 / 1：连通性探测只要一个字节级响应，给大预算只是浪费。
 */
const TASK_PROFILES = Object.freeze({
  follow: Object.freeze({
    // 只是**离线回退**：拿到官方元数据时，实际预算 = 设置里的 outputBudgetPercent
    // × 模型输出上限（默认 100%，用户可调）。回退档取 8000 的实测依据：
    // 真实四级片段 reasoning_tokens 4340，4000 档下 content 为空、finish_reason=length。
    maxTokens: 8000,
    thinking: null,           // 由调用方按 settings.effort 决定，这里不改
    source: '离线回退档：有官方元数据时走 outputBudgetPercent，缺失时用 8000',
  }),
  tidy: Object.freeze({
    maxTokens: 4000,
    thinking: Object.freeze({ type: 'disabled' }),
    temperature: 0.2,
    source: '整理链路：输入为全篇受管条目，输出等长重写，与 follow 同档',
  }),
  golden: Object.freeze({
    maxTokens: 4000,
    thinking: null,
    source: 'Golden Set 文本评分：输出长度与单段笔记同级',
  }),
  goldenVisual: Object.freeze({
    maxTokens: 8000,
    thinking: null,
    source: 'Golden Set 带图评分：需逐项描述图中内容，输出更长（tools/visual-request-live 既有配置）',
  }),
  judge: Object.freeze({
    maxTokens: 300,
    thinking: Object.freeze({ type: 'disabled' }),
    temperature: 0,
    source: '图片相关性审核：只返回一个短 JSON 判定，不需要生成正文或推理长文',
  }),
  ping: Object.freeze({
    maxTokens: 8,
    thinking: Object.freeze({ type: 'disabled' }),
    source: '连通性探测：只需极小响应确认链路可用',
  }),
});

const TASK_NAMES = Object.freeze(Object.keys(TASK_PROFILES));
const { calculateModelBudgets, findModelMetadata } = require('./model-capabilities');

/**
 * 解析一次请求的配置。
 *
 * @param {object} input
 * @param {string} input.task 任务名，必须是 TASK_NAMES 之一
 * @param {object} [input.settings] 用户设置（可用于覆盖 thinking 等可选字段）
 * @param {object} [input.overrides] 显式覆盖；只允许覆盖 maxTokens 以外的字段，
 *   防止调用方又各自写一份预算
 * @returns {{task:string, maxTokens:number, inputBudgetTokens:number|null, thinking:object|null, temperature:number|null, source:string}}
 */
function resolveModelRequestConfig({ task, settings = null, overrides = null, modelMetadata = null } = {}) {
  if (!TASK_NAMES.includes(task)) {
    // 显式失败：静默退回默认档会让"某条新链路用了错的预算"再次发生，而它不会报错。
    throw new Error(`未知的模型任务类型「${String(task)}」；可用：${TASK_NAMES.join(' / ')}`);
  }
  const profile = TASK_PROFILES[task];
  const metadata = modelMetadata || findModelMetadata(settings?.modelCatalogCache?.models, settings?.model);
  const hasOfficialBudget = Number.isSafeInteger(metadata?.contextWindow) && metadata.contextWindow > 0
    && Number.isSafeInteger(metadata?.maxOutputTokens) && metadata.maxOutputTokens > 0;
  const budgets = calculateModelBudgets({
    metadata,
    inputPercent: settings?.inputBudgetPercent,
    outputPercent: settings?.outputBudgetPercent,
    // 官方元数据可用时，百分比直接作用于模型完整输出上限；任务档只作离线/失败回退。
    // 官方元数据可用时不设固定任务长度目标；缺失时只退回历史安全上限。
    taskOutputCap: hasOfficialBudget ? null : profile.maxTokens,
  });

  // 官方百分比决定 provider 硬上限；任务档只在官方元数据不可用时作回退。禁止调用方直接覆盖 maxTokens，
  // 避免在各调用点重新建立一份没有来源说明的预算。
  if (overrides && Object.hasOwn(overrides, 'maxTokens')) {
    throw new Error('maxTokens 只能由模型预算解析层决定，不接受调用方覆盖');
  }

  const maxTokens = task === 'ping' ? profile.maxTokens : (budgets.maxOutputTokens ?? profile.maxTokens);

  const thinking = Object.hasOwn(overrides || {}, 'thinking')
    ? overrides.thinking
    : (profile.thinking ?? effortThinking(settings));

  return {
    task,
    maxTokens,
    inputBudgetTokens: budgets.maxInputTokens,
    outputBudgetTokens: maxTokens,
    preferredOutputTokens: budgets.preferredOutputTokens,
    modelContextWindow: budgets.contextWindow,
    modelBudgetSource: budgets.source,
    inputBudgetPercent: budgets.inputPercent,
    outputBudgetPercent: budgets.outputPercent,
    thinking: thinking ?? null,
    temperature: Object.hasOwn(overrides || {}, 'temperature')
      ? overrides.temperature
      : (profile.temperature ?? null),
    source: profile.source,
  };
}

/**
 * `settings.effort` → `thinking` 参数。
 *
 * 与 adapters/obsidian-pipeline 里的映射保持一致；这里只做"档位表没有指定时"的兜底，
 * 具体 effort 语义仍归适配器（它还要记录实际发出的值用于复盘）。
 */
function effortThinking(settings) {
  const effort = String(settings?.effort || 'none');
  if (effort === 'none') return { type: 'disabled' };
  return { type: 'enabled', budget: effort };
}

module.exports = { TASK_PROFILES, TASK_NAMES, resolveModelRequestConfig, effortThinking };
