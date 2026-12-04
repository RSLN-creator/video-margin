'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { runInNewContext } = require('node:vm');
const { join } = require('node:path');
const root = join(__dirname, '..');
const sandbox={URL,URLSearchParams,module:{exports:{}},require(id){if(id==='obsidian')return Object.fromEntries(['Plugin','PluginSettingTab','Modal'].map(k=>[k,class{}]));if(id==='./player')return{VIEW_TYPE:'video-margin-player'};return require(id.startsWith('./')?join(root,id):id)}};
runInNewContext(readFileSync(join(root,'main.js'),'utf8')+'\nmodule.exports=MediaAdapter;',sandbox);
const MediaAdapter=sandbox.module.exports;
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
