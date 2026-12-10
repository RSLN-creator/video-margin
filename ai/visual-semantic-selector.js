'use strict';

/**
 * Issue #125 prototype: semantic region selection with a bounded refinement pass.
 *
 * This module is deliberately provider- and Obsidian-independent. The caller injects
 * callVision({ image, prompt, stage, signal }); this prototype never performs network
 * I/O, writes files, or turns model output into Markdown.
 *
 * Coordinates are normalized [x, y, width, height] in the ORIGINAL image space.
 */

const DEFAULTS = Object.freeze({
  maxRegions: 4,
  maxCalls: 5,
  minConfidence: 0.72,
  safetyMargin: 0.012,
  maxAreaRatio: 0.92,
  minAreaRatio: 0.002,
});

const SYSTEM_RULES = [
  'You are selecting complete visual evidence from a lecture frame.',
  'Return JSON only. Coordinates are normalized to the ORIGINAL image: [x, y, width, height], each in 0..1.',
  'Prefer complete semantic objects, not the tightest possible crop.',
  'Keep all linked content: question stem with its figure, axes with labels and legend, equations with limits/subscripts, arrows and callouts.',
  'Do not include adjacent unrelated questions or player controls.',
  'Return multiple complementary regions when one rectangle would merge unrelated content or omit a required component.',
  'If ownership or completeness is ambiguous, set uncertain=true and explain why; do not guess.',
  'Never invent content, OCR text, file paths, timestamps, or Markdown.',
].join('\n');

function parseJsonResponse(value) {
  if (value && typeof value === 'object') return value;
  if (typeof value !== 'string') throw new Error('VISION_RESPONSE_NOT_TEXT');
  const text = value.trim().replace(/^\uFEFF/, '');
  try { return JSON.parse(text); } catch (_) {
    const fenced = text.match(/```(?:json)?\s*([\s\S]*?)\s*```/i);
    if (fenced) return JSON.parse(fenced[1]);
    throw new Error('VISION_RESPONSE_INVALID_JSON');
  }
}

function validateBox(box, options = {}) {
  const { minAreaRatio = DEFAULTS.minAreaRatio, maxAreaRatio = DEFAULTS.maxAreaRatio } = options;
  if (!Array.isArray(box) || box.length !== 4 || !box.every(Number.isFinite)) return { ok: false, reason: 'bbox must be four finite numbers' };
  const [x, y, width, height] = box;
  if (x < 0 || y < 0 || width <= 0 || height <= 0 || x + width > 1 || y + height > 1) {
    return { ok: false, reason: 'bbox outside normalized image bounds' };
  }
  const area = width * height;
  if (area < minAreaRatio || area > maxAreaRatio) return { ok: false, reason: 'bbox area outside safety limits' };
  return { ok: true, box: [x, y, width, height], area };
}

function addSafetyMargin(box, margin = DEFAULTS.safetyMargin) {
  const [x, y, w, h] = box;
  const left = Math.max(0, x - margin);
  const top = Math.max(0, y - margin);
  const right = Math.min(1, x + w + margin);
  const bottom = Math.min(1, y + h + margin);
  return [left, top, right - left, bottom - top];
}

function normalizeRegions(response, options = {}) {
  const parsed = parseJsonResponse(response);
  if (parsed.uncertain === true) return { ok: false, reason: String(parsed.reason || 'model marked selection uncertain') };
  if (!Array.isArray(parsed.regions) || parsed.regions.length === 0) return { ok: false, reason: 'no semantic regions returned' };
  const maxRegions = options.maxRegions ?? DEFAULTS.maxRegions;
  if (parsed.regions.length > maxRegions) return { ok: false, reason: 'too many regions returned' };
  const regions = [];
  for (const [index, region] of parsed.regions.entries()) {
    const checked = validateBox(region?.bbox, options);
    const confidence = Number(region?.confidence);
    if (!checked.ok) return { ok: false, reason: `region ${index}: ${checked.reason}` };
    if (!Number.isFinite(confidence) || confidence < (options.minConfidence ?? DEFAULTS.minConfidence) || confidence > 1) {
      return { ok: false, reason: `region ${index}: confidence below threshold or invalid` };
    }
    const role = String(region?.role || '').trim();
    const requiredContent = Array.isArray(region?.requiredContent)
      ? region.requiredContent.map((item) => String(item).trim()).filter(Boolean).slice(0, 12)
      : [];
    if (!role || requiredContent.length === 0) return { ok: false, reason: `region ${index}: missing role or required content` };
    regions.push({
      id: `semantic-${index + 1}`,
      bbox: addSafetyMargin(checked.box, options.safetyMargin ?? DEFAULTS.safetyMargin),
      modelBbox: checked.box,
      areaRatio: checked.area,
      confidence,
      role,
      requiredContent,
      reason: String(region.reason || '').slice(0, 400),
    });
  }
  return { ok: true, regions };
}

function buildSelectionPrompt({ target, subtitles, geometryCandidates, phase, region }) {
  const context = {
    target: String(target || '').slice(0, 3000),
    subtitles: Array.isArray(subtitles) ? subtitles.slice(-12) : [],
    geometryCandidates: Array.isArray(geometryCandidates) ? geometryCandidates.slice(0, 20) : [],
  };
  if (phase === 'select') {
    return `${SYSTEM_RULES}\nTask: select the visual region(s) that contain the target knowledge object.\nContext JSON: ${JSON.stringify(context)}\nReturn { "uncertain": false, "reason": "", "regions": [{ "bbox": [x,y,w,h], "confidence": 0.0, "role": "...", "requiredContent": ["..."], "reason": "..." }] }.`;
  }
  return `${SYSTEM_RULES}\nTask: inspect the proposed crop against the ORIGINAL frame. Is every required element still inside the crop? Do not shrink it merely for aesthetics. If any required content is clipped or cannot be verified, return complete=false.\nContext JSON: ${JSON.stringify({ ...context, proposedRegion: region })}\nReturn { "complete": true, "confidence": 0.0, "missing": [], "reason": "" }.`;
}

/**
 * @param {object} input
 * @param {string} input.image Original frame as provider-compatible data URL/base64 payload.
 * @param {string} input.target Current knowledge target.
 * @param {string[]} [input.subtitles] Nearby timestamped transcript context.
 * @param {object[]} [input.geometryCandidates] Existing geometry planner candidates.
 * @param {(request:object)=>Promise<object|string>} input.callVision Injected vision API.
 * @param {AbortSignal} [input.signal]
 * @param {object[]} [input.fallbackRegions] Trusted geometry fallback regions, already normalized.
 */
async function selectSemanticRegions({
  image, target, subtitles = [], geometryCandidates = [], callVision, signal = null,
  fallbackRegions = [], ...overrides
} = {}) {
  const options = { ...DEFAULTS, ...overrides };
  const fallback = () => ({
    status: 'fallback',
    reason: 'semantic selection was not verified; preserve existing geometry result',
    regions: fallbackRegions,
    calls: 0,
    trace: [],
  });
  if (typeof image !== 'string' || !image.trim() || typeof callVision !== 'function') return fallback();
  if (signal?.aborted) return { ...fallback(), reason: 'aborted before vision request' };

  const trace = [];
  let calls = 0;
  const invoke = async (stage, prompt) => {
    if (calls >= options.maxCalls) throw new Error('VISION_CALL_BUDGET_EXCEEDED');
    if (signal?.aborted) throw new Error('VISION_SELECTION_ABORTED');
    calls += 1;
    const response = await callVision({ image, prompt, stage, signal });
    trace.push({ stage, call: calls });
    return response;
  };

  try {
    const selected = await invoke('semantic-select', buildSelectionPrompt({
      target, subtitles, geometryCandidates, phase: 'select',
    }));
    const normalized = normalizeRegions(selected, options);
    if (!normalized.ok) return {
      status: 'fallback', reason: normalized.reason, regions: fallbackRegions, calls, trace,
    };

    const verified = [];
    for (const region of normalized.regions) {
      const response = await invoke('original-frame-completeness-check', buildSelectionPrompt({
        target, subtitles, geometryCandidates, phase: 'verify', region,
      }));
      const result = parseJsonResponse(response);
      const confidence = Number(result.confidence);
      if (result.complete !== true || !Number.isFinite(confidence) || confidence < options.minConfidence) {
        return {
          status: 'fallback',
          reason: String(result.reason || 'candidate completeness could not be verified'),
          regions: fallbackRegions,
          calls,
          trace,
        };
      }
      verified.push({ ...region, verificationConfidence: confidence, verificationReason: String(result.reason || '').slice(0, 400) });
    }
    return { status: 'selected', regions: verified, calls, trace };
  } catch (error) {
    return {
      status: 'fallback',
      reason: error?.message || String(error),
      regions: fallbackRegions,
      calls,
      trace,
    };
  }
}

module.exports = {
  DEFAULTS,
  parseJsonResponse,
  validateBox,
  addSafetyMargin,
  normalizeRegions,
  buildSelectionPrompt,
  selectSemanticRegions,
};
