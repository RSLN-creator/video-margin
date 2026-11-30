'use strict';
/* Video Margin 纯逻辑单测 */
const assert = require('node:assert');
const L = require('../logic.js');

let pass = 0;
const fails = [];
const t = (name, fn) => {
  try {
    fn();
    pass += 1;
    console.log(`  ok   ${name}`);
  } catch (e) {
    fails.push({ name, msg: e.message });
    console.log(`  FAIL ${name}\n       ${e.message}`);
  }
};

/* ---------- 时间 ---------- */
t('formatTime', () => {
  assert.strictEqual(L.formatTime(0), '00:00');
  assert.strictEqual(L.formatTime(65), '01:05');
  assert.strictEqual(L.formatTime(440), '07:20');
  assert.strictEqual(L.formatTime(3661), '1:01:01');
  assert.strictEqual(L.formatTime(-3), '00:00');
  assert.strictEqual(L.formatTime('x'), '00:00');
});

t('parseTime 与 formatTime 互逆', () => {
  for (const s of [0, 59, 60, 440, 955, 3599, 3661]) {
    assert.strictEqual(L.parseTime(L.formatTime(s)), s, `rt ${s}`);
  }
  assert.strictEqual(L.parseTime('1:01:01'), 3661);
  assert.strictEqual(L.parseTime(''), null);
});

/* ---------- 兼容既有格式 ---------- */
const MX_LINE = '- ![](../../2-源材料/mx-img-x-pt15m55_52s.png) [15:55](https://www.bilibili.com/video/BV1y?t=955#t=15:55.52)';

t('识别 MX 原生格式（图片+链接）', () => {
  const { blocks } = L.scanBlocks(MX_LINE);
  assert.strictEqual(blocks.length, 1);
  assert.strictEqual(blocks[0].sec, 955);
  assert.strictEqual(blocks[0].kind, 'mx');
});

t('识别本插件 bold 格式', () => {
  const { blocks } = L.scanBlocks('- **07:20** [跳转](https://x?t=440) ·\n  正文');
  assert.strictEqual(blocks.length, 1);
  assert.strictEqual(blocks[0].sec, 440);
  assert.strictEqual(blocks[0].kind, 'bold');
});

t('识别纯链接时间格式', () => {
  const { blocks } = L.scanBlocks('- [15:55](https://x?t=955)');
  assert.strictEqual(blocks.length, 1);
  assert.strictEqual(blocks[0].sec, 955);
});

t('frontmatter 不被当成条目', () => {
  const body = '---\nmx-uid: y6sz\nvideo: https://x\n---\n\n' + MX_LINE;
  const { blocks } = L.scanBlocks(body);
  assert.strictEqual(blocks.length, 1);
});

t('多条 MX 条目全部识别', () => {
  const body = [MX_LINE, MX_LINE.replace('[15:55]', '[23:16]').replace('t=955', 't=1396'), MX_LINE.replace('[15:55]', '[30:47]').replace('t=955', 't=1847')].join('\n');
  const { blocks } = L.scanBlocks(body);
  assert.strictEqual(blocks.length, 3);
  assert.deepStrictEqual(blocks.map((b) => b.sec), [955, 1396, 1847]);
});

/* ---------- 插入排序 ---------- */
t('空笔记首条写入', () => {
  const r = L.upsertEntry('', 440, '要点');
  assert.match(r.text, /- \*\*07:20\*\*/);
  assert.strictEqual(r.created, true);
});

t('先 11:00 后补 07:20，前插', () => {
  let b = L.upsertEntry('', 660, '后段').text;
  b = L.upsertEntry(b, 440, '前段').text;
  assert.ok(b.indexOf('07:20') < b.indexOf('11:00'));
});

t('乱序插入 5 条最终升序', () => {
  let b = '';
  for (const s of [600, 120, 300, 30, 900]) b = L.upsertEntry(b, s, `t${s}`).text;
  const got = [...b.matchAll(/^- \*\*([\d:]+)\*\*/gm)].map((m) => L.parseTime(m[1]));
  assert.deepStrictEqual(got, [...got].sort((a, c) => a - c));
});

t('同秒替换而非追加', () => {
  let b = L.upsertEntry('', 60, '旧').text;
  const r = L.upsertEntry(b, 60, '新');
  assert.strictEqual(r.replaced, true);
  assert.ok(!r.text.includes('旧'));
  assert.strictEqual((r.text.match(/01:00/g) || []).length, 1);
});

t('与 MX 旧条目混排时按时间插对位置', () => {
  const body = ['---', 'video: x', '---', '', MX_LINE.replace('[15:55]', '[10:00]').replace('t=955', 't=600')].join('\n');
  const r = L.upsertEntry(body, 440, '中间那条');
  const order = [...r.text.matchAll(/^- .*?(\d{1,2}:\d{2})/gm)].map((m) => L.parseTime(m[1]));
  assert.deepStrictEqual(order, [440, 600], `实际 ${order}`);
});

t('手写正文不被重排', () => {
  const body = '---\nvideo: x\n---\n\n我自己写的话。\n\n- **05:00** 旧';
  const r = L.upsertEntry(body, 600, '新');
  assert.ok(r.text.includes('我自己写的话。'));
  assert.ok(r.text.indexOf('我自己写的话。') < r.text.indexOf('10:00'));
});

t('多行正文缩进成同一列表项', () => {
  const r = L.upsertEntry('', 30, '首行\n- 子项\n| a | b |');
  const lines = r.text.trimEnd().split('\n');
  assert.match(lines[0], /^- \*\*00:30\*\*/);
  for (const l of lines.slice(1)) assert.match(l, /^ {2}\S/);
});

t('null/undefined 不抛', () => {
  assert.doesNotThrow(() => L.upsertEntry(null, 0, 'x'));
  assert.doesNotThrow(() => L.upsertEntry(undefined, 1, 'y'));
});

t('幂等：同内容二次写入不增长', () => {
  let b = L.upsertEntry('', 100, 'A').text;
  b = L.upsertEntry(b, 100, 'A').text;
  assert.strictEqual((b.match(/01:40/g) || []).length, 1);
});

/* ---------- 字幕 ---------- */
t('sliceSubtitle 取窗口', () => {
  const cues = [{ start: 0, text: '零' }, { start: 100, text: '一' }, { start: 105, text: '二' }, { start: 200, text: '三' }];
  assert.strictEqual(L.sliceSubtitle(cues, 100, 110), '一 二');
  assert.strictEqual(L.sliceSubtitle(cues, 150, 160), '');
  assert.strictEqual(L.sliceSubtitle(null, 0, 9), '');
});

t('dedupeCues 去滚动重复', () => {
  const out = L.dedupeCues([
    { start: 1, text: '第一句' },
    { start: 2, text: '第一句' },
    { start: 3, text: '第一句后半' },
    { start: 4, text: '第二句' },
  ]);
  assert.deepStrictEqual(out.map((c) => c.text), ['第一句', '第一句后半', '第二句']);
});

/* ---------- 其它 ---------- */
t('keepLast', () => {
  assert.deepStrictEqual(L.keepLast([1, 2, 3, 4], 2), [3, 4]);
  assert.deepStrictEqual(L.keepLast(null, 2), []);
});

t('sanitizeModelText', () => {
  assert.strictEqual(L.sanitizeModelText('```md\n要点\n```'), '要点');
  assert.strictEqual(L.sanitizeModelText('- **07:20** 要点'), '要点');
});

t('encodeWavPcm16 头正确', () => {
  const wav = L.encodeWavPcm16([new Float32Array(800)], 16000);
  assert.strictEqual(wav.length, 44 + 1600);
  const dv = new DataView(wav.buffer);
  assert.strictEqual(String.fromCharCode(...wav.slice(0, 4)), 'RIFF');
  assert.strictEqual(dv.getUint32(24, true), 16000);
  assert.strictEqual(dv.getUint16(34, true), 16);
  assert.strictEqual(L.encodeWavPcm16([], 16000).length, 0);
});

t('cleanSourceUrl 去追踪参数', () => {
  const out = L.cleanSourceUrl('https://www.bilibili.com/video/BV1mL4y1H7oc/?vd_source=5db5&p=2#t=10');
  assert.ok(!out.includes('vd_source'), out);
  assert.ok(out.includes('BV1mL4y1H7oc'), out);
  assert.ok(out.includes('p=2'), out);
});

t('timestampUrl 拼 t', () => {
  assert.strictEqual(L.timestampUrl('https://www.bilibili.com/video/BV1', 440), 'https://www.bilibili.com/video/BV1?t=440');
  assert.strictEqual(L.timestampUrl('https://x/v?p=2', 440), 'https://x/v?p=2&t=440');
  assert.strictEqual(L.timestampUrl('', 440), '');
});

console.log(`\n${pass} passed, ${fails.length} failed, ${pass + fails.length} total`);
process.exit(fails.length ? 1 : 0);
