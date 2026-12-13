'use strict';

/**
 * Read-only sampling of Bilibili's caption CDN after the fix; no notes are written.
 *
 * This script calls Bilibili's public endpoints directly and applies the checks from `domain/subtitle-verify.js`
 * to **real responses**, measuring how often the fixed flow retrieves the correct captions or rejects incorrect ones.
 *
 * Why this must run against live responses: the 2–3-in-10 failure rate in the handoff was measured **before** the fix.
 * The fix can only be validated with post-fix samples; reusing the old figures would not verify it.
 *
 * It reproduces the decision flow in `main.js:biliSubtitle` instead of calling plugin internals, which would require
 * a live Obsidian webview and an authenticated cookie:
 *   1. Fetch `pages[].cid` and `duration` from the view endpoint.
 *   2. Fetch `subtitle.subtitles[].subtitle_url` from `player/v2`.
 *   3. A URL containing `cid` must match the selected part; a URL without `cid` is unverifiable.
 *   4. Fetch the caption body, then validate it against both duration and title co-occurrence.
 *   5. Retry up to four times when validation fails.
 *
 * Usage: `node tools/subtitle-cdn-sample.cjs [--bv BV1xx] [--rounds 10]`
 */

const https = require('node:https');
const { subtitleBelongsToVideo } = require('../domain/subtitle-verify');

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 '
  + '(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

/** Perform a simple GET and parse JSON; return `null` on failure instead of throwing. */
function getJson(url, { timeoutMs = 8000, headers = {} } = {}) {
  return new Promise((resolve) => {
    let settled = false;
    const done = (value) => { if (!settled) { settled = true; resolve(value); } };
    let req;
    try {
      req = https.get(url, { headers: { 'User-Agent': UA, Referer: 'https://www.bilibili.com', ...headers } }, (res) => {
        if (res.statusCode !== 200) { res.resume(); return done(null); }
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          try { done(JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch { done(null); }
        });
      });
    } catch { return done(null); }
    req.setTimeout(timeoutMs, () => { req.destroy(); done(null); });
    req.on('error', () => done(null));
  });
}

/**
 * Authentication: Bilibili's caption endpoint returns `need_login_subtitle: true` and an empty list to unauthenticated requests.
 * Without authentication, the caption body is unavailable. Sampling therefore needs a cookie; otherwise it can only observe the "no caption track" response.
 *
 * Pass the cookie through an environment variable; **never persist or echo it**:
 *   VM_BILI_COOKIE="SESSDATA=...; bili_jct=..."
 * Set it temporarily in the same shell; it is discarded when sampling ends.
 */
const COOKIE = process.env.VM_BILI_COOKIE || '';
const hasCookie = Boolean(COOKIE);
const authHeaders = () => (hasCookie ? { Cookie: COOKIE } : {});

/** Match the cue mapping in `main.js`: filter entries without text or timestamps. */
function toCues(body) {
  if (!Array.isArray(body?.body)) return [];
  return body.body
    .map((cue) => ({ start: Number(cue.from), end: Number(cue.to), text: String(cue.content || '').trim() }))
    .filter((cue) => Number.isFinite(cue.start) && cue.text);
}

/** Fetch captions for a selected part, including `cid` consistency checks. */
async function fetchTrack({ bvid, cid, url }) {
  if (!url) return { kind: 'no-url' };
  let parsed;
  try { parsed = new URL(url, 'https://www.bilibili.com'); } catch { return { kind: 'bad-url' }; }
  if (parsed.protocol !== 'https:') return { kind: 'bad-protocol' };
  if (!/(^|\.)(bilibili\.com|hdslb\.com|bilivideo\.com)$/.test(parsed.hostname)) return { kind: 'bad-host' };
  const trackCid = Number(parsed.searchParams.get('cid'));
  // If a URL contains a `cid` that does not match the selected part, it is a confirmed cross-part mismatch; without `cid`, the result is unverifiable.
  if (trackCid && trackCid !== cid) return { kind: 'cid-mismatch', trackCid };
  const body = await getJson(parsed.href, { headers: authHeaders() });
  const cues = toCues(body);
  return { kind: cues.length ? 'cues' : 'empty', cues, url: parsed.href, trackCid: trackCid || null };
}

/**
 * Reproduce the refetch logic from `biliSubtitle` and return the full decision trace for this sample.
 *
 * Important: request `player/v2` again on every retry to obtain a fresh `auth_key`.
 * The old implementation fetched the caption body only once, so a cross-part response remained wrong permanently.
 */
async function sampleOnce({ bvid, page, title }) {
  const info = await getJson(`https://api.bilibili.com/x/web-interface/view?bvid=${bvid}`);
  if (info?.code !== 0 || info.data?.bvid !== bvid) return { status: 'info-failed' };
  const pageInfo = (info.data.pages || []).find((p) => Number(p.page) === page);
  const cid = Number(pageInfo?.cid || 0);
  const durationSeconds = Number(pageInfo?.duration) || 0;
  const partTitle = pageInfo?.part || info.data.title || '';
  const verifyTitle = title || partTitle || info.data.title || '';
  if (!cid) return { status: 'no-cid' };

  const trace = [];
  let last = null;

  // Initial attempt plus up to four retries, matching `for (let attempt = 0; attempt < 4; ...)` in `main.js`.
  for (let attempt = 0; attempt <= 4; attempt += 1) {
    const result = await getJson(
      `https://api.bilibili.com/x/player/v2?bvid=${bvid}&cid=${cid}`,
      { headers: authHeaders() },
    );
    if (result?.code !== 0) { trace.push({ attempt, step: 'player-v2-failed' }); continue; }
    const tracks = result.data?.subtitle?.subtitles || [];
    const track = tracks.find((t) => /zh/i.test(t.lan)) || tracks[0];
    if (!track?.subtitle_url) {
      trace.push({ attempt, step: 'no-track', needLogin: Boolean(result.data?.need_login_subtitle) });
      last = { status: 'no-track' };
      continue;
    }
    const fetched = await fetchTrack({ bvid, cid, url: track.subtitle_url });
    if (fetched.kind !== 'cues') { trace.push({ attempt, step: fetched.kind }); last = { status: fetched.kind }; continue; }
    const verdict = subtitleBelongsToVideo(fetched.cues, { title: verifyTitle, durationSeconds });
    trace.push({
      attempt,
      step: 'cues',
      count: fetched.cues.length,
      lastEnd: Math.round(fetched.cues[fetched.cues.length - 1].end),
      ok: verdict.ok,
      matches: verdict.matches,
      reason: verdict.reason,
      trackCid: fetched.trackCid,
    });
    if (verdict.ok) {
      return {
        status: 'ok', cid, durationSeconds, verifyTitle,
        cueCount: fetched.cues.length,
        spanEnd: Math.round(fetched.cues[fetched.cues.length - 1].end),
        matches: verdict.matches,
        attempts: attempt + 1,
        sampleText: fetched.cues.slice(0, 3).map((c) => c.text),
        trace,
      };
    }
    last = { status: 'rejected', reason: verdict.reason };
  }
  return { status: 'error', cid, durationSeconds, verifyTitle, last, trace };
}

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}

(async () => {
  const bvid = arg('bv', 'BV1Jc6TYoEzQ');
  const page = Number(arg('p', '3'));
  const rounds = Number(arg('rounds', '10'));

  console.log(`采样目标：${bvid} P${page}，${rounds} 轮（每轮含最多 4 次重取）`);
  console.log(`登录态：${hasCookie ? '已提供 Cookie（字幕接口需要登录）' : '未提供 —— 预计只能采到"无字幕轨"'}\n`);

  const results = [];
  for (let i = 0; i < rounds; i += 1) {
    const r = await sampleOnce({ bvid, page });
    results.push(r);
    const brief = r.status === 'ok'
      ? `ok  cues=${r.cueCount} 末条=${r.spanEnd}s 时长=${r.durationSeconds}s matches=${r.matches} 尝试=${r.attempts}`
      : `${r.status} ${r.last?.reason || r.last?.status || ''} 尝试=${r.trace?.length ?? 0}`;
    console.log(`第 ${String(i + 1).padStart(2)} 轮: ${brief}`);
    // Use a short delay so the CDN is not subjected to load-test traffic.
    await new Promise((res) => setTimeout(res, 400));
  }

  const ok = results.filter((r) => r.status === 'ok');
  const rejectedOnly = results.filter((r) => r.status === 'error');
  const noTrack = results.filter((r) => r.status === 'no-track' || r.last?.status === 'no-track');
  const withCues = results.filter((r) => r.trace?.some((t) => t.step === 'cues'));
  const rejectedCues = results.flatMap((r) => (r.trace || []).filter((t) => t.step === 'cues' && !t.ok));

  console.log('\n=== 汇总 ===');
  console.log(`轮数              : ${results.length}`);
  console.log(`最终取到正确字幕  : ${ok.length} (${((ok.length / results.length) * 100).toFixed(0)}%)`);
  console.log(`拿到过字幕正文    : ${withCues.length} 轮`);
  console.log(`其中被判错误的正文: ${rejectedCues.length} 次（全部被拦下，未进笔记）`);
  console.log(`始终无字幕轨/失败 : ${results.filter((r) => r.status !== 'ok').length}`);
  if (noTrack.length) console.log(`  其中"没给 subtitle_url"：${noTrack.length} 轮`);
  if (rejectedOnly.length) console.log(`  其中重取 4 次仍不合格：${rejectedOnly.length} 轮`);
  if (ok.length) {
    const spans = ok.map((r) => `${r.cueCount}条/${r.spanEnd}s↔${r.durationSeconds}s`);
    console.log(`\n正确样本明细：\n  ${spans.join('\n  ')}`);
    console.log(`\n首轮开头字幕示例：${JSON.stringify(ok[0].sampleText)}`);
  }
  if (rejectedCues.length) {
    console.log('\n被拦截的错误正文（证明判据在工作）：');
    for (const t of rejectedCues.slice(0, 10)) {
      console.log(`  第${t.attempt}次 末条=${t.lastEnd}s matches=${t.matches} → ${t.reason}`);
    }
  }
  // Exit with a non-zero status on failure so this script can serve as an acceptance gate.
  if (!ok.length) process.exitCode = 1;
})().catch((e) => { console.error('采样异常：', e); process.exitCode = 1; });
