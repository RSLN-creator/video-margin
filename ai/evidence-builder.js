'use strict';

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
  const usable = (samples || []).filter((s) => s && Number.isFinite(s.t) && s.dataUrl);
  if (!usable.length) return [];
  if (usable.length === 1) return [{ t: usable[0].t, dataUrl: usable[0].dataUrl, role: 'start' }];

  const first = usable[0];
  const last = usable[usable.length - 1];
  const selected = [{ t: first.t, dataUrl: first.dataUrl, role: 'start' }];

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
      selected.push({ t: item.frame.t, dataUrl: item.frame.dataUrl, role: 'change' });
    }
  }

  if (last.t !== first.t) selected.push({ t: last.t, dataUrl: last.dataUrl, role: 'end' });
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
 */
function buildSequence({ subtitles = [], frames = [], range }) {
  const items = [
    ...subtitles.map((cue) => ({ kind: 'SUBTITLE', atMs: cue.startMs, endMs: cue.endMs, text: cue.text, id: cue.id })),
    ...frames.map((frame) => ({
      kind: 'FRAME',
      atMs: frame.atMs,
      // 证据 ID 按时间点，不是资产哈希——同一画面在不同时刻是两次证据
      id: frame.evidenceId ?? frame.id ?? `evidence-frame-${frame.atMs}`,
      label: `截图 ${frame.evidenceId ?? frame.id ?? frame.atMs}`,
    })),
  ].sort((a, b) => a.atMs - b.atMs || (a.kind === 'FRAME' ? 1 : -1));

  const lines = [];
  if (range) lines.push(`片段区间：${stamp(range.startMs)} – ${stamp(range.endMs)}`);
  for (const item of items) {
    if (item.kind === 'SUBTITLE') {
      lines.push(`[${stamp(item.atMs)}] 字幕（${item.id}）：${item.text}`);
    } else {
      lines.push(`[${stamp(item.atMs)}] 画面（${item.id}）：见紧随其后的图片`);
    }
  }
  return lines.join('\n');
}

/** 证据 ID 顺序，与 buildSequence 中 FRAME 出现顺序一致，用于排列图片。 */
function frameOrderInSequence({ subtitles = [], frames = [] }) {
  const items = [
    ...subtitles.map((cue) => ({ kind: 'SUBTITLE', atMs: cue.startMs })),
    ...frames.map((frame) => ({ kind: 'FRAME', atMs: frame.atMs, id: frame.evidenceId ?? frame.id ?? `evidence-frame-${frame.atMs}` })),
  ].sort((a, b) => a.atMs - b.atMs || (a.kind === 'FRAME' ? 1 : -1));
  return items.filter((i) => i.kind === 'FRAME').map((i) => i.id);
}

/**
 * 按证据边界切分（截断恢复用，不按时间等分）。
 *
 * 返回结构必须恒定：无论有没有字幕，都给出 left / right / leftRange / rightRange。
 * 早期版本在无字幕时只返回两个 range，调用方读 split.left.subtitles 直接 TypeError，
 * 无字幕课堂（黑板推导）会因此卡死在 generating。
 */
function splitAtEvidenceBoundary({ subtitles = [], frames = [], range }) {
  if (!range) return null;
  if (!subtitles.length) {
    const mid = Math.floor((range.startMs + range.endMs) / 2);
    return {
      leftRange: { startMs: range.startMs, endMs: mid },
      rightRange: { startMs: mid, endMs: range.endMs },
      left: { subtitles: [], frames: frames.filter((f) => f.atMs < mid) },
      right: { subtitles: [], frames: frames.filter((f) => f.atMs >= mid) },
    };
  }
  let best = null;
  for (let i = 0; i < subtitles.length - 1; i += 1) {
    const gap = subtitles[i + 1].startMs - subtitles[i].endMs;
    if (!best || gap > best.gap) best = { gap, atMs: subtitles[i].endMs };
  }
  const cut = best?.atMs ?? Math.floor((range.startMs + range.endMs) / 2);
  const leftSubtitles = subtitles.filter((c) => c.endMs <= cut);
  const rightSubtitles = subtitles.filter((c) => c.startMs >= cut);
  const leftFrames = frames.filter((f) => f.atMs < cut);
  const rightFrames = frames.filter((f) => f.atMs >= cut);
  // 切点两侧必须都有证据才叫"按证据边界切"，否则返回 null 由调用方转人工处理
  if (!leftSubtitles.length || !rightSubtitles.length) return null;
  return {
    leftRange: { startMs: range.startMs, endMs: cut },
    rightRange: { startMs: cut, endMs: range.endMs },
    left: { subtitles: leftSubtitles, frames: leftFrames },
    right: { subtitles: rightSubtitles, frames: rightFrames },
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
};
