'use strict';

const { createHash } = require('node:crypto');

/**
 * 证据构建：把字幕与截图组织成共享同一时间轴的交错序列。
 *
 * 这个模块是什么：证据选择（挑哪几帧）与提示词渲染（字幕/截图按时间交错）。
 *
 * 关键数据流：原始采样帧 + 字幕区间 → selectFrames → buildSequence
 * → 交错文本 + 图片顺序，交给模型。
 *
 * 不可违反的约束：
 *   - 字幕是连续区间，截图是离散时刻；不要求一一对应，但必须同一条媒体时间轴。
 *   - 关键截图必须先落盘成功才允许出现在返回结果里（frames 只含 path 有效项）。
 *   - 有字幕时**不排除**中间帧——板书推导恰恰在中间。
 *   - 累计变化检测用于识别缓慢板书，不能只看单帧差值。
 */

/** 首帧 + 关键变化帧 + 末帧。中段帧按累计变化与稳定度挑，不看有没有字幕。 */
const MAX_FRAMES = 5;

/**
 * 帧评分：越靠后权重略高（推导通常在后半段收敛），
 * 但必须有足够变化才入选，避免选到几乎相同的画面。
 */
function scoreFrame(prev, frame) {
  const changed = Array.isArray(frame?.feature) && Array.isArray(prev?.feature)
    ? frame.feature.reduce((sum, v, i) => sum + Math.abs(v - prev.feature[i]), 0) / (frame.feature.length || 1)
    : 0;
  return changed;
}

/** 特征长度不一致时不可比；返回 Infinity 让调用方保留两帧，绝不误合并。 */
function featureDistance(prev, frame) {
  if (!Array.isArray(prev?.feature) || !Array.isArray(frame?.feature)) return Infinity;
  if (!prev.feature.length || prev.feature.length !== frame.feature.length) return Infinity;
  return scoreFrame(prev, frame);
}

/**
 * @role 合并画面几乎相同的采样帧；字节不同但视觉没变的截图不应占模型名额。
 * @invariant 只合并 feature 长度一致且平均绝对差 <= threshold 的帧；sourceTimes 全部保留，
 *   代表帧取最早时间，后续取证仍能追到每一次真实采样。
 * @boundary 这不是感知哈希：feature 是低分辨率平均亮度，阈值必须用真实课堂帧校准；
 *   没有 feature 的帧一律不合并。
 */
function dedupeSamplesByFeature(samples, { threshold = 1.5 } = {}) {
  const limit = Number.isFinite(threshold) ? Math.max(0, threshold) : 1.5;
  const groups = [];
  for (const sample of Array.isArray(samples) ? samples : []) {
    if (!sample) continue;
    const times = [
      ...(Array.isArray(sample.sourceTimes) ? sample.sourceTimes : []),
      sample.t,
    ].filter((time) => Number.isSafeInteger(time) && time >= 0);
    const sourceTimes = [...new Set(times)].sort((a, b) => a - b);

    const near = groups.find((group) => featureDistance(group, sample) <= limit);
    if (near) {
      near.sourceTimes = [...new Set([...near.sourceTimes, ...sourceTimes])].sort((a, b) => a - b);
      near.t = near.sourceTimes[0] ?? near.t;
      // 代表帧取**这一组里最后出现的那张画面**：切换/书写瞬间的采样常常是
      // 过渡态（淡入、模糊、板书没写完），同一组里越靠后的越接近稳定画面。
      // 时间锚仍用最早出现时刻，保证"这张图属于哪一段"不漂。
      if (sample.dataUrl) near.dataUrl = sample.dataUrl;
      if (Array.isArray(sample.feature)) near.feature = sample.feature;
      continue;
    }
    groups.push({
      ...sample,
      t: sourceTimes[0] ?? sample.t,
      sourceTimes: sourceTimes.length ? sourceTimes : [sample.t],
    });
  }
  return groups.sort((a, b) => a.t - b.t);
}

/**
 * Hash the actual bytes represented by a data URL. AssetStore uses SHA-256 on
 * the saved bytes too, so this identity matches the persisted frame identity.
 * Invalid/non-base64 input is hashed as text rather than collapsed to empty bytes.
 */
function frameContentHash(dataUrl) {
  const value = String(dataUrl || '');
  const match = /^data:[^,]*;base64,([\s\S]*)$/i.exec(value);
  let bytes;
  if (match) {
    const payload = match[1].replace(/\s/g, '');
    const valid = payload.length > 0
      && /^[a-z0-9+/]*={0,2}$/i.test(payload)
      && payload.length % 4 !== 1;
    bytes = valid ? Buffer.from(payload, 'base64') : Buffer.from(value, 'utf8');
    if (!bytes.length) bytes = Buffer.from(value, 'utf8');
  } else {
    bytes = Buffer.from(value, 'utf8');
  }
  return createHash('sha256').update(bytes).digest('hex');
}

/**
 * Group byte-identical frames before they are persisted or sent for analysis.
 * A single representative carries every original timestamp; it is not a
 * license to erase distinct capture moments from the evidence timeline.
 */
function dedupeSamplesByContent(samples) {
  const groups = new Map();
  for (const sample of samples) {
    const sha256 = frameContentHash(sample.dataUrl);
    const times = [
      ...(Array.isArray(sample.sourceTimes) ? sample.sourceTimes : []),
      sample.t,
    ].filter((time) => Number.isSafeInteger(time) && time >= 0);

    const existing = groups.get(sha256);
    if (existing) {
      existing.sourceTimes = [...new Set([...existing.sourceTimes, ...times])].sort((a, b) => a - b);
      existing.t = existing.sourceTimes[0];
      continue;
    }

    const sourceTimes = [...new Set(times)].sort((a, b) => a - b);
    groups.set(sha256, {
      ...sample,
      t: sourceTimes[0] ?? sample.t,
      sha256,
      sourceTimes: sourceTimes.length ? sourceTimes : [sample.t],
    });
  }
  return [...groups.values()].sort((a, b) => a.t - b.t);
}

function selectedFrame(frame, role) {
  return {
    t: frame.t,
    dataUrl: frame.dataUrl,
    sha256: frame.sha256,
    sourceTimes: frame.sourceTimes.slice(),
    role,
  };
}

/**
 * 挑选要送进模型的帧。
 *
 * @param {Array<{t:number,dataUrl?:string,feature?:number[]}>} samples 窗口内全部采样
 * @param {object} [options]
 * @param {number} [options.maxFrames]
 * @param {number} [options.minChange] 中段帧的最小变化阈值
 * @returns {Array<{t:number,dataUrl?:string,role:'start'|'change'|'end'}>}
 */
function selectFrames(samples, options = {}) {
  const maxFrames = Math.min(MAX_FRAMES, Math.max(2, options.maxFrames ?? MAX_FRAMES));
  const minChange = Number.isFinite(options.minChange) ? options.minChange : 1.5;
  const usable = dedupeSamplesByFeature(
    dedupeSamplesByContent((samples || []).filter((s) => s && Number.isFinite(s.t) && s.dataUrl)),
    { threshold: options.nearDuplicateThreshold },
  );
  if (!usable.length) return [];
  if (usable.length === 1) return [selectedFrame(usable[0], 'start')];

  const first = usable[0];
  const last = usable[usable.length - 1];
  const selected = [selectedFrame(first, 'start')];

  if (usable.length > 2 && maxFrames > 2) {
    // 累计变化：把窗口起点作为参照，识别"缓慢但已显著改变"的板书
    const scored = usable.slice(1, -1).map((frame, index) => ({
      frame,
      index,
      step: scoreFrame(usable[index], frame),
      cumulative: scoreFrame(first, frame),
    }));
    const picked = scored
      .filter((item) => item.step >= minChange || item.cumulative >= minChange * 2)
      .sort((a, b) => b.cumulative - a.cumulative)
      .slice(0, maxFrames - 2)
      .sort((a, b) => a.frame.t - b.frame.t);
    for (const item of picked) {
      selected.push(selectedFrame(item.frame, 'change'));
    }
  }

  if (last.t !== first.t) selected.push(selectedFrame(last, 'end'));
  return selected;
}

/** 毫秒 → mm:ss.d，用于提示词里给模型看的时间标记。 */
function stamp(ms) {
  const total = Math.max(0, Math.round(Number(ms) || 0));
  const minutes = Math.floor(total / 60000);
  const seconds = Math.floor((total % 60000) / 1000);
  const tenth = Math.floor((total % 1000) / 100);
  return `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}.${tenth}`;
}

/**
 * 按时间交错渲染。截图以占位标记出现，实际图片由调用方按顺序追加，
 * 这样模型能看到"这条字幕之后跟着这张图"的对应关系。
 *
 * 转写（ASR）与字幕在同一时间轴上交错，但**标注方式必须不同**：
 * 字幕是逐句的（有精确起止），转写是整段的（只有覆盖区间）。
 * 若两者都用 `[mm:ss] 字幕：` 的样子，模型会以为自己拿到的是逐句字幕，
 * 于是编出"某一句在第几秒"。因此转写单独用「语音转写（覆盖 A–B）」表述。
 */
function buildSequence({ subtitles = [], frames = [], transcripts = [], range }) {
  const items = [
    ...subtitles.map((cue) => ({ kind: 'SUBTITLE', atMs: cue.startMs, endMs: cue.endMs, text: cue.text, id: cue.id })),
    ...transcripts.map((t) => ({ kind: 'TRANSCRIPT', atMs: t.startMs, endMs: t.endMs, text: t.text, id: t.id })),
    ...frames.map((frame) => ({
      kind: 'FRAME',
      atMs: frame.atMs,
      sourceTimes: Array.isArray(frame.sourceTimes) && frame.sourceTimes.length
        ? [...new Set(frame.sourceTimes.filter((time) => Number.isSafeInteger(time) && time >= 0))].sort((a, b) => a - b)
        : [frame.atMs],
      // 证据 ID 按代表时间点，不是资产哈希；其他出现时间保留在 sourceTimes。
      id: frame.evidenceId ?? frame.id ?? `evidence-frame-${frame.atMs}`,
      label: `截图 ${frame.evidenceId ?? frame.id ?? frame.atMs}`,
    })),
  ].sort((a, b) => a.atMs - b.atMs || (a.kind === 'FRAME' ? 1 : -1));

  const lines = [];
  if (range) lines.push(`片段区间：${stamp(range.startMs)} – ${stamp(range.endMs)}`);
  for (const item of items) {
    if (item.kind === 'SUBTITLE') {
      lines.push(`[${stamp(item.atMs)}] 字幕（${item.id}）：${item.text}`);
    } else if (item.kind === 'TRANSCRIPT') {
      lines.push(`语音转写（${item.id}，覆盖 ${stamp(item.atMs)} – ${stamp(item.endMs)}）：${item.text}`);
    } else {
      const repeatedAt = item.sourceTimes.filter((time) => time !== item.atMs);
      const repeatedNote = repeatedAt.length
        ? `；同一画面还在 ${repeatedAt.map(stamp).join('、')} 出现（图片仅提供一次）`
        : '';
      lines.push(`[${stamp(item.atMs)}] 画面（${item.id}）：见紧随其后的图片${repeatedNote}`);
    }
  }
  return lines.join('\n');
}

/** 证据 ID 顺序，与 buildSequence 中 FRAME 出现顺序一致，用于排列图片。 */
function frameOrderInSequence({ subtitles = [], frames = [], transcripts = [] }) {
  const items = [
    ...subtitles.map((cue) => ({ kind: 'SUBTITLE', atMs: cue.startMs })),
    ...transcripts.map((t) => ({ kind: 'TRANSCRIPT', atMs: t.startMs })),
    ...frames.map((frame) => ({ kind: 'FRAME', atMs: frame.atMs, id: frame.evidenceId ?? frame.id ?? `evidence-frame-${frame.atMs}` })),
  ].sort((a, b) => a.atMs - b.atMs || (a.kind === 'FRAME' ? 1 : -1));
  return items.filter((i) => i.kind === 'FRAME').map((i) => i.id);
}

/**
 * 按证据边界切分（截断恢复用，不按时间等分）。
 *
 * 返回结构必须恒定：无论有没有字幕/转写，都给出
 * left / right / leftRange / rightRange，且 left/right 里
 * subtitles / transcripts / frames 三个键都存在。
 * 早期版本在无字幕时只返回两个 range，调用方读 split.left.subtitles 直接 TypeError，
 * 无字幕课堂（黑板推导）会因此卡死在 generating。
 */
function splitAtEvidenceBoundary({ subtitles = [], frames = [], transcripts = [], range }) {
  if (!range) return null;

  // 完全没有文本证据（纯板书/纯截图段）：退化为中点切，但**结构必须完整**。
  // 这里若返回 null，调用方读 split.left.subtitles 会直接 TypeError，
  // 无字幕课堂会卡死在 generating——这个坑修过一次，不能重新挖回来。
  if (!subtitles.length && !transcripts.length) {
    const mid = Math.floor((range.startMs + range.endMs) / 2);
    return {
      leftRange: { startMs: range.startMs, endMs: mid },
      rightRange: { startMs: mid, endMs: range.endMs },
      left: { subtitles: [], transcripts: [], frames: frames.filter((f) => f.atMs < mid) },
      right: { subtitles: [], transcripts: [], frames: frames.filter((f) => f.atMs >= mid) },
    };
  }

  // 有文本证据时，切点优先按字幕间隙，其次按转写间隙，都没有就按中点。
  let best = null;
  for (let i = 0; i < subtitles.length - 1; i += 1) {
    const gap = subtitles[i + 1].startMs - subtitles[i].endMs;
    if (!best || gap > best.gap) best = { gap, atMs: subtitles[i].endMs };
  }
  if (!best) {
    for (let i = 0; i < transcripts.length - 1; i += 1) {
      const gap = transcripts[i + 1].startMs - transcripts[i].endMs;
      if (!best || gap > best.gap) best = { gap, atMs: transcripts[i].endMs };
    }
  }
  const cut = best?.atMs ?? Math.floor((range.startMs + range.endMs) / 2);

  const leftSubtitles = subtitles.filter((c) => c.endMs <= cut);
  const rightSubtitles = subtitles.filter((c) => c.startMs >= cut);
  const leftTranscripts = transcripts.filter((t) => t.endMs <= cut);
  const rightTranscripts = transcripts.filter((t) => t.startMs >= cut);
  const leftFrames = frames.filter((f) => f.atMs < cut);
  const rightFrames = frames.filter((f) => f.atMs >= cut);

  // 切点两侧都要有文本证据才算"按证据边界切"。
  // 只有一侧有文本时切开，等于把那侧的内容劈成两半、另一侧退化成纯截图，
  // 于是本来能写的一段讲解被降级。此时返回 null，由调用方转人工处理。
  const leftHasText = leftSubtitles.length > 0 || leftTranscripts.length > 0;
  const rightHasText = rightSubtitles.length > 0 || rightTranscripts.length > 0;
  if (!leftHasText || !rightHasText) return null;

  return {
    leftRange: { startMs: range.startMs, endMs: cut },
    rightRange: { startMs: cut, endMs: range.endMs },
    left: { subtitles: leftSubtitles, transcripts: leftTranscripts, frames: leftFrames },
    right: { subtitles: rightSubtitles, transcripts: rightTranscripts, frames: rightFrames },
  };
}

module.exports = {
  MAX_FRAMES,
  selectFrames,
  buildSequence,
  frameOrderInSequence,
  splitAtEvidenceBoundary,
  stamp,
  scoreFrame,
  featureDistance,
  dedupeSamplesByFeature,
};
