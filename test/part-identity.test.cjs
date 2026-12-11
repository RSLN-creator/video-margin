'use strict';

/**
 * 分P身份与跳集归属的回归测试（P2.2）。
 *
 * 真实缺陷（真机时序实测）：B 站自动跳集/点下一集时，**视频先换、URL 后换**。
 * 100ms 采样记录：
 *
 *   dt=1248ms  hrefP=7  stateP=7  duration 已是新分P的 1486s
 *   dt=1633ms  hrefP=8  stateP=8
 *
 * 约 1.5 秒的窗口里，画面与时长已经是 P8，URL 还写着 p=7。
 * 插件只信 URL，于是这段采样被记进 P7 的身份——这就是
 * "P4 自动跳 P5、笔记仍绑 P4" 的机制。
 *
 * 修复：采样前刷新"正在播放的 cid"，用 cid 校正分P号；取不到就不猜。
 * 本组测试守的是那套校正与刷新逻辑的契约，不重复真机验证。
 */

const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const path = require('node:path');

const { FollowSession } = require('../follow');
const { videoKey } = require('../logic');

const ROOT = path.resolve(__dirname, '..');
// 采样前刷新与 cid 读取的实现在适配器模块里；采样钩子的接线在宿主入口。
const mediaSrc = fs.readFileSync(path.join(ROOT, 'adapters', 'obsidian-media.js'), 'utf8');
const mainSrc = fs.readFileSync(path.join(ROOT, 'main.js'), 'utf8');

/* ------------------------------------------------------------------ */
/* videoKey：分P解析本身必须正确                                        */
/* ------------------------------------------------------------------ */

test('分P号从 URL 正确解析，追踪参数不影响结果', () => {
  assert.equal(videoKey('https://www.bilibili.com/video/BV1Jc6TYoEzQ/?p=7'), 'bilibili:BV1Jc6TYoEzQ#p7');
  assert.equal(videoKey('https://www.bilibili.com/video/BV1Jc6TYoEzQ/?p=8'), 'bilibili:BV1Jc6TYoEzQ#p8');
  // vd_source / spm_id_from 这类追踪参数必须被忽略
  assert.equal(videoKey('https://www.bilibili.com/video/BV1Jc6TYoEzQ/?vd_source=abc&p=7'), 'bilibili:BV1Jc6TYoEzQ#p7');
  assert.equal(videoKey('https://www.bilibili.com/video/BV1Jc6TYoEzQ/?p=7&spm_id_from=x'), 'bilibili:BV1Jc6TYoEzQ#p7');
});

test('不同分P得到不同 key——身份必须区分集数', () => {
  const a = videoKey('https://www.bilibili.com/video/BV1Jc6TYoEzQ/?p=4');
  const b = videoKey('https://www.bilibili.com/video/BV1Jc6TYoEzQ/?p=5');
  assert.notEqual(a, b, 'P4 与 P5 必须是不同身份，不能默认同一个');
});

test('缺 p 参数时不会保持为"任一集"——必须落到确定的 #p1', () => {
  // identity() 对不带 #p 的 bilibili key 会补 #p1。
  // 这里锁住 videoKey 的原始行为：不带 p 就不带分P后缀。
  assert.equal(videoKey('https://www.bilibili.com/video/BV1Jc6TYoEzQ/'), 'bilibili:BV1Jc6TYoEzQ');
});

/* ------------------------------------------------------------------ */
/* 校正规则：cid 与 URL 不一致时以 cid 为准                             */
/* ------------------------------------------------------------------ */

/** 复现 meta() 里那段校正逻辑：只在"两边都有且不一致"时改写。 */
function correctPart(src, cached) {
  if (!cached?.part || !cached.hrefP || cached.part === cached.hrefP) return src;
  try {
    const u = new URL(src);
    u.searchParams.set('p', String(cached.part));
    return u.href;
  } catch (_) {
    return src;
  }
}

test('URL 滞后时用真实分P号校正（跳集窗口的核心修复）', () => {
  // 实测形态：URL 还是 p=7，播放器已切到 P8
  const src = 'https://www.bilibili.com/video/BV1Jc6TYoEzQ/?p=7';
  const out = correctPart(src, { part: 8, hrefP: 7, cid: 27141344236 });
  assert.equal(videoKey(out), 'bilibili:BV1Jc6TYoEzQ#p8', '必须跟随实际播放的分P，而不是滞后的 URL');
});

test('两边一致时不做任何改写（正常播放零影响）', () => {
  const src = 'https://www.bilibili.com/video/BV1Jc6TYoEzQ/?p=7';
  assert.equal(correctPart(src, { part: 7, hrefP: 7 }), src);
});

test('拿不到 cid 或分P号时不猜，保持 URL 原样', () => {
  const src = 'https://www.bilibili.com/video/BV1Jc6TYoEzQ/?p=7';
  assert.equal(correctPart(src, null), src, '没有缓存信息时不得改写');
  assert.equal(correctPart(src, { part: null, hrefP: 7 }), src);
  assert.equal(correctPart(src, { part: 8, hrefP: null }), src, '缺 URL 侧信息时无法判断滞后，不得擅自改');
});

/* ------------------------------------------------------------------ */
/* 接线：刷新必须在 identify() 之前                                     */
/* ------------------------------------------------------------------ */

test('采样前钩子存在，且它是真正的刷新入口', () => {
  assert.ok(/onBeforeSample/.test(mainSrc), '宿主必须把刷新接到 onBeforeSample');
  assert.ok(/refreshPlayedPart/.test(mediaSrc), '媒体适配器必须有 refreshPlayedPart');
  assert.ok(/biliPlayedCid/.test(mediaSrc), '媒体适配器必须有读取真实 cid 的实现');
  // 钩子必须调适配器上的方法：878a436 把 Plugin 上的同名方法删掉后，
  // 这里写成 this.refreshPlayedPart(view) 会在运行时抛 TypeError，
  // 而 follow.js 的 catch 把异常吞掉——表现为"刷新从未执行"，很难看出来。
  assert.match(
    mainSrc,
    /onBeforeSample: \(\) => this\.media\.refreshPlayedPart\(view\)/,
    '采样前刷新必须走 this.media.refreshPlayedPart，不能调宿主上不存在的方法',
  );
  assert.ok(
    !/onBeforeSample: \(\) => this\.refreshPlayedPart\(/.test(mainSrc),
    '宿主类没有 refreshPlayedPart，直接 this.refreshPlayedPart 会静默失败',
  );
});

test('FollowSession 在 identify 之前 await 采样前钩子', async () => {
  const order = [];
  let current = { t: 0, playing: true, duration: 100, rate: 1, src: 'p1' };
  const follow = new FollowSession({
    identify: () => { order.push('identify'); return { key: 'bilibili:BVx#p1' }; },
    snapshot: async () => current,
    bind: async (src) => ({ key: src.key, file: { path: 'n.md' }, cues: [] }),
    audio: async () => null,
    resetAudio: async () => {},
    generate: async () => 'ok',
    report: () => {},
    speechEnabled: () => false,
    intervalSeconds: () => 30,
    onBeforeSample: async () => { order.push('before'); },
  });
  await follow.sample();
  follow.dispose();
  assert.deepEqual(order.slice(0, 2), ['before', 'identify'],
    '采样前钩子必须先于 identify 执行，否则本次采样仍用旧身份');
});

test('采样前钩子失败不阻塞采样（拿不到 cid 时退回只看 URL）', async () => {
  const follow = new FollowSession({
    identify: () => ({ key: 'bilibili:BVx#p1' }),
    snapshot: async () => ({ t: 0, playing: true, duration: 100, rate: 1, src: 'p1' }),
    bind: async (src) => ({ key: src.key, file: { path: 'n.md' }, cues: [] }),
    audio: async () => null,
    resetAudio: async () => {},
    generate: async () => 'ok',
    report: () => {},
    speechEnabled: () => false,
    intervalSeconds: () => 30,
    onBeforeSample: async () => { throw new Error('guest 不可达'); },
  });
  await assert.doesNotReject(() => follow.sample(), '钩子失败不得让采样抛错');
  follow.dispose();
});

test('跳集时原片段先结算，不丢上一集的内容', async () => {
  // 用递增时间线构造真实的窗口生长。
  // 之前用"每拍 +5s 但墙上时钟不动"，会被判成连续跳播，
  // 每拍只结算宽度 0 的窗口并被丢弃——那是测试构造问题，不是被测逻辑。
  const timeline = [
    { t: 0, key: 'p7' }, { t: 2, key: 'p7' }, { t: 4, key: 'p7' }, { t: 6, key: 'p7' },
    { t: 8, key: 'p7' }, { t: 10, key: 'p7' },
    { t: 12, key: 'p8' }, { t: 14, key: 'p8' }, { t: 16, key: 'p8' },
    { t: 18, key: 'p8' }, { t: 20, key: 'p8' }, { t: 22, key: 'p8' },
  ];
  const played = [];
  let i = 0;
  const follow = new FollowSession({
    identify: () => ({ key: `bilibili:BVx#${timeline[Math.min(i, timeline.length - 1)].key}` }),
    snapshot: async () => {
      const step = timeline[Math.min(i, timeline.length - 1)];
      return { t: step.t, playing: true, duration: 100, rate: 1, src: step.key };
    },
    bind: async (src) => ({ key: src.key, file: { path: `${src.key}.md` }, cues: [] }),
    audio: async () => null,
    resetAudio: async () => {},
    generate: async (job) => { played.push([job.binding.key, job.from, job.to]); return 'ok'; },
    report: () => {},
    speechEnabled: () => false,
    intervalSeconds: () => 6,
  });
  for (i = 0; i < timeline.length; i += 1) {
    // 每拍 2 秒真实流逝
    if (follow.previous) follow.previous.wall -= 2000;
    await follow.sample();
  }
  follow.stop();
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  follow.dispose();

  const p7 = played.filter((x) => x[0] === 'bilibili:BVx#p7');
  const p8 = played.filter((x) => x[0] === 'bilibili:BVx#p8');
  assert.ok(p7.length >= 1, `切集前 P7 的内容必须被结算，实得 ${JSON.stringify(played)}`);
  assert.ok(p8.length >= 1, `切集后 P8 应产生自己的片段，实得 ${JSON.stringify(played)}`);
  // 每个片段都必须带着它自己的 key，不能混用（这正是分P归属的核心契约）
  for (const [key] of played) assert.ok(key === 'bilibili:BVx#p7' || key === 'bilibili:BVx#p8');
  // 切集之后产生的片段不得再挂在旧分P上
  const firstP8 = played.findIndex((x) => x[0] === 'bilibili:BVx#p8');
  const afterP8 = played.slice(firstP8);
  assert.ok(afterP8.every((x) => x[0] === 'bilibili:BVx#p8'),
    `切集后不应再出现旧分P片段，实得 ${JSON.stringify(afterP8)}`);
});
