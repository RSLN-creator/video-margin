'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { parseJudge, normalizeVerdict, createExternalImageJudge } = require('../adapters/external-image-judge');
const { resolveModelRequestConfig } = require('../ai/model-request-config');

test('视觉审核解析代码围栏和嵌在文字中的 JSON', () => {
  assert.equal(parseJudge('```json\n{"ok":true}\n```').ok, true);
  assert.equal(parseJudge('结果：{"ok":false,"reason":"装饰图"}').reason, '装饰图');
});

test('低相关、水印和 UI 截图一律拒绝', () => {
  assert.equal(normalizeVerdict({ ok: true, relevance: 2, quality: 5 }).ok, false);
  assert.equal(normalizeVerdict({ ok: true, relevance: 5, quality: 5, flags: { watermark: true } }).ok, false);
  assert.equal(normalizeVerdict({ ok: true, relevance: 4, quality: 4, flags: { screenshotUi: true } }).ok, false);
  assert.equal(normalizeVerdict({ ok: true, relevance: 4, quality: 4 }).ok, true);
});

test('审核器只发送图片和主题，不写资产路径', async () => {
  let body = null;
  const judge = createExternalImageJudge({
    model: {
      post: async (_path, payload) => {
        body = payload;
        return { choices: [{ message: { content: '{"ok":true,"relevance":4,"quality":4,"reason":"清晰示意图"}' } }] };
      },
    },
  });
  const result = await judge({
    buffer: Buffer.from([0x89, 0x50, 0x4e, 0x47]),
    mime: 'image/png',
    topic: 'KCL 节点电流',
    pageUrl: 'https://commons.wikimedia.org/wiki/File:KCL.svg',
  });
  assert.equal(result.ok, true);
  assert.match(JSON.stringify(body), /data:image\/png;base64/);
  assert.doesNotMatch(JSON.stringify(body), /Video Notes\/_assets/);
  assert.equal(body.max_tokens, resolveModelRequestConfig({ task: 'judge' }).maxTokens);
  assert.deepEqual(body.thinking, { type: 'disabled' });
  assert.equal(body.temperature, 0);
});
