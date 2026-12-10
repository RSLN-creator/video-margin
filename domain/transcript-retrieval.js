'use strict';

const STOP_TERMS = new Set([
  '我们', '你们', '他们', '这个', '那个', '这些', '那些', '然后', '所以', '因为',
  '如果', '就是', '可以', '一个', '一种', '其中', '进行', '那么', '这样', '它们',
  '不是', '没有', '需要', '通过', '对于', '关于', '以及', '或者', '但是', '而且',
  '这里', '那里', '什么', '怎么', '如何', '比较', '相关', '问题',
]);

function pageOrdinal(value) {
  const match = /^p?(\d+)$/i.exec(String(value ?? '').trim());
  return match ? Number(match[1]) : null;
}

function tokenize(value) {
  const normalized = String(value ?? '').normalize('NFKC').toLowerCase();
  const terms = [];
  for (const match of normalized.matchAll(/[\p{Script=Han}]+|[a-z0-9]+/gu)) {
    const chunk = match[0];
    if (/^[\p{Script=Han}]+$/u.test(chunk)) {
      if (chunk.length === 1) {
        if (!STOP_TERMS.has(chunk)) terms.push(chunk);
        continue;
      }
      for (let i = 0; i < chunk.length - 1; i += 1) {
        const term = chunk.slice(i, i + 2);
        if (!STOP_TERMS.has(term)) terms.push(term);
      }
    } else if (chunk.length > 1 || !STOP_TERMS.has(chunk)) {
      terms.push(chunk);
    }
  }
  return terms;
}

function normalizedText(value) {
  return String(value ?? '').normalize('NFKC').replace(/\s+/g, ' ').trim().toLowerCase();
}

function sourceKeyOf(media) {
  return String(media?.sourceKey ?? '');
}

function isHistoricalEntry(entry, media, range, currentRanges = []) {
  if (!entry || !media || !range) return false;
  if (entry.provider !== media.provider) return false;
  if (media.provider === 'bilibili') {
    if (!media.videoId || entry.videoId !== media.videoId) return false;
    const currentPage = pageOrdinal(media.pageId);
    const entryPage = pageOrdinal(entry.pageId);
    // A page-less identity cannot safely establish cross-part order.
    if (currentPage === null || entryPage === null) {
      const overlapsCurrent = currentRanges.some((current) => (
        entry.startMs < current.endMs && entry.endMs > current.startMs
      ));
      return entry.sourceKey === sourceKeyOf(media)
        && !overlapsCurrent
        && entry.endMs <= range.startMs;
    }
    if (entryPage < currentPage) return true;
    if (entryPage > currentPage) return false;
    const overlapsCurrent = currentRanges.some((current) => (
      entry.startMs < current.endMs && entry.endMs > current.startMs
    ));
    return !overlapsCurrent && entry.endMs <= range.startMs;
  }
  // Local media and other providers have one media timeline per source identity.
  const overlapsCurrent = currentRanges.some((current) => (
    entry.startMs < current.endMs && entry.endMs > current.startMs
  ));
  return entry.sourceKey === sourceKeyOf(media)
    && !overlapsCurrent
    && entry.endMs <= range.startMs;
}

function formatTime(ms) {
  const seconds = Math.floor(Math.max(0, ms) / 1000);
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  const rest = seconds % 60;
  const pad = (value) => String(value).padStart(2, '0');
  return hours > 0
    ? String(hours) + ':' + pad(minutes) + ':' + pad(rest)
    : pad(minutes) + ':' + pad(rest);
}

function mediaLabel(entry) {
  const page = pageOrdinal(entry.pageId);
  const part = page === null ? '' : 'P' + page + ' ';
  return part + formatTime(entry.startMs) + '–' + formatTime(entry.endMs);
}

function queryWeights(currentText, contextText) {
  const weights = new Map();
  for (const term of tokenize(currentText)) {
    weights.set(term, Math.min(3, (weights.get(term) || 0) + 2));
  }
  for (const term of tokenize(contextText)) {
    weights.set(term, Math.min(3, (weights.get(term) || 0) + 0.35));
  }
  return weights;
}

/**
 * @role Score all supplied historical candidates with BM25.
 * @stats Compute document frequency and average length over the full input before ranking.
 * @invariant Keep k1/b and query weights; do not preselect Top-K before corpus statistics.
 */
function scoreDocuments(entries, weights) {
  const docs = [];
  const documentFrequency = new Map();
  let totalLength = 0;

  for (const entry of entries) {
    const tokens = tokenize(entry.text);
    const frequencies = new Map();
    for (const token of tokens) frequencies.set(token, (frequencies.get(token) || 0) + 1);

    const length = tokens.length;
    totalLength += length;
    for (const term of frequencies.keys()) {
      documentFrequency.set(term, (documentFrequency.get(term) || 0) + 1);
    }
    docs.push({ entry, tokens, frequencies, length });
  }

  const averageLength = docs.length ? totalLength / docs.length : 0;
  const k1 = 1.2;
  const b = 0.75;
  return docs.map((doc) => {
    let score = 0;
    for (const [term, queryWeight] of weights) {
      const tf = doc.frequencies.get(term) || 0;
      if (!tf) continue;
      const df = documentFrequency.get(term) || 0;
      const idf = Math.log(1 + ((docs.length - df + 0.5) / (df + 0.5)));
      const denominator = tf + k1 * (1 - b + b * (averageLength ? doc.length / averageLength : 0));
      score += queryWeight * idf * ((tf * (k1 + 1)) / denominator);
    }
    return { ...doc, score };
  });
}

function groupDuplicateEvidence(entries) {
  const grouped = new Map();
  for (const entry of entries) {
    const key = [
      entry.sourceKey,
      entry.startMs,
      entry.endMs,
      normalizedText(entry.text),
    ].join('\u0000');
    const current = grouped.get(key);
    if (!current) {
      grouped.set(key, { ...entry, sources: [entry.source], entryIds: entry.id ? [entry.id] : [] });
    } else {
      if (!current.sources.includes(entry.source)) current.sources.push(entry.source);
      if (entry.id && !current.entryIds.includes(entry.id)) current.entryIds.push(entry.id);
    }
  }
  return [...grouped.values()];
}

/**
 * Rank only historical transcript rows that precede the current media position.
 *
 * Candidate scope is already course- and target-note-scoped by the caller's archive
 * query. Current-segment facts remain in the direct evidence sequence, never here.
 */
function retrieveRelevantTranscriptEvidence({
  entries = [],
  media,
  range,
  bundle = {},
  contextText = '',
  currentRanges = null,
  maxResults = 8,
  maxChars = 1800,
} = {}) {
  if (!Array.isArray(entries) || !media || !range
    || !Number.isSafeInteger(range.startMs) || !Number.isSafeInteger(range.endMs)
    || range.endMs <= range.startMs) {
    return { text: '', candidates: 0, selected: 0, usedChars: 0, queryTerms: 0, selectedEntryIds: [], selectedEvidence: [] };
  }

  const currentRows = [
    ...(Array.isArray(bundle.subtitles) ? bundle.subtitles : []),
    ...(Array.isArray(bundle.transcripts) ? bundle.transcripts : []),
  ];
  const currentText = currentRows.map((item) => item?.text || '').join('\n').slice(0, 5000);
  const weights = queryWeights(currentText, String(contextText || '').slice(0, 1800));
  if (!weights.size) {
    return { text: '', candidates: 0, selected: 0, usedChars: 0, queryTerms: 0, selectedEntryIds: [], selectedEvidence: [] };
  }

  const ranges = Array.isArray(currentRanges) && currentRanges.length
    ? currentRanges.filter((item) => Number.isSafeInteger(item?.startMs)
      && Number.isSafeInteger(item?.endMs) && item.endMs > item.startMs)
    : [{ startMs: range.startMs, endMs: range.endMs }];
  const historyStartMs = ranges.length
    ? ranges.reduce((maximum, item) => Math.max(maximum, item.startMs), Number.NEGATIVE_INFINITY)
    : range.startMs;
  const historyRange = { ...range, startMs: historyStartMs };
  const historical = entries.filter((entry) => isHistoricalEntry(entry, media, historyRange, ranges));
  const grouped = groupDuplicateEvidence(historical);
  const scored = scoreDocuments(grouped, weights)
    .filter((item) => item.score > 0)
    .sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      const aPage = pageOrdinal(a.entry.pageId) ?? 0;
      const bPage = pageOrdinal(b.entry.pageId) ?? 0;
      if (aPage !== bPage) return bPage - aPage;
      return b.entry.endMs - a.entry.endMs;
    });

  const cap = Math.max(0, Math.min(20, Math.floor(Number(maxResults) || 0)));
  const charCap = Math.max(0, Math.min(8000, Math.floor(Number(maxChars) || 0)));
  const lines = [];
  const selectedEvidence = [];
  let usedChars = 0;
  for (const item of scored) {
    if (lines.length >= cap || usedChars >= charCap) break;
    const sourceNames = item.entry.sources
      .map((source) => source === 'subtitle' ? '字幕' : 'ASR:' + source)
      .join('+');
    const prefix = '- [' + mediaLabel(item.entry) + '] [' + sourceNames + '] ';
    const remaining = charCap - usedChars - Array.from(prefix).length - 1;
    if (remaining <= 0) break;
    const text = String(item.entry.text).replace(/\s+/g, ' ').trim();
    const characters = Array.from(text);
    const clipped = characters.length > remaining
      ? characters.slice(0, Math.max(0, remaining - 1)).join('') + '…'
      : text;
    const line = prefix + clipped;
    lines.push(line);
    selectedEvidence.push({ entryIds: item.entry.entryIds.slice(), score: item.score });
    usedChars += Array.from(line).length + 1;
  }

  // The prompt builder owns the section heading and evidence-use contract;
  // this helper returns only bounded, source-attributed rows.
  const text = lines.join('\n');

  return {
    text,
    candidates: grouped.length,
    selected: lines.length,
    usedChars: Math.min(charCap, usedChars),
    queryTerms: weights.size,
    // Stable archive IDs allow evaluators to score ranking without parsing prompt text.
    selectedEntryIds: selectedEvidence.flatMap((item) => item.entryIds),
    selectedEvidence,
  };
}

module.exports = {
  pageOrdinal,
  tokenize,
  isHistoricalEntry,
  retrieveRelevantTranscriptEvidence,
};
