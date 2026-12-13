'use strict';

/**
 * Wikimedia Commons image search (a stable source for external reference images).
 *
 * Why this provider: DeepSeek web search twice returned "found pages but no images" on real course
 * samples; Commons offers direct image URLs plus per-image license metadata, which closes the gap
 * where external images never downloaded successfully.
 *
 * Data flow:
 *   search({query, limit}) → Commons API(generator=search, namespace=6)
 *     → parseCommonsResponse(json) → [{title,pageUrl,imageUrl,width,height,mime,author,licenseText,licenseUrl}]
 *     → external-image-coordinator verifies license, size, and download for each image
 *
 * Constraints:
 *   - Uses only the official commons.wikimedia.org API and direct image URLs from upload.wikimedia.org;
 *     both hosts are in the default allowlist.
 *   - An unparsable license stays empty, so domain/image-license.js reports unknown instead of guessing.
 *   - A network failure returns a structured failure and never throws into the UI.
 */

const https = require('node:https');

const API_HOST = 'commons.wikimedia.org';
const API_PATH = '/w/api.php';
const LICENSE_KEYS = ['LicenseShortName', 'License', 'UsageTerms'];
const LICENSE_URL_KEYS = ['LicenseUrl', 'LicenseUrlShort'];
const AUTHOR_KEYS = ['Artist', 'Attribution'];

function stripHtml(value) {
  return String(value || '')
    .replace(/<[^>]*>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\s+/g, ' ')
    .trim();
}

function firstMeta(meta, keys) {
  for (const key of keys) {
    const raw = meta?.[key]?.value;
    const text = stripHtml(raw);
    if (text) return text;
  }
  return '';
}

function metaUrl(meta, keys) {
  for (const key of keys) {
    const text = stripHtml(meta?.[key]?.value);
    if (/^https?:\/\//i.test(text)) return text;
  }
  return '';
}

function mimeFromUrl(url) {
  const match = /\.([a-z0-9]+)(?:[?#]|$)/i.exec(String(url || ''));
  const ext = (match?.[1] || '').toLowerCase();
  if (ext === 'png') return 'image/png';
  if (ext === 'jpg' || ext === 'jpeg') return 'image/jpeg';
  if (ext === 'webp') return 'image/webp';
  if (ext === 'svg') return 'image/svg+xml';
  return '';
}

/**
 * The coordinator rewrites the query as `<topic> (site:commons.wikimedia.org OR …)` for web search
 * engines; the Commons API treats site: as a plain keyword and returns unrelated pages, so only the
 * topic itself is kept.
 */
function stripSiteFilters(text) {
  let out = String(text || '');
  // The coordinator truncates at 128 characters and parentheses may be unbalanced, so drop
  // everything from the first "(site:".
  const cutoff = out.search(/\(\s*site:/i);
  if (cutoff >= 0) out = out.slice(0, cutoff);
  return out
    .replace(/\bsite:\S+/gi, ' ')
    .replace(/[()]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * The planner appends a Chinese intent word to the query. Commons is an English-first media library,
 * and mixing in Chinese words turns a query that would otherwise hit into zero results. When Latin
 * words are present only the Latin part is searched; without any, the query passes through unchanged
 * so the caller can decide whether to give up.
 */
function latinQueryOnly(text) {
  const cleaned = String(text || '');
  if (!/[A-Za-z]{3}/.test(cleaned)) return cleaned;
  const latin = cleaned.replace(/[\u3400-\u9fff\uf900-\ufaff]+/g, ' ').replace(/\s+/g, ' ').trim();
  // Keep only a Latin part that still looks like a query: at least two words or 8 characters.
  // Otherwise a mixed query would be cut down to a meaningless "NPN".
  const words = latin.split(/\s+/).filter(Boolean);
  return (words.length >= 2 || latin.length >= 8) ? latin : cleaned;
}

/**
 * Converts the Commons API JSON into the shared search entry shape.
 * Pure function, so license and field mapping stay testable against fixed fixtures.
 */
function parseCommonsResponse(payload, limit = 10) {
  const pages = payload?.query?.pages;
  if (!pages || typeof pages !== 'object') return [];
  const results = [];
  for (const page of Object.values(pages)) {
    const info = Array.isArray(page?.imageinfo) ? page.imageinfo[0] : null;
    if (!info?.url) continue;
    const meta = info.extmetadata || {};
    const imageUrl = String(info.thumburl || info.url || '');
    const width = Number(info.thumbwidth || info.width) || 0;
    const height = Number(info.thumbheight || info.height) || 0;
    const mime = mimeFromUrl(imageUrl);
    // The downloader accepts only PNG/JPEG/WebP; offering GIF or SVG originals downloads once and then fails.
    if (!['image/png', 'image/jpeg', 'image/webp'].includes(mime)) continue;
    const licenseText = firstMeta(meta, LICENSE_KEYS);
    const licenseUrl = metaUrl(meta, LICENSE_URL_KEYS);
    results.push({
      title: stripHtml(info?.extmetadata?.ObjectName?.value) || String(page?.title || '').replace(/^File:/, ''),
      pageUrl: String(info.descriptionurl || `https://${API_HOST}/wiki/${encodeURIComponent(String(page?.title || ''))}`),
      imageUrl,
      width,
      height,
      mime,
      author: firstMeta(meta, AUTHOR_KEYS),
      licenseText,
      licenseUrl,
      provider: 'wikimedia',
    });
    if (results.length >= limit) break;
  }
  return results;
}

function getJson(url, { timeoutMs = 12000 } = {}) {
  return new Promise((resolve) => {
    let settled = false;
    const done = (value) => { if (!settled) { settled = true; resolve(value); } };
    let req;
    try {
      req = https.get(url, {
        headers: {
          'User-Agent': 'VideoMargin/0.4 (personal study notes; contact: local)',
          Accept: 'application/json',
        },
      }, (res) => {
        if (res.statusCode !== 200) { res.resume(); return done({ ok: false, code: 'HTTP', reason: `Commons 返回 ${res.statusCode}` }); }
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          try { done({ ok: true, json: JSON.parse(Buffer.concat(chunks).toString('utf8')) }); }
          catch (_) { done({ ok: false, code: 'BAD_PAYLOAD', reason: 'Commons 返回的不是合法 JSON' }); }
        });
      });
    } catch (_) {
      return done({ ok: false, code: 'NETWORK', reason: 'Commons 请求无法发出' });
    }
    req.setTimeout(timeoutMs, () => { req.destroy(); done({ ok: false, code: 'TIMEOUT', reason: 'Commons 请求超时' }); });
    req.on('error', () => done({ ok: false, code: 'NETWORK', reason: 'Commons 请求失败' }));
  });
}

function createWikimediaImageSearch({ timeoutMs = 12000, requestJson = null } = {}) {
  return {
    provider: 'wikimedia',
    async search({ query, limit = 5 } = {}) {
      const text = latinQueryOnly(stripSiteFilters(query));
      if (!text) return { ok: false, code: 'INVALID_QUERY', reason: '检索词为空，不发请求' };
      const capped = Math.max(1, Math.min(20, Number(limit) || 5));
      const params = new URLSearchParams({
        action: 'query',
        format: 'json',
        origin: '*',
        generator: 'search',
        gsrnamespace: '6',
        gsrlimit: String(capped),
        gsrsearch: `${text} filetype:bitmap`,
        prop: 'imageinfo',
        iiprop: 'url|extmetadata|size',
        iiurlwidth: '1200',
      });
      const url = `https://${API_HOST}${API_PATH}?${params.toString()}`;
      // Obsidian requestUrl uses the Chromium network stack (including the system proxy);
      // plain Node https ignores the proxy here and fails straight into a NETWORK error.
      const fetched = typeof requestJson === 'function'
        ? await (async () => {
          try {
            const json = await requestJson(url);
            return { ok: true, json };
          } catch (error) {
            return { ok: false, code: 'NETWORK', reason: `Commons 请求失败：${error?.message ?? error}` };
          }
        })()
        : await getJson(url, { timeoutMs });
      if (!fetched.ok) return fetched;
      const results = parseCommonsResponse(fetched.json, capped);
      if (!results.length) return { ok: false, code: 'EMPTY', reason: `Commons 没有搜到「${text}」的位图` };
      return { ok: true, results, provider: 'wikimedia' };
    },
  };
}

module.exports = {
  createWikimediaImageSearch,
  parseCommonsResponse,
  stripHtml,
  stripSiteFilters,
  latinQueryOnly,
};
