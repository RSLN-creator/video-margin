'use strict';

/**
 * 字幕内容属于这个视频的核验。
 *
 * 背景：B 站字幕 CDN（aisubtitle.hdslb.com）真机实测会返回**别的视频**的字幕。
 * 10 次采样里只有 2–3 次是正确的电磁场课内容，其余是"离谱投稿第七集"
 * "最近一周的行情""作为科学界小有分量的奖项"等完全无关内容。
 *
 * 危害：这类错误会让笔记写下与课程无关的内容，比没有字幕严重得多。
 *
 * 判据（两层，都要过）：
 *   1. 时长吻合：字幕最大时间戳应与视频时长同量级（挡掉时长差很远的串台）。
 *   2. 主题吻合：字幕文本里应出现该课程的自然语言信号词。
 *
 * 第 2 条不能靠固定词表硬编码某门课——那只能防一门课。
 * 改用"与课程标题/分P名的字面共现"：正确字幕会提到标题里的词（电磁场、静电场、高斯…），
 * 串台字幕不会。中文按二元片段匹配，避免依赖分词。
 */

/** 从标题里抽出可用的关键词片段（2–4 字的中文块 + 英文术语）。 */
function titleTokens(title) {
  const text = String(title || '');
  const tokens = new Set();
  // 英文/数字术语
  for (const m of text.matchAll(/[A-Za-z][A-Za-z0-9]{2,}/g)) tokens.add(m[0].toLowerCase());
  // 中文：把连续汉字段切成 2–4 字的滑动窗口
  for (const block of text.match(/[\u4e00-\u9fa5]{2,}/g) || []) {
    for (let n = 2; n <= 4; n += 1) {
      for (let i = 0; i + n <= block.length; i += 1) tokens.add(block.slice(i, i + n));
    }
  }
  return [...tokens];
}

/**
 * 判定一批字幕是否属于该课程。
 *
 * @param {Array<{text:string}>} cues
 * @param {object} opts
 * @param {string} [opts.title]     课程标题（视频标题或分P名）
 * @param {number} [opts.durationSeconds] 视频时长
 * @param {number} [opts.minMatches] 至少命中几个标题片段（默认 2）
 * @returns {{ok:boolean, reason:string, matches:number, msRatio:number|null}}
 */
function subtitleBelongsToVideo(cues, { title = '', titles = [], durationSeconds = 0, minMatches = 2 } = {}) {
  if (!cues?.length) return { ok: false, reason: '没有字幕', matches: 0, msRatio: null };

  const lastEnd = Number(cues[cues.length - 1].end ?? cues[cues.length - 1].to ?? 0);
  let msRatio = null;
  if (durationSeconds > 60) {
    msRatio = lastEnd / durationSeconds;
    if (msRatio < 0.5 || msRatio > 1.5) {
      return { ok: false, reason: `字幕跨度 ${Math.round(lastEnd)}s 与视频时长 ${durationSeconds}s 不符`, matches: 0, msRatio };
    }
  }

  const candidates = [...new Set([title, ...(Array.isArray(titles) ? titles : [])]
    .map((value) => String(value || '').trim())
    .filter((value) => value
      && !/^https?:\/\//i.test(value)
      && !/^(?:www\.)?bilibili\.com\//i.test(value)
      && value !== '未命名视频'))];
  if (!candidates.length) {
    return { ok: false, reason: '缺少可信的视频标题，无法核验字幕归属', matches: 0, msRatio };
  }

  const haystack = cues.map((c) => String(c.text || '')).join('\n').toLowerCase();
  let bestMatches = 0;
  let bestTitle = '';
  for (const candidate of candidates) {
    const tokens = titleTokens(candidate);
    let matches = 0;
    for (const token of tokens) {
      if (haystack.includes(token)) matches += 1;
    }
    if (matches > bestMatches) {
      bestMatches = matches;
      bestTitle = candidate;
    }
    if (matches >= minMatches) {
      return { ok: true, reason: '', matches, msRatio, matchedTitle: candidate };
    }
  }

  return {
    ok: false,
    reason: `字幕内容与当前视频/分P标题无足够共现词（最佳命中 ${bestMatches}/${minMatches}），判为错取`,
    matches: bestMatches,
    msRatio,
    matchedTitle: bestTitle,
  };
}

module.exports = { titleTokens, subtitleBelongsToVideo };
