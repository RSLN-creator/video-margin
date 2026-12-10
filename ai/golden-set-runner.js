'use strict';

/**
 * Golden Set 运行器：把样本真正过一遍证据构建 + 提示词。
 *
 * 这个模块是什么：把 ai/golden-set.js 的样本喂进真实的 evidence-builder
 * 与 follow-note 提示词，产出"这个样本实际会送进模型的消息"。
 *
 * 关键数据流：
 *   sample → buildEvidenceMessages(sample, promptLib) → { system, message }
 *   → 调用方决定发给谁（真实模型 / 离线快照）
 *
 * 不可违反的约束：
 *   - 只用真实模块构建消息，不用手拼字符串。手拼的话，对照结论不适用于真实链路。
 *   - 不在这里调模型。这一层不联网，才能被单测覆盖。
 *   - 缺失证据（如 frames 的 dataUrl）不得被伪造填上；构建不出来就报错。
 *   - **偏好注入位置必须与生产链路一致**（F-02）：都走 buildUserMessage，
 *     system 恒定。评测若从 system 注入偏好，两条链路对"同一份偏好"给出
 *     不同的请求体，对照结论就不再适用于生产——这正是 F-02 的成因。
 */

const DEFAULT_PROMPT_LIB = require('./prompts/follow-note');
const { buildSequence } = require('./evidence-builder');

/**
 * 把一条 Golden 样本变成真实请求体。
 *
 * frames 里的 path/sha256 只是占位：样本不需要真的读图，
 * 提示词里的画面标记由 evidenceId 决定。这一点必须写进返回的 warnings，
 * 否则报告会让人以为"模型真的看了图"。
 */
function buildEvidenceMessages(sample, { customPrompt = '', promptLib = DEFAULT_PROMPT_LIB } = {}) {
  if (!sample || typeof sample !== 'object') throw new Error('样本缺失');
  if (!sample.key) throw new Error('样本缺少 key');

  const subtitles = Array.isArray(sample.subtitles) ? sample.subtitles : [];
  const frames = (Array.isArray(sample.frames) ? sample.frames : []).map((f) => ({
    // evidenceId 决定提示词里的时间标记；缺它就无法渲染画面行
    evidenceId: f.evidenceId,
    atMs: f.atMs,
    path: f.path,
    sha256: f.sha256,
    // note 是样本自带的"这一帧上看到了什么"，只用于报告，不进提示词
    note: f.note,
  }));

  if (!subtitles.length && !frames.length) {
    throw new Error(`样本 ${sample.key} 没有任何证据`);
  }

  const range = sample.range ?? {
    startMs: Math.min(...[...subtitles.map((c) => c.startMs), ...frames.map((f) => f.atMs)]),
    endMs: Math.max(...[...subtitles.map((c) => c.endMs), ...frames.map((f) => f.atMs)]),
  };

  const sequence = buildSequence({ subtitles, frames, transcripts: [], range });

  const warnings = [];
  if (frames.length) {
    warnings.push('样本内的截图只有路径占位，没有真实像素；本消息不含图片内容');
  }
  if (frames.some((f) => f.note)) {
    warnings.push('样本帧上的 note 字段仅用于评估，不会进入请求');
  }

  const outputLanguage = promptLib.normalizeOutputLanguage
    ? promptLib.normalizeOutputLanguage(sample.outputLanguage ?? promptLib.DEFAULT_OUTPUT_LANGUAGE ?? 'zh-CN')
    : (sample.outputLanguage ?? 'zh-CN');
  const message = promptLib.buildUserMessage({
    sequence,
    contextView: sample.contextView ?? '',
    courseNoteContext: sample.courseNoteContext ?? '',
    title: sample.title ?? '',
    rangeText: `${Math.round(range.startMs / 1000)}s – ${Math.round(range.endMs / 1000)}s`,
    speechGap: sample.speechGap ?? '',
    // 偏好走用户消息，与生产链路同一位置（F-02）；system 因此保持恒定
    customPrompt,
    outputLanguage,
  });

  return {
    sampleKey: sample.key,
    promptVersion: promptLib.PROMPT_VERSION,
    preferenceHash: promptLib.preferenceHash(customPrompt),
    outputLanguage,
    system: promptLib.buildSystemPrompt(),
    message,
    range,
    frameCount: frames.length,
    subtitleCount: subtitles.length,
    frameNotes: frames.map((f) => ({ evidenceId: f.evidenceId, atMs: f.atMs, note: f.note ?? null })),
    warnings,
  };
}

/** 批量构建，用于报告里列出"这次评估实际送出了什么"。 */
function buildAll(samples, options = {}) {
  return samples.map((sample) => buildEvidenceMessages(sample, options));
}

/**
 * 计算请求体积。真实链路上限是 4000 输出 token，
 * 输入过长会挤压有效输出——这条要能在报告里看到，不能凭感觉。
 */
function requestStats(built) {
  const systemChars = built.system.length;
  const messageChars = built.message.length;
  return {
    sampleKey: built.sampleKey,
    systemChars,
    messageChars,
    totalChars: systemChars + messageChars,
    subtitleCount: built.subtitleCount,
    frameCount: built.frameCount,
  };
}

module.exports = { buildEvidenceMessages, buildAll, requestStats };
