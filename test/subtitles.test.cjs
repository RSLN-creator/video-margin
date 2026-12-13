'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { installObsidianStub } = require('./helpers/obsidian-stub.cjs');

// The media adapter is now a dedicated module; load it directly instead of loading `main.js` in a VM and extracting the class.
installObsidianStub();
const { MediaAdapter } = require('../adapters/obsidian-media.js');
test('B站缺少选定分P的cid时拒绝查询字幕接口', async () => {
  const adapter = new MediaAdapter({ capture: { webContentsFor: () => ({}), remote: null } });
  const requested = [];
  adapter.fetchJson = async (_wc, url) => {
    requested.push(url);
    return { code: 0, data: { bvid: 'BV1mL4y1H7oc', cid: 100, pages: [{ page: 1, cid: 100 }, { page: 2, cid: 200 }] } };
  };
  const result = await adapter.biliParams({ containerEl: { querySelector: () => ({}) } },
    { video: 'https://www.bilibili.com/video/BV1mL4y1H7oc/?p=3' });
  assert.equal(requested.length, 1);
  assert.equal(result, null);
});


test('拒绝字幕 URL 内与所选 cid 不一致的轨，不请求其正文', async () => {
  const adapter = new MediaAdapter({ capture: { webContentsFor: () => ({}), remote: null } });
  const requests = [];
  adapter.fetchJson = async (_wc, url) => {
    requests.push(url);
    if (url.includes('/x/web-interface/view?')) return { code: 0, data: { bvid: 'BV1mL4y1H7oc', pages: [{ page: 1, cid: 100 }, { page: 2, cid: 200 }] } };
    if (url.includes('/x/player/v2')) return { code: 0, data: { subtitle: { subtitles: [{ lan: 'ai-zh', subtitle_url: '//aisubtitle.hdslb.com/bfs/ai_subtitle/200.json?cid=100' }] } } };
    throw new Error('Mismatched subtitle body must not be fetched');
  };
  const view = { containerEl: { querySelector: () => ({}) } };
  const cues = await adapter.biliSubtitle(view, { video: 'https://www.bilibili.com/video/BV1mL4y1H7oc/?p=2' });
  assert.equal(requests.length, 2);
  assert.equal(cues.length, 0);
  assert.equal(cues.status, 'error');
});

test('AI 字幕 URL 不带 cid 时照常取正文，不误判为串集', async () => {
  // Observed defect: Bilibili AI caption URLs have a form
  //   //aisubtitle.hdslb.com/bfs/ai_subtitle/prod/xxx?auth_key=...
  // where neither the path nor the query contains `cid`. The old rule required the pathname to contain the selected `cid`, so it classified these URLs as errors,
  // silently preventing all AI captions from being retrieved. An unverifiable URL is not the same as a mismatched URL.
  const adapter = new MediaAdapter({ capture: { webContentsFor: () => ({}), remote: null } });
  const requests = [];
  adapter.fetchJson = async (_wc, url) => {
    requests.push(url);
    if (url.includes('/x/web-interface/view?')) return { code: 0, data: { bvid: 'BV1Jc6TYoEzQ', title: '电磁场与电磁波课程', pages: [{ page: 3, cid: 27141342967, part: '静电场' }] } };
    if (url.includes('/x/player/v2')) {
      return { code: 0, data: { subtitle: { subtitles: [{
        lan: 'ai-zh',
        subtitle_url: '//aisubtitle.hdslb.com/bfs/ai_subtitle/prod/abc?auth_key=123-456-0-789',
      }] } } };
    }
    if (url.includes('aisubtitle.hdslb.com')) {
      return { body: [{ from: 1.2, to: 2.54, content: '各位同学大家好' }, { from: 2.54, to: 4, content: '这一节讲静电场' }] };
    }
    throw new Error(`unexpected url: ${url}`);
  };
  const view = { containerEl: { querySelector: () => ({}) } };
  const cues = await adapter.biliSubtitle(view, { video: 'https://www.bilibili.com/video/BV1Jc6TYoEzQ/?p=3' });
  assert.equal(cues.length, 2, 'AI 字幕必须能取到正文');
  assert.equal(cues[0].text, '各位同学大家好');
  assert.equal(cues[0].start, 1.2);
});

test('字幕跨度与视频时长明显不符时判定为错取（防串台）', async () => {
  // Real-device observation: in five requests, Bilibili's caption CDN returned captions from a different video three times.
  // Examples included unrelated titles and caption text such as "Episode 7 of an absurd upload".
  // The `cid` cannot be recovered from these incorrect URLs, but their caption duration differs substantially.
  const adapter = new MediaAdapter({ capture: { webContentsFor: () => ({}), remote: null } });
  adapter.fetchJson = async (_wc, url) => {
    if (url.includes('/x/web-interface/view?')) {
      // The video's actual duration is 1,143 seconds.
      return { code: 0, data: { bvid: 'BV1Jc6TYoEzQ', title: '电磁场与电磁波课程', pages: [{ page: 3, cid: 27141342967, part: '静电场', duration: 1143 }] } };
    }
    if (url.includes('/x/player/v2')) {
      return { code: 0, data: { subtitle: { subtitles: [{
        lan: 'ai-zh',
        subtitle_url: '//aisubtitle.hdslb.com/bfs/ai_subtitle/prod/abc?auth_key=1-2-0-3',
      }] } } };
    }
    // The returned captions belong to another video and cover only 361 seconds.
    return { body: [{ from: 0.1, to: 4, content: 'OK啊离谱投稿第七集' }, { from: 359.8, to: 361.3, content: '赶紧抢购吧' }] };
  };
  const view = { containerEl: { querySelector: () => null } };
  const cues = await adapter.biliSubtitle(view, { video: 'https://www.bilibili.com/video/BV1Jc6TYoEzQ/?p=3' });
  assert.equal(cues.length, 0, '错取的字幕不能被接受');
  assert.equal(cues.status, 'error', '判为 error，让上层重试或降级为无字幕');
});

test('字幕跨度与视频时长吻合时正常接受', async () => {
  const adapter = new MediaAdapter({ capture: { webContentsFor: () => ({}), remote: null } });
  adapter.fetchJson = async (_wc, url) => {
    if (url.includes('/x/web-interface/view?')) {
      return { code: 0, data: { bvid: 'BV1Jc6TYoEzQ', title: '电磁场与电磁波课程', pages: [{ page: 3, cid: 27141342967, part: '静电场', duration: 1143 }] } };
    }
    if (url.includes('/x/player/v2')) {
      return { code: 0, data: { subtitle: { subtitles: [{
        lan: 'ai-zh',
        subtitle_url: '//aisubtitle.hdslb.com/bfs/ai_subtitle/prod/abc?auth_key=1-2-0-3',
      }] } } };
    }
    return { body: [{ from: 1.2, to: 6.24, content: '各位同学大家好' }, { from: 1140.8, to: 1142.3, content: '我们下节课再见，这一节主要讲静电场和高斯定律' }] };
  };
  const view = { containerEl: { querySelector: () => null } };
  const cues = await adapter.biliSubtitle(view, { video: 'https://www.bilibili.com/video/BV1Jc6TYoEzQ/?p=3' });
  assert.equal(cues.length, 2, '时长吻合的字幕必须接受');
  assert.equal(cues[0].text, '各位同学大家好');
});

test('取不到视频时长时跳过核对，不误杀', async () => {
  const adapter = new MediaAdapter({ capture: { webContentsFor: () => ({}), remote: null } });
  adapter.fetchJson = async (_wc, url) => {
    if (url.includes('/x/web-interface/view?')) return { code: 0, data: { bvid: 'BV1Jc6TYoEzQ', title: '电磁场与电磁波课程', pages: [{ page: 3, cid: 27141342967, part: '静电场' }] } };
    if (url.includes('/x/player/v2')) {
      return { code: 0, data: { subtitle: { subtitles: [{ lan: 'ai-zh', subtitle_url: '//aisubtitle.hdslb.com/bfs/ai_subtitle/prod/abc?auth_key=1-2-0-3' }] } } };
    }
    return { body: [{ from: 1.2, to: 4, content: '大家好，这一节讲静电场' }] };
  };
  const view = { containerEl: { querySelector: () => null } };
  const cues = await adapter.biliSubtitle(view, { video: 'https://www.bilibili.com/video/BV1Jc6TYoEzQ/?p=3' });
  assert.equal(cues.length, 1, '无法核对时不能当成不匹配');
});
