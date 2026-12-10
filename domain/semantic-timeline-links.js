'use strict';

function pageOrdinal(value) {
  const match = /^p?(\d+)$/i.exec(String(value ?? '').trim());
  if (!match) return null;
  const ordinal = Number(match[1]);
  return Number.isSafeInteger(ordinal) && ordinal > 0 ? ordinal : null;
}

function playbackTarget(entry, anchor = null) {
  if (!entry || typeof entry !== 'object') return null;
  const startMs = Number.isSafeInteger(anchor?.startMs) ? anchor.startMs : entry.startMs;
  if (!Number.isSafeInteger(startMs) || startMs < 0) return null;

  if (entry.provider === 'bilibili') {
    const bvid = /^BV[0-9A-Za-z]{10}$/.test(String(entry.videoId ?? '')) ? entry.videoId : null;
    const page = pageOrdinal(entry.pageId);
    // A BVID without a stable P identity is not enough to promise exact playback.
    if (!bvid || page === null) return null;
    const url = new URL('https://www.bilibili.com/video/' + bvid + '/');
    url.searchParams.set('p', String(page));
    if (startMs > 0) {
      // Bilibili's t parameter is seconds; retain fractional seconds instead of
      // silently rounding every transcript/frame anchor down to a whole second.
      const seconds = Number((startMs / 1000).toFixed(3));
      url.searchParams.set('t', String(seconds));
    }
    return { kind: 'bilibili', url: url.href, startMs };
  }

  if (entry.provider === 'vault') {
    const sourceKey = String(entry.sourceKey ?? '');
    if (!sourceKey.startsWith('vault:')) return null;
    const path = sourceKey.slice('vault:'.length).trim();
    if (!path || path.startsWith('/') || path.includes('\\')
      || path.split('/').some((part) => !part || part === '.' || part === '..')) return null;
    return { kind: 'file', path, position: startMs / 1000, startMs };
  }

  return null;
}

function formatMediaTime(value) {
  const totalSeconds = Math.floor(Math.max(0, Number(value) || 0) / 1000);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  const pad = (number) => String(number).padStart(2, '0');
  return hours
    ? hours + ':' + pad(minutes) + ':' + pad(seconds)
    : pad(minutes) + ':' + pad(seconds);
}

module.exports = {
  pageOrdinal,
  playbackTarget,
  formatMediaTime,
};
