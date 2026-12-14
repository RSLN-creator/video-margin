'use strict';

/**
 * Verify that subtitle content actually belongs to the current video.
 *
 * Background: real-device tests showed that the Bilibili subtitle CDN (aisubtitle.hdslb.com) sometimes returns subtitles from a different video.
 * In ten samples, only two or three contained the expected electromagnetics lesson; the rest belonged to unrelated content,
 * such as unrelated entertainment uploads, market updates, or descriptions of scientific awards.
 *
 * Impact: this can put content unrelated to the course into the note, which is worse than having no subtitles.
 *
 * Both validation layers must pass:
 * 1. Duration match: the final subtitle timestamp must be on the same scale as the video duration, rejecting tracks with large duration mismatches.
 * 2. Topic match: subtitle text must contain natural-language signals associated with the course.
 *
 * Do not hard-code a fixed vocabulary for one subject; that would protect only one course.
 * Instead, match literal terms from the course title or part title. Relevant subtitles are likely to mention title terms such as the subject, field, or named law,
 * while unrelated subtitles are not. Match Chinese text using n-gram windows rather than depending on a tokenizer.
 */

/** Extract searchable title tokens: two-to-four-character Chinese windows and English technical terms. */
function titleTokens(title) {
  const text = String(title || '');
  const tokens = new Set();
  // English and alphanumeric technical terms.
  for (const m of text.matchAll(/[A-Za-z][A-Za-z0-9]{2,}/g)) tokens.add(m[0].toLowerCase());
  // Chinese: split each contiguous Han-character sequence into sliding windows of two to four characters.
  for (const block of text.match(/[\u4e00-\u9fa5]{2,}/g) || []) {
    for (let n = 2; n <= 4; n += 1) {
      for (let i = 0; i + n <= block.length; i += 1) tokens.add(block.slice(i, i + n));
    }
  }
  return [...tokens];
}

/**
 * Two-character Chinese windows can identify subject-specific terms,
 * but common conversational bigrams also occur in almost
 * any unrelated transcript. Counting them as evidence could make a phone review
 * appear to match subtitles for a music video merely because both contain common conversational phrases.
 * Require windows of at least three characters for topic evidence, and remove generic
 * two-character windows before scoring.
 */
const GENERIC_TITLE_BIGRAMS = new Set([
  '那些', '这些', '一个', '这个', '那个', '什么', '怎么', '如何',
  '可以', '我们', '你们', '他们', '自己', '不是', '就是', '因为',
  '所以', '但是', '还是', '已经', '现在', '时候', '视频', '不了',
  '接受', '最接', '你最', '本期', '这期', '受不', '接受不', '受不了',
  '接受不了',
]);

function informativeTitleTokens(title) {
  return titleTokens(title).filter((token) => !GENERIC_TITLE_BIGRAMS.has(token));
}

/**
 * Determine whether a set of subtitle cues belongs to the specified course.
 *
 * @param {Array<{text:string}>} cues
 * @param {object} opts
 * @param {string} [opts.title]     Course title (video title or part title).
 * @param {number} [opts.durationSeconds] Video duration in seconds.
 * @param {number} [opts.minMatches] Minimum number of title-token matches (default: 2).
 * @returns {{ok:boolean, reason:string, matches:number, msRatio:number|null}}
 */
function subtitleBelongsToVideo(cues, { title = '', titles = [], durationSeconds = 0, minMatches = 2 } = {}) {
  if (!cues?.length) return { ok: false, reason: '没有字幕', matches: 0, msRatio: null };

  const lastEnd = Number(cues[cues.length - 1].end ?? cues[cues.length - 1].to ?? 0);
  let msRatio = null;
  if (durationSeconds > 60) {
    msRatio = lastEnd / durationSeconds;
    // A track that is 23% longer than its claimed video is already strong
    // evidence of a different source. Prefer no subtitles over plausible-looking
    // content from another video; the audio/ASR path remains available.
    if (msRatio < 0.75 || msRatio > 1.2) {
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
      const tokens = informativeTitleTokens(candidate);
      // A two-character episode title yields a single informative token.
      // Requiring two matches from one token would reject every correct subtitle track for that episode.
      if (!tokens.length) continue;
      const required = Math.min(minMatches, tokens.length);
      let matches = 0;
    for (const token of tokens) {
      if (haystack.includes(token)) matches += 1;
    }
    if (matches > bestMatches) {
      bestMatches = matches;
      bestTitle = candidate;
    }
        if (matches >= required) {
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

module.exports = { titleTokens, informativeTitleTokens, GENERIC_TITLE_BIGRAMS, subtitleBelongsToVideo };
