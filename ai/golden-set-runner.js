'use strict';

/**
 * Golden Set runner: pass each sample through the actual evidence builder and prompt.
 *
 * This module feeds samples from `ai/golden-set.js` through the real `evidence-builder`
 * and `follow-note` prompt to produce the exact messages that would be sent to the model.
 *
 * Data flow:
 *   sample → buildEvidenceMessages(sample, promptLib) → { system, message }
 *   → The caller decides where to send it (a real model or an offline snapshot).
 *
 * Non-negotiable constraints:
 *   - Build messages with the real modules, never hand-assembled strings. Otherwise the
 *     evaluation would not describe the production request path.
 *   - Do not call the model here. Keeping this layer offline makes it unit-testable.
 *   - Never fabricate missing evidence such as `frames.dataUrl`; fail when construction
 *     is impossible.
 *   - **Inject preferences at the same point as production** (F-02): both paths use
 *     `buildUserMessage`, while the system message remains constant. Injecting preferences
 *     into the system message during evaluation would create a different request body for
 *     the same preference and invalidate the production comparison. This caused F-02.
 */

const DEFAULT_PROMPT_LIB = require('./prompts/follow-note');
const { buildSequence } = require('./evidence-builder');

/**
 * Convert one Golden sample into a production-shaped request body.
 *
 * `path` and `sha256` in `frames` are placeholders; samples do not need to load actual
 * images, and visual markers in the prompt are determined by `evidenceId`. This must be
 * disclosed in the returned warnings, or the report could imply that the model actually
 * inspected an image.
 */
function buildEvidenceMessages(sample, { customPrompt = '', promptLib = DEFAULT_PROMPT_LIB } = {}) {
  if (!sample || typeof sample !== 'object') throw new Error('样本缺失');
  if (!sample.key) throw new Error('样本缺少 key');

  const subtitles = Array.isArray(sample.subtitles) ? sample.subtitles : [];
  const frames = (Array.isArray(sample.frames) ? sample.frames : []).map((f) => ({
    // `evidenceId` determines the timestamp marker in the prompt; without it, the visual-evidence line cannot be rendered.
    evidenceId: f.evidenceId,
    atMs: f.atMs,
    path: f.path,
    sha256: f.sha256,
    // `note` describes what the sample says is visible in this frame; it is report-only and is not included in the prompt.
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
    // Preferences go in the user message, matching production (F-02); the system message therefore stays constant.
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

/** Build a batch so the report can show exactly what this evaluation submitted. */
function buildAll(samples, options = {}) {
  return samples.map((sample) => buildEvidenceMessages(sample, options));
}

/**
 * Estimate request size. The production path allows up to 4,000 output tokens, and an
 * oversized input can squeeze out useful output. Report this explicitly rather than
 * relying on intuition.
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
