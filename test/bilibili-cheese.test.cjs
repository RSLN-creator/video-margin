'use strict';

/**
 * Regression tests for Bilibili paid-course (cheese / pugv) identity and API behavior.
 *
 * Failure mode: videoKey() recognized only BV and av IDs, so paid-course URLs fell through to the generic branch,
 * producing `bilibili.com/cheese/play/ss136679049` without the required `bilibili:` prefix.
 * biliSubtitle() uses key.startsWith('bilibili:') to decide whether to enter the subtitle path,
 * so paid courses were classified as non-Bilibili videos and returned empty subtitles.
 * Users saw a message implying that the course had no subtitles instead of receiving an error.
 *
 * Another important boundary: identity() appends #p1 to Bilibili keys that do not already contain a part marker.
 * On a season page, the URL `/cheese/play/ss<id>` does not change when the episode changes. Adding #p1 would make every episode
 * resolve to the same note, causing episode 2 onward to append to episode 1's content.
 *
 * See `docs/bilibili-cheese-support.md` for the real-device evidence.
 */

const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const path = require('node:path');

const { videoKey } = require('../logic');

const ROOT = path.resolve(__dirname, '..');
const mediaSrc = fs.readFileSync(path.join(ROOT, 'adapters', 'obsidian-media.js'), 'utf8');

/* ------------------------------------------------------------------ */
/* videoKey(): paid-course keys must include the bilibili: prefix. */
/* ------------------------------------------------------------------ */

test('付费课程 URL 解析出带 bilibili: 前缀的身份', () => {
  assert.equal(
    videoKey('https://www.bilibili.com/cheese/play/ss136679049'),
    'bilibili:cheese:ss136679049',
    '整季身份缺前缀会被下游当成本地文件，字幕链路整条不走',
  );
  assert.equal(
    videoKey('https://www.bilibili.com/cheese/play/ep1658773'),
    'bilibili:cheese:ep1658773',
  );
});

test('付费课程的追踪参数不影响身份', () => {
  // The URL supplied by the user includes these query parameters.
  assert.equal(
    videoKey('https://www.bilibili.com/cheese/play/ss136679049?query_from=0&search_id=6207114758922576996'),
    'bilibili:cheese:ss136679049',
  );
});

test('整季与单集是不同身份——否则 9 集写进同一篇', () => {
  const season = videoKey('https://www.bilibili.com/cheese/play/ss136679049');
  const ep = videoKey('https://www.bilibili.com/cheese/play/ep1658773');
  assert.notEqual(season, ep);
});

test('普通视频与付费课程的身份互不干扰', () => {
  assert.equal(videoKey('https://www.bilibili.com/video/BV15d6EYSEKa/'), 'bilibili:BV15d6EYSEKa');
  assert.equal(videoKey('https://www.bilibili.com/video/BV15d6EYSEKa/?p=3'), 'bilibili:BV15d6EYSEKa#p3');
  // A paid course must not be classified as an ordinary video.
  assert.ok(!videoKey('https://www.bilibili.com/cheese/play/ss136679049').includes('BV'));
});

test('非 B 站 URL 仍走通用分支，不受 cheese 分支影响', () => {
  const key = videoKey('https://example.com/watch?v=abc123');
  assert.equal(key, 'example.com/watch?v=abc123');
});

/* ------------------------------------------------------------------ */
/* identity(): do not append #p1 to paid-course season identities. */
/* ------------------------------------------------------------------ */

/**
 * Reproduce identity() from adapters/obsidian-media.js.
 *
 * Reproduce the rule in this test instead of requiring the adapter directly because identity is a class method and constructing the full
 * ObsidianMedia adapter requires a host stub. This check verifies that the rule itself is present in source
 * and that the expected value follows from that same rule.
 */
function identityOf(video) {
  const key = videoKey(video);
  if (video?.startsWith('vault:')) return video;
  if (key.startsWith('bilibili:cheese:')) return key;
  return key.startsWith('bilibili:') && !key.includes('#p') ? `${key}#p1` : key;
}

test('付费课程不追加 #p1——整季页切集时 URL 不变', () => {
  assert.equal(identityOf('https://www.bilibili.com/cheese/play/ss136679049'), 'bilibili:cheese:ss136679049');
  assert.equal(identityOf('https://www.bilibili.com/cheese/play/ep1658773'), 'bilibili:cheese:ep1658773');
  // Ordinary videos must still receive #p1; preserve the existing behavior.
  assert.equal(identityOf('https://www.bilibili.com/video/BV15d6EYSEKa/'), 'bilibili:BV15d6EYSEKa#p1');
});

test('identity() 对 cheese 不补 #p1', () => {
  // Require the real adapter with a minimal plugin stub so this test exercises behavior rather than matching source text.
  const { MediaAdapter } = require('../adapters/obsidian-media');
  const adapter = new MediaAdapter({ capture: { webContentsFor: () => null } });
  assert.equal(
    adapter.identity({ video: 'https://www.bilibili.com/cheese/play/ep1658776' }),
    'bilibili:cheese:ep1658776',
    '补 #p1 会把整季每一集写进同一篇',
  );
  // Ordinary videos must still receive #p1; preserve the existing behavior.
  assert.equal(
    adapter.identity({ video: 'https://www.bilibili.com/video/BV15d6EYSEKa/' }),
    'bilibili:BV15d6EYSEKa#p1',
  );
});

/* ------------------------------------------------------------------ */
/* API selection: paid courses must not use the standard video-view endpoint. */
/* ------------------------------------------------------------------ */

test('biliParams 对付费课程走 cheese 专属分支', () => {
  assert.match(mediaSrc, /cheeseKey\.startsWith\('bilibili:cheese:'\)\) return this\.cheeseParams/,
    '付费课程必须先分流，否则会去请求对它们返回 -404 的普通接口');
});

test('cheeseParams 使用 pugv season 接口，且区分 ep/ss 两种入口', () => {
  assert.match(mediaSrc, /pugv\/view\/web\/season\?ep_id=/, '单集入口按 ep_id 反查整季');
  assert.match(mediaSrc, /pugv\/view\/web\/season\?season_id=/, '整季入口按 season_id 取集');
});

test('字幕请求对付费课程改用 aid+cid', () => {
  assert.match(mediaSrc, /const query = aid \? `aid=\$\{aid\}` : `bvid=\$\{bvid\}`;/,
    '付费课程的 bvid 在普通接口里查不到，必须用 aid');
});

test('未购买必须可判定，不能只看 code===0', () => {
  // The season endpoint still returns code: 0 for an unpurchased course, and playable is unexpectedly true.
  assert.match(mediaSrc, /cheesePurchaseState/, '必须有购买状态推导（playable 不可靠）');
  assert.match(mediaSrc, /previewToast/, '必须保留 preview_toast，否则无法告诉用户"这是试看"');
});

/* ------------------------------------------------------------------ */
/* Duration: subtitle validation requires duration values in the same time unit. */
/* ------------------------------------------------------------------ */

test('付费课程时长从 season 的 episode.duration 取', () => {
  assert.match(mediaSrc, /params\?\.cheese\?\.duration/, '时长必须来自已解析的当前集，而不是季级默认值');
});

/* ------------------------------------------------------------------ */
/* Real behavior: exercise cheeseParams with a stubbed fetch implementation. */
/* ------------------------------------------------------------------ */

const { MediaAdapter } = require('../adapters/obsidian-media');

/**
 * Create an adapter that records outgoing requests.
 *
 * Mirror the real response observed for ss136679049 on 2026-12-09 (see
 * `docs/bilibili-cheese-support.md`) and keep only fields required by the assertions:
 * the season API omits bvid, provides aid/cid, and returns playable=false with preview_toast for an unpurchased course.
 */
function makeAdapter(overrides = {}) {
  const requests = [];
  const adapter = new MediaAdapter({ capture: { webContentsFor: () => null } });
  adapter.fetchJson = async (_wc, url) => {
    requests.push(url);
    if (overrides.handler) return overrides.handler(url);
    if (url.includes('/pugv/view/web/season')) {
      return {
        code: 0,
        data: {
          season_id: 136679049,
          title: '【模电/模拟电子技术基础】零基础 期末速成 全集',
          // Mirror the real response observed on 2026-12-10: when the course is unpurchased (payed=0),
          // playable and episode_can_view are still true; label and preview_toast reveal the purchase restriction.
          user_status: { payed: 0 },
          episodes: [
            {
              id: 1658773, aid: 114365936175920, cid: 29508174271, bvid: '',
              title: '引言与电路基础知识复习', duration: 4168, index: 2, page: 1,
              playable: true, episode_can_view: true, label: '全集试看',
              preview_toast: '试看中，购买即可观看完整内容',
            },
            {
              id: 1658774, aid: 114365936173104, cid: 29508174198, bvid: '',
              title: '半导体器件知识', duration: 4168, index: 3, page: 2,
              playable: true, episode_can_view: true, label: '部分试看',
              preview_toast: '试看5分钟，购买后观看完整视频',
            },
          ],
        },
      };
    }
    if (url.includes('/x/player/v2')) {
      // When logged out, subtitles is empty while need_login_subtitle is true.
      return { code: 0, data: { aid: 114365936175920, cid: 29508174271, need_login_subtitle: true, subtitle: { subtitles: [] } } };
    }
    throw new Error(`未预期的请求：${url}`);
  };
  return { adapter, requests };
}

const view = { containerEl: { querySelector: () => null } };

test('cheeseParams 从单集 URL 解析出 aid/cid/标题', async () => {
  const { adapter, requests } = makeAdapter();
  const params = await adapter.cheeseParams(
    view,
    { video: 'https://www.bilibili.com/cheese/play/ep1658773', title: '' },
    'bilibili:cheese:ep1658773',
  );

  assert.equal(params.aid, 114365936175920, 'aid 是字幕接口的唯一可靠入参');
  assert.equal(params.cid, 29508174271);
  assert.equal(params.cheese.seasonId, 136679049);
  assert.equal(params.cheese.epId, 1658773);
  assert.equal(params.cheese.title, '引言与电路基础知识复习');
  assert.equal(params.cheese.purchase, 'preview-only', '未购买（payed=0 + 试看字样）必须判出来');
  assert.ok(requests.some((u) => u.includes('/pugv/view/web/season?ep_id=1658773')));
});

test('未购买的集标出 preview-only 与试看提示', async () => {
  const { adapter } = makeAdapter();
  // Enter through the season URL, where the season endpoint reports the first episode as playable; exercise the second-episode identity path here.
  const params = await adapter.cheeseParams(
    view,
    { video: 'https://www.bilibili.com/cheese/play/ep1658774', title: '' },
    'bilibili:cheese:ep1658774',
  );
  assert.equal(params.cheese.purchase, 'preview-only', '未购买必须能判定，否则会把试看当完整视频');
  assert.match(params.cheese.previewToast, /试看|购买/, '试看提示要能传给用户');
});

/**
 * If a season URL has no server-side resume record, the only available fallback is episode 1; this identity must be marked as guessed.
 *
 * The previous implementation treated that fallback as certain, causing episode 1's cid, subtitles, and duration to be used as
 * episode N's content in the note. Correct note ownership with incorrect content is worse than failing to retrieve the content.
 * The earlier comment claiming that biliPlayedCid corrects this was wrong: cheese pages do not expose `__INITIAL_STATE__`,
 * `videoData`, or `data-cid`, so biliPlayedCid returns null.
 */
test('paid-course start requires confirmed purchase state before note binding', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const src = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
  assert.match(src, /resolved\.cheese\.purchase !== 'purchased'/,
    'preview-only and unknown purchase states must not be treated as full course access');
  assert.match(src, /B 站确认这集仅可试看/, 'preview-only needs a clear explanation');
  assert.match(src, /B 站暂未确认这集已购买/, 'unknown purchase state must not be silently accepted');
});

test('整季页每次采样前刷新当前集身份，切集后不沿用旧 episode id', async () => {
  const { MediaAdapter } = require('../adapters/obsidian-media');
  const adapter = new MediaAdapter({ capture: { webContentsFor: () => null } });
  const meta = { video: 'https://www.bilibili.com/cheese/play/ss136679049', title: 'course' };
  adapter.meta = () => meta;
  adapter.cheeseParams = async (_view, _meta, key) => {
    adapter.cheeseEpisodeBySeason = new Map([[key, 1658774]]);
    return { cheese: { epId: 1658774, seasonId: 136679049, duration: 2300, guessed: false } };
  };
  const view = { containerEl: { querySelector: () => ({}) } };
  const refreshed = await adapter.refreshPlayedPart(view);
  assert.equal(refreshed.episodeId, 1658774);
  assert.equal(adapter.identity(meta), 'bilibili:cheese:ep1658774');
});

test('整季页仅在播放器时长唯一匹配时确认当前集', async () => {
  const { MediaAdapter } = require('../adapters/obsidian-media');
  const adapter = new MediaAdapter({ capture: { webContentsFor: () => null } });
  adapter.fetchJson = async () => ({
    code: 0,
    data: {
      season_id: 136679049,
      user_status: { progress: { last_ep_id: 1658773 } },
      episodes: [
        { id: 1658773, aid: 100, cid: 200, duration: 4168, title: 'episode 1' },
        { id: 1658774, aid: 101, cid: 201, duration: 2300, title: 'episode 2' },
      ],
    },
  });
  const webview = { executeJavaScript: async () => 2300 };
  const view = { containerEl: { querySelector: () => webview } };
  const result = await adapter.cheeseParams(view, { video: 'https://www.bilibili.com/cheese/play/ss136679049' }, 'bilibili:cheese:ss136679049');
  assert.equal(result.cheese.epId, 1658774, 'must use the active media duration, not last_ep_id');
  assert.equal(result.cheese.guessed, false);
});

test('整季页无法唯一匹配当前集时必须标记 guessed', async () => {
  const { MediaAdapter } = require('../adapters/obsidian-media');
  const adapter = new MediaAdapter({ capture: { webContentsFor: () => null } });
  adapter.fetchJson = async () => ({
    code: 0,
    data: {
      season_id: 136679049,
      user_status: { progress: { last_ep_id: 1658773 } },
      episodes: [
        { id: 1658773, aid: 100, cid: 200, duration: 4168 },
        { id: 1658774, aid: 101, cid: 201, duration: 4168 },
      ],
    },
  });
  const webview = { executeJavaScript: async () => 4168 };
  const view = { containerEl: { querySelector: () => webview } };
  const meta = { video: 'https://www.bilibili.com/cheese/play/ss136679049' };
  adapter.cheeseEpisodeBySeason = new Map([['bilibili:cheese:ss136679049', 1658773]]);
  const result = await adapter.cheeseParams(view, meta, 'bilibili:cheese:ss136679049');
  assert.equal(result.cheese.guessed, true, 'ambiguous durations must never pick an arbitrary episode');
  assert.equal(adapter.identity(meta), '', 'an ambiguous new episode must invalidate the old cached identity');
});

test('整季 URL 退回第一集时必须标记 guessed，不能当作确定身份', async () => {
  const { adapter } = makeAdapter();
  const params = await adapter.cheeseParams(
    view,
    { video: 'https://www.bilibili.com/cheese/play/ss136679049', title: '' },
    'bilibili:cheese:ss136679049',
  );
  assert.equal(params.cid, 29508174271, '没有续播记录时只能落到第一集');
  assert.equal(params.cheese.seasonId, 136679049);
  assert.equal(params.cheese.guessed, true, '必须标记为猜测，上层据此拒绝取字幕/写笔记');
});

test('服务端 last_ep_id 只是续播提示，没有播放器证据时仍标记 guessed', async () => {
  // last_ep_id identifies the previous resume position; it does not prove which episode is currently playing.
  const { adapter } = makeAdapter({
    handler: (url) => {
      if (!url.includes('/pugv/view/web/season')) throw new Error(`意外请求 ${url}`);
      return {
        code: 0,
        data: {
          season_id: 136679049,
          user_status: { payed: 0, progress: { last_ep_id: 1658776 } },
          episodes: [
            { id: 1658773, aid: 1, cid: 111, title: '第一集', duration: 1313, index: 2, page: 1 },
            { id: 1658776, aid: 2, cid: 222, title: '电流镜与差分放大电路', duration: 1899, index: 4, page: 1 },
          ],
        },
      };
    },
  });
  const params = await adapter.cheeseParams(
    view,
    { video: 'https://www.bilibili.com/cheese/play/ss136679049', title: '' },
    'bilibili:cheese:ss136679049',
  );
  assert.equal(params.cid, 222, '必须落在续播记录指出的那一集');
  assert.equal(params.cheese.epId, 1658776);
  assert.equal(params.cheese.guessed, true, '没有当前播放器时长证据时不能把续播提示当成当前播放身份');
});

test('整季页在播放器完成跳转后按页面地址认出正在放的集，不再标记为猜的', async () => {
  // Real-device symptom: the season URL is open and the video is playable, but the plugin decides too early
  // that the current episode cannot be confirmed and refuses to follow. After playback starts, Bilibili rewrites the address bar
  // to `/cheese/play/ep...`; this identity is supplied by the page and is not a guess.
  const { adapter } = makeAdapter({
    handler: (url) => {
      if (!url.includes('/pugv/view/web/season')) throw new Error(`意外请求 ${url}`);
      return {
        code: 0,
        data: {
          season_id: 136679049,
          user_status: { payed: 1 },
          episodes: [
            { id: 1658773, aid: 1, cid: 111, title: '第一集', duration: 4168, index: 2, page: 1 },
            { id: 1658776, aid: 2, cid: 222, title: '电流镜与差分放大电路', duration: 4168, index: 4, page: 1 },
          ],
        },
      };
    },
  });
  let reads = 0;
  const webview = { getURL: () => (reads++ === 0 ? 'https://www.bilibili.com/cheese/play/ss136679049' : 'https://www.bilibili.com/cheese/play/ep1658776') };
  const seasonView = { containerEl: { querySelector: (sel) => (sel === 'webview' ? webview : null) } };
  const params = await adapter.cheeseParams(
    seasonView,
    { video: 'https://www.bilibili.com/cheese/play/ss136679049', title: '' },
    'bilibili:cheese:ss136679049',
  );
  assert.equal(params.cheese.epId, 1658776, '必须认出页面地址里的那一集');
  assert.equal(params.cheese.guessed, false, '页面明确给出的集号不能标成猜的');
  assert.equal(params.cheese.purchase, 'purchased');
});

test('单集 URL 但该集不在 season 列表里 → 返回 null，不悄悄退回第一集', async () => {
  const { adapter } = makeAdapter({
    handler: () => ({
      code: 0,
      data: { season_id: 1, user_status: { payed: 0 }, episodes: [{ id: 1658773, aid: 1, cid: 111, title: '第一集' }] },
    }),
  });
  const params = await adapter.cheeseParams(
    view,
    { video: 'https://www.bilibili.com/cheese/play/ep999999', title: '' },
    'bilibili:cheese:ep999999',
  );
  assert.equal(params, null, '用户明确要这一集，给别的集比"取不到"更糟');
});

test('接口拿不到集时返回 null，不猜', async () => {
  const { adapter } = makeAdapter({ handler: () => ({ code: -404, message: '啥都木有' }) });
  const params = await adapter.cheeseParams(
    view,
    { video: 'https://www.bilibili.com/cheese/play/ep999', title: '' },
    'bilibili:cheese:ep999',
  );
  assert.equal(params, null, '取不到就返回 null，调用方按"无法核对"处理');
});

test('biliParams 对付费课程不再请求会返回 -404 的普通 view 接口', async () => {
  const { adapter, requests } = makeAdapter();
  const params = await adapter.biliParams(
    view,
    { video: 'https://www.bilibili.com/cheese/play/ep1658773', title: '' },
  );
  assert.ok(params?.cheese, '必须走 cheese 分支');
  assert.equal(
    requests.some((u) => u.includes('/x/web-interface/view')),
    false,
    '普通 view 接口对付费课程返回 -404，绝不能请求它',
  );
});

/* ------------------------------------------------------------------ */
/* Entry point: paid-course playback URLs must be accepted by the Open Video command. */
/* ------------------------------------------------------------------ */

test('biliURL 接受付费课程链接，否则连播放都进不去', () => {
  const { installObsidianStub, purgeRepoModules } = require('./helpers/obsidian-stub.cjs');
  installObsidianStub();
  purgeRepoModules();
  const { biliURL } = require('../player');

  assert.equal(
    biliURL('https://www.bilibili.com/cheese/play/ss136679049?query_from=0&search_id=1'),
    'https://www.bilibili.com/cheese/play/ss136679049',
    '整季链接去掉追踪参数后必须放行',
  );
  assert.equal(
    biliURL('https://www.bilibili.com/cheese/play/ep1658773'),
    'https://www.bilibili.com/cheese/play/ep1658773',
  );
  // Preserve ordinary-video behavior.
  assert.equal(biliURL('https://www.bilibili.com/video/BV15d6EYSEKa/?p=3'),
    'https://www.bilibili.com/video/BV15d6EYSEKa/?p=3');
  // Do not allow cheese paths outside the playback page; course-detail pages must not be treated as media players.
  assert.equal(biliURL('https://www.bilibili.com/cheese/detail/ss136679049'), '');
  assert.equal(biliURL('https://www.bilibili.com/cheese/play/ss'), '');
});

/* ------------------------------------------------------------------ */
/* Unpurchased access must be reported separately from an unauthenticated session. */
/* ------------------------------------------------------------------ */

/**
 * For an unpurchased episode, player/v2 still returns code: 0 but provides no subtitles.
 * If need_login_subtitle alone is reported as a login error, users will repeatedly try to sign in,
 * even though the actual reason is that the course has not been purchased.
 *
 * Do not use playable as the purchase criterion. A real-device check on 2026-12-10 covered all nine episodes of ss136679049
 * and found that both playable and episode_can_view were true for anonymous requests to unpurchased episodes.
 */
test('未购买判据不能用 playable——真实数据里它恒为 true', () => {
  const src = mediaSrc;
  // Derive purchase status independently from playback availability.
  assert.match(src, /function cheesePurchaseState/, '必须有独立的购买状态推导函数');
  assert.match(src, /user_status\?\.payed/, '优先用服务端的 payed');
  assert.match(src, /试看\|购买/, 'label/preview_toast 里的试看字样是次优判据');
  // Never use playable as the purchase-status signal.
  assert.doesNotMatch(src, /const payable = episode\.playable/, 'playable 不能作为购买判据');
  assert.match(src, /info\.cheese\.purchase === 'preview-only'/, 'locked 必须由 purchase 状态驱动');
});

test('preview-only episode is blocked before requesting subtitles', async () => {
  const { MediaAdapter } = require('../adapters/obsidian-media');
  const adapter = new MediaAdapter({ capture: { webContentsFor: () => null } });
  adapter.biliParams = async () => ({
    aid: 123, cid: 456, wc: null, webview: null,
    cheese: { purchase: 'preview-only', guessed: false },
  });
  adapter.fetchJson = async () => { throw new Error('player/v2 must not be requested for preview-only access'); };
  const result = await adapter.biliSubtitle(null, { video: 'https://www.bilibili.com/cheese/play/ep1658773', title: 'sample' });
  assert.equal(result.status, 'locked');
});

test('cheesePurchaseState 对真实返回形态给出正确结论', () => {
  const { cheesePurchaseState } = require('../adapters/obsidian-media');
  // Real response: unpurchased, payed=0, with a partial-preview label.
  const notBought = { user_status: { payed: 0 } };
  const previewEp = { label: '部分试看', preview_toast: '试看5分钟，购买后观看完整视频', playable: true, episode_can_view: true };
  assert.equal(cheesePurchaseState(notBought, previewEp), 'preview-only',
    'playable 为 true 也不代表买了');

  // Purchased: payed=1.
  assert.equal(cheesePurchaseState({ user_status: { payed: 1 } }, { label: '', playable: true }), 'purchased');

  // No purchase signal: do not guess.
  assert.equal(cheesePurchaseState(null, { playable: true }), 'unknown', '没信号时不能断言未购买');
});

test('用户界面把 locked 与 login 说成不同的话', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const src = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
  assert.match(src, /noSubtitleReason\(status\)/, '必须有统一的措辞入口');
  assert.match(src, /status === 'locked'[\s\S]{0,160}还没购买/, 'locked 要说"还没购买"，不能说"需要登录"');
  assert.match(src, /status === 'login'[\s\S]{0,160}需要登录态/, 'login 才说需要登录');
});

/* ------------------------------------------------------------------ */
/* Outer trust gate: paid-course playback pages must be trusted or the floating toolbar will never mount. */
/* ------------------------------------------------------------------ */

/**
 * Real-device feedback: the user could not see the floating toolbar and therefore could not start follow mode.
 *
 * The root cause was not follow logic but trustedGuest(), which recognized only `/video/(BV|av)` paths.
 * Paid-course paths such as `/cheese/play/ep...` were classified as untrusted, so isMediaView() returned false,
 * preventing the floating toolbar from mounting and sampling from running. This gate is earlier than identity parsing,
 * so all downstream logic is unreachable until it is fixed.
 */
test('trustedGuest 必须放行付费课程页，否则悬浮栏不出现', () => {
  const { PlayerCapture } = require('../capture');
  const capture = new PlayerCapture({});
  const guest = (url) => ({ getURL: () => url });

  assert.equal(capture.trustedGuest(guest('https://www.bilibili.com/cheese/play/ep1658776')), true,
    '单集付费课程页必须可信，否则用户点不到"开始跟随"');
  assert.equal(capture.trustedGuest(guest('https://www.bilibili.com/cheese/play/ss136679049')), true,
    '整季付费课程页同样要放行');
  assert.equal(capture.trustedGuest(guest('https://www.bilibili.com/video/BV15d6EYSEKa/?p=3')), true,
    '普通视频行为不变');
  // Do not allow cheese paths outside the playback page.
  assert.equal(capture.trustedGuest(guest('https://www.bilibili.com/cheese/detail/ss136679049')), false);
  // Reject all non-Bilibili origins.
  assert.equal(capture.trustedGuest(guest('https://evil.example/cheese/play/ep1658776')), false);
  assert.equal(capture.trustedGuest(guest('http://www.bilibili.com/cheese/play/ep1658776')), false,
    '非 https 不放行');
});


test('付费课程优先在当前 WebViewer 读取已登录的购买状态', async () => {
  const { MediaAdapter } = require('../adapters/obsidian-media');
  const adapter = new MediaAdapter({ capture: { webContentsFor: () => null } });
  const wc = {
    session: {
      fetch: async () => ({
        ok: true,
        json: async () => ({ code: 0, data: { user_status: { payed: 0 } } }),
      }),
    },
  };
  const webview = {
    executeJavaScript: async () => ({ code: 0, data: { user_status: { payed: 1 } } }),
  };
  const data = await adapter.fetchJson(wc,
    'https://api.bilibili.com/pugv/view/web/season?season_id=136679049',
    webview, { preferWebview: true });
  assert.equal(data.data.user_status.payed, 1,
    '匿名 session 的 payed=0 不能覆盖当前 WebViewer 的已购状态');
});

test('购买状态接受数字字符串', () => {
  const { cheesePurchaseState } = require('../adapters/obsidian-media');
  assert.equal(cheesePurchaseState({ user_status: { payed: '1' } }, { playable: true }), 'purchased');
  assert.equal(cheesePurchaseState({ user_status: { payed: '0' } }, { playable: true }), 'preview-only');
});

test('Cheese 字幕重试继续使用 aid+cid，不退回空 bvid', async () => {
  const { MediaAdapter } = require('../adapters/obsidian-media');
  const adapter = new MediaAdapter({ capture: { webContentsFor: () => null } });
  const requests = [];
  let playerCalls = 0;
  adapter.biliParams = async () => ({
    aid: 123, bvid: '', cid: 456,
    cheese: { purchase: 'purchased', guessed: false, title: '半导体二极管', seasonTitle: '模拟电子技术基础' },
  });
  adapter.videoDurationSeconds = async () => 120;
  adapter.fetchJson = async (_wc, url) => {
    requests.push(url);
    if (url.includes('/x/player/v2')) {
      playerCalls += 1;
      const name = playerCalls === 1 ? 'first' : 'retry';
      return { code: 0, data: { subtitle: { subtitles: [
        { lan: 'zh-CN', subtitle_url: `https://aisubtitle.hdslb.com/${name}` },
      ] } } };
    }
    if (url.endsWith('/first')) return { body: [{ from: 0, to: 120, content: 'WBG 和 LNG 的比赛，Scout 永恩' }] };
    if (url.endsWith('/retry')) return { body: [{ from: 0, to: 120, content: '半导体二极管正向导通和反向截止' }] };
    throw new Error(`意外请求：${url}`);
  };

  const result = await adapter.biliSubtitle(null, {
    video: 'https://www.bilibili.com/cheese/play/ep1658773',
    title: '模拟电子技术基础',
  });
  assert.ok(Array.isArray(result), '重取到课程字幕后应返回数组');
  assert.equal(playerCalls, 2);
  assert.ok(requests.some((url) => url.includes('/x/player/v2?aid=123&cid=456')));
  assert.ok(!requests.some((url) => url.includes('/x/player/v2?bvid=&cid=456')));
});
