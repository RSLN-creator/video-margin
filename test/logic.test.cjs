'use strict';
/* Video Margin pure-logic unit tests */
const assert = require('node:assert');
const L = require('../logic.js');
const { toggleTimelineMarkers } = require('../note-presentation');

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

/* ---------- Time ---------- */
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

/* ---------- Backward compatibility ---------- */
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

/* ---------- Insertion ordering ---------- */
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
  // Allow one blank line after the heading for a loose list item; all other body lines must be indented by two spaces.
  for (const l of lines.slice(1)) assert.ok(!l.trim() || /^ {2}\S/.test(l), JSON.stringify(l));
});

t('笔记段落之间的空行保留在同一个块内', () => {
  const r = L.upsertEntry('', 63, '**概念**：A\n\n**应用**：B');
  assert.match(r.text, /\*\*概念\*\*：A\n\n  \*\*应用\*\*：B/);
  const { blocks } = L.scanBlocks(r.text);
  assert.strictEqual(blocks.length, 1);
  assert.ok(blocks[0].text.includes('应用'));
});

t('ensureManagedSection 插在 iframe 之后并留空行', () => {
  const raw = '---\nvideo: x\n---\n<iframe src="x"></iframe>\n';
  const sec = L.ensureManagedSection(raw, '## 随堂笔记');
  assert.strictEqual(sec.created, true);
  assert.match(sec.text, /<\/iframe>\n\n## 随堂笔记\n/);
  const again = L.ensureManagedSection(sec.text, '## 随堂笔记');
  assert.strictEqual(again.created, false);
  assert.strictEqual(again.text, sec.text);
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

/* ---------- Captions ---------- */
t('sliceSubtitle 取窗口', () => {
  const cues = [{ start: 0, text: '零' }, { start: 100, text: '一' }, { start: 105, text: '二' }, { start: 200, text: '三' }];
  assert.strictEqual(L.sliceSubtitle(cues, 100, 110), '一 二');
  assert.strictEqual(L.sliceSubtitle(cues, 150, 160), '');
  assert.strictEqual(L.sliceSubtitle(null, 0, 9), '');
});

t('字幕去重保留独立重复句、短句及同句的时间覆盖', () => {
  const out = L.dedupeCues([
    { start: 1, end: 3, text: '第一句' },
    { start: 2, end: 4, text: '第一句' },
    { start: 4, end: 5, text: '第一句' },
    { start: 5, end: 6, text: '一句' },
    { start: 6, end: 7, text: '一句后半' },
    { start: 6, end: 7, text: '一句后半' },
  ]);
  assert.deepStrictEqual(out, [
    { start: 1, end: 4, text: '第一句' },
    { start: 4, end: 5, text: '第一句' },
    { start: 5, end: 6, text: '一句' },
    { start: 6, end: 7, text: '一句后半' },
  ]);
  assert.strictEqual(L.sliceSubtitle(out, 3.5, 4), '第一句');
  assert.strictEqual(L.sliceSubtitle(out, 5, 7), '一句 一句后半');
});

/* ---------- Other ---------- */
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

/* ---------- Secrets and preflight checks ---------- */
t('resolveKey 密钥库优先、明文回落、都空为 null', () => {
  assert.strictEqual(L.resolveKey({ secret: 'sk-secret', legacy: 'sk-legacy' }), 'sk-secret');
  assert.strictEqual(L.resolveKey({ secret: '', legacy: 'sk-legacy' }), 'sk-legacy');
  assert.strictEqual(L.resolveKey({ secret: '  ', legacy: '  ' }), null);
  assert.strictEqual(L.resolveKey({}), null);
  assert.strictEqual(L.resolveKey(null), null);
});

t('maskKey 只露首尾', () => {
  const m = L.maskKey('sk-abcdef1234567890');
  // Sixteen characters are shorter than 24, so the new rule masks the entire value; exposing seven characters of a 13–23-character secret would be less safe.
  assert.strictEqual(m, '••••••••');

  const long = 'sk-' + 'a'.repeat(28) + '7f3a';
  const m2 = L.maskKey(long);
  assert.ok(m2.startsWith('sk-'), m2);
  assert.ok(m2.endsWith('7f3a'), m2);
  assert.ok(!m2.includes('aaaa'), m2);
  assert.strictEqual(L.maskKey(''), '');
  assert.strictEqual(L.maskKey(null), '');
});

t('preflightReason 四条失败分支 + 通过', () => {
  const ok = L.preflightReason({ hasKey: true, model: 'deepseek-flash', withImages: true, hasFile: true, hasView: true });
  assert.strictEqual(ok.ok, true);
  assert.strictEqual(ok.code, 'ok');

  const nokey = L.preflightReason({ hasKey: false, model: 'deepseek-flash', withImages: false, hasFile: true });
  assert.strictEqual(nokey.code, 'nokey');
  assert.ok(nokey.message.length > 0);

  const novision = L.preflightReason({ hasKey: true, model: 'deepseek-v4-pro', withImages: true, hasFile: true });
  assert.strictEqual(novision.code, 'novision');

  // Pro is valid when image input is disabled.
  assert.strictEqual(
    L.preflightReason({ hasKey: true, model: 'deepseek-v4-pro', withImages: false, hasFile: true }).ok,
    true,
  );

  assert.strictEqual(L.preflightReason({ hasKey: true, model: 'deepseek-flash', withImages: true, hasFile: false }).code, 'nofile');
  assert.strictEqual(L.preflightReason({ hasKey: true, hasView: false }).code, 'noview');
});

t('tweenScale 夹取与端点', () => {
  assert.strictEqual(L.tweenScale(24, 34, 0), 24);
  assert.strictEqual(L.tweenScale(24, 34, 1), 34);
  assert.strictEqual(L.tweenScale(24, 34, 0.5), 29);
  assert.strictEqual(L.tweenScale(24, 200, 1, { min: 10, max: 60 }), 60);
  assert.strictEqual(L.tweenScale(24, -100, 1, { min: 10, max: 60 }), 10);
  assert.strictEqual(L.tweenScale(24, 34, NaN), 24);
});

t('errorCode 归类且不含密钥字样', () => {
  assert.strictEqual(L.errorCode(new Error('未填写 DeepSeek API Key（设置 → Video Margin）')), 'nokey');
  assert.strictEqual(L.errorCode(new Error('HTTP 401 {"error":"bad key"}')), 'auth');
  assert.strictEqual(L.errorCode(new Error('HTTP 429 slow down')), 'quota');
  assert.strictEqual(L.errorCode(new Error('The operation was aborted')), 'timeout');
  assert.strictEqual(L.errorCode(new Error('fetch failed')), 'network');
  assert.strictEqual(L.errorCode(new Error('HTTP 500 oops')), 'server');
  assert.strictEqual(L.errorCode(new Error('模型返回为空')), 'empty');
  assert.strictEqual(L.errorCode(new Error('somethin else')), 'error');
});

t('videoKey 同一视频归一、不同视频区分', () => {
  const a = 'https://www.bilibili.com/video/BV1mL4y1H7oc/?vd_source=abc';
  const b = 'https://www.bilibili.com/video/BV1mL4y1H7oc?t=146';
  const c = 'https://www.bilibili.com/video/BV1At421h7Ui';
  // Tracking parameters and the `t` parameter do not affect identity.
  assert.strictEqual(L.videoKey(a), L.videoKey(b));
  assert.notStrictEqual(L.videoKey(a), L.videoKey(c));
  assert.strictEqual(L.videoKey(a), 'bilibili:BV1mL4y1H7oc');
  assert.strictEqual(L.videoKey('https://www.bilibili.com/video/av12345/?spm=1'), 'bilibili:av12345');
  assert.strictEqual(L.videoKey(''), '');
  // Each part has a distinct key because it represents different content, while the loose key remains the same for the course video.
  const p2 = 'https://www.bilibili.com/video/BV1mL4y1H7oc?p=2';
  assert.strictEqual(L.videoKey(p2), 'bilibili:BV1mL4y1H7oc#p2');
  assert.strictEqual(L.videoKeyLoose(p2), L.videoKey(a));
  // For non-Bilibili URLs, preserve parameters that distinguish content.
  assert.strictEqual(L.videoKey('https://example.com/a/b'), 'example.com/a/b');
  assert.notStrictEqual(L.videoKey('https://example.com/w?v=1'), L.videoKey('https://example.com/w?v=2'));
});

t('AI 条目与 MX 手动截图按时间轴混排', () => {
  // Real MX note format: an image line from a manually captured screenshot.
  const mx = [
    '- ![](img1.png) [02:26](https://x?t=146#t=02:26.32) ',
    '- ![](img2.png) [05:35](https://x?t=335#t=05:35.31) ',
    '- ![](img3.png) [10:06](https://x?t=606#t=10:06.56) ',
  ].join('\n');
  const head = (t) => `- **${L.formatTime(t)}** · ${L.VM_MARK}`;

  let cur = mx;
  // Deliberately write entries out of order: middle, first, then last.
  for (const t of [400, 30, 800]) cur = L.upsertEntry(cur, t, `AI ${t}`, { head: head(t) }).text;

  const { blocks } = L.scanBlocks(cur);
  const secs = blocks.map((b) => b.sec);
  assert.deepStrictEqual(secs, [30, 146, 335, 400, 606, 800], `实际 ${secs}`);

  // Mixed ordering: AI content and screenshots alternate instead of placing all screenshots at the end.
  const kinds = blocks.map((b) => b.kind);
  assert.deepStrictEqual(kinds, ['bold', 'mx', 'mx', 'bold', 'mx', 'bold'], `实际 ${kinds}`);

  // Preserve every character of existing screenshot lines.
  for (const line of mx.split('\n')) assert.ok(cur.includes(line), `丢了：${line}`);
});

t('插入到已有 MX 笔记时保留手写正文与 frontmatter', () => {
  const raw = [
    '---',
    'title: 测试',
    'video: https://www.bilibili.com/video/BV1mL4y1H7oc',
    'mx-uid: abc',
    '---',
    '',
    '- ![](i.png) [01:00](https://x?t=60) ',
    '手写的一行笔记',
    '',
    '- ![](j.png) [03:00](https://x?t=180) ',
  ].join('\n');
  const head = `- **${L.formatTime(120)}** · ${L.VM_MARK}`;
  const out = L.upsertEntry(raw, 120, 'AI 内容', { head }).text;
  assert.ok(out.includes('mx-uid: abc'), 'frontmatter 丢了');
  assert.ok(out.includes('手写的一行笔记'), '手写正文丢了');
  const { blocks } = L.scanBlocks(out);
  assert.deepStrictEqual(blocks.map((b) => b.sec), [60, 120, 180], `实际 ${blocks.map((b) => b.sec)}`);
});

/* ---------- Review regressions: data safety ---------- */

t('代码块内的示例不被当成条目（围栏保护）', () => {
  const raw = [
    '```md',
    '- **00:30** 示例写法一',
    '- **09:00** 示例写法二',
    '```',
    '- **05:00** 真笔记',
  ].join('\n');
  const { blocks } = L.scanBlocks(raw);
  assert.deepStrictEqual(blocks.map((b) => b.sec), [300], `实际 ${blocks.map((b) => b.sec)}`);

  // Code blocks must remain unchanged after insertion and must not be split.
  const head = `- **${L.formatTime(600)}** · ${L.VM_MARK}`;
  const out = L.upsertEntry(raw, 600, '新笔记', { head }).text;
  assert.ok(out.includes('```md\n- **00:30** 示例写法一\n- **09:00** 示例写法二\n```'), `代码块被破坏：\n${out}`);
  assert.ok(out.includes('- **05:00** 真笔记'), '真笔记丢了');
});

t('~~~ 围栏同样受保护', () => {
  const raw = ['~~~', '- **01:00** 示例', '~~~', '- **02:00** 真的'].join('\n');
  const { blocks } = L.scanBlocks(raw);
  assert.deepStrictEqual(blocks.map((b) => b.sec), [120]);
});

t('同一秒重写只替换条目自己的行，保留手写续行之外的内容', () => {
  const raw = [
    '- **01:00** 旧条目',
    '  旧正文',
    '',
    '手写：我想保留这段',
    '',
    '- **05:00** B',
  ].join('\n');
  const head = `- **${L.formatTime(60)}** · ${L.VM_MARK}`;
  const out = L.upsertEntry(raw, 60, '新正文', { head }).text;
  assert.ok(out.includes('手写：我想保留这段'), `手写段落被吃了：\n${out}`);
  assert.ok(out.includes('新正文'), '新内容没写进去');
  assert.ok(!out.includes('旧正文'), '旧正文应被替换');
  assert.ok(out.includes('- **05:00** B'), '后续条目丢了');
});

t('夹在条目中间的手写段落写入后不丢', () => {
  const raw = ['- **01:00** A', '', '## 我自己的标题', '', '手写表格：', '', '- **03:00** C'].join('\n');
  const head = `- **${L.formatTime(120)}** · ${L.VM_MARK}`;
  const out = L.upsertEntry(raw, 120, 'B', { head }).text;
  assert.ok(out.includes('## 我自己的标题'), '标题丢了');
  assert.ok(out.includes('手写表格：'), '手写内容丢了');
  const { blocks } = L.scanBlocks(out);
  assert.deepStrictEqual(blocks.map((b) => b.sec), [60, 120, 180], `实际 ${blocks.map((b) => b.sec)}`);
});

t('同一秒是 MX 手动截图时不覆盖，排在它后面', () => {
  const mx = '- ![](img.png) [10:00](https://x?t=600#t=10:00.00) ';
  const raw = [mx, '- **20:00** 后面那条'].join('\n');
  const head = `- **${L.formatTime(600)}** · ${L.VM_MARK}`;
  const out = L.upsertEntry(raw, 600, 'AI 也记这一秒', { head }).text;
  assert.ok(out.includes(mx), 'MX 截图被覆盖了');
  assert.ok(out.includes('AI 也记这一秒'), 'AI 条目没写进去');
  // Screenshots first, followed by AI content.
  assert.ok(out.indexOf(mx) < out.indexOf('AI 也记这一秒'), '顺序错');
});

t('applyTidy 语义：removeBlocks 只删指定块', () => {
  const raw = ['---', 'title: t', '---', '', '- **01:00** A', '  正文A', '', '手写保留', '', '- **02:00** B', '  正文B'].join('\n');
  const { blocks } = L.scanBlocks(raw);
  const out = L.removeBlocks(raw, blocks.map((b) => ({ start: b.start, bodyEnd: b.bodyEnd })));
  assert.ok(out.includes('title: t'), 'frontmatter 丢了');
  assert.ok(out.includes('手写保留'), '手写内容丢了');
  assert.ok(!out.includes('正文A'), 'A 没删掉');
  assert.ok(!out.includes('正文B'), 'B 没删掉');
});

t('splitBlockText 拆出头部与正文', () => {
  const r = L.splitBlockText('- **01:00** 头\n  第一行\n  第二行');
  assert.strictEqual(r.head, '- **01:00** 头');
  assert.strictEqual(r.body, '第一行\n第二行');
});

t('videoKey 保留分 P，不同 P 不共用笔记', () => {
  const p1 = 'https://www.bilibili.com/video/BV1mL4y1H7oc?p=1';
  const p2 = 'https://www.bilibili.com/video/BV1mL4y1H7oc?p=2';
  assert.notStrictEqual(L.videoKey(p1), L.videoKey(p2));
  assert.strictEqual(L.videoKeyLoose(p1), L.videoKeyLoose(p2), '宽松 key 应认为同一视频');
  // Preserve content parameters for non-Bilibili URLs.
  assert.notStrictEqual(L.videoKey('https://x.com/watch?v=AAA'), L.videoKey('https://x.com/watch?v=BBB'));
  // Tracking parameters do not affect identity.
  assert.strictEqual(L.videoKey('https://x.com/watch?v=AAA&utm_source=z'), L.videoKey('https://x.com/watch?v=AAA'));
});

t('errorCode 先看状态码，不被返回体文本带偏', () => {
  assert.strictEqual(L.errorCode(new Error('HTTP 500 upstream 401')), 'server');
  assert.strictEqual(L.errorCode(new Error('ASR 503 unauthorized upstream')), 'server');
  assert.strictEqual(L.errorCode(new Error('HTTP 400 aborted by upstream')), 'error');
  assert.strictEqual(L.errorCode(new Error('HTTP 401 {"error":"bad key"}')), 'auth');
  assert.strictEqual(L.errorCode(new Error('HTTP 429 slow down')), 'quota');
});

t('maskKey 短密钥全打码', () => {
  assert.strictEqual(L.maskKey('sk-abcdefgh9012'), '••••••••', '15 字符不应露出 7 位');
  const long = 'sk-' + 'a'.repeat(28) + '84ed';
  const m = L.maskKey(long);
  assert.ok(m.startsWith('sk-') && m.endsWith('84ed'), m);
  assert.ok(!m.includes('aaaa'), m);
});

t('timestampUrl 不产生重复 t 参数', () => {
  const out = L.timestampUrl('https://www.bilibili.com/video/BV1?p=2&t=146', 955);
  assert.strictEqual((out.match(/[?&]t=/g) || []).length, 1, out);
  assert.ok(out.includes('t=955'), out);
  assert.ok(out.includes('p=2'), out);
});

t('时间插入模板保留可解析的时间锚，并拒绝多行及注释', () => {
  const head = L.timestampHead('**{{time}}** [回放 {{seconds}} 秒]({{url}})', 63.5, 'https://example.org/a(b)?t=63');
  assert.equal(head, '- **01:03** [回放 63 秒](https://example.org/a%28b%29?t=63)');
  assert.equal(L.scanBlocks(head).blocks[0].sec, 63);
  assert.throws(() => L.timestampHead('**{{time}}** <!-- comment -->', 1, 'https://example.org'));
});

t('笔记目标目录允许嵌套库内路径，拒绝路径穿越及 Windows 绝对路径', () => {
  assert.equal(L.noteFolderPath('课程\\视频笔记'), '课程/视频笔记');
  assert.equal(L.noteFolderPath(''), '');
  assert.throws(() => L.noteFolderPath('课程/../其他'));
  assert.throws(() => L.noteFolderPath('C:\\其他'));
});

t('每日笔记链接保留模板、代码示例、下一节和 CRLF，重复添加无变化', () => {
  const link = '[[课程/数字电路]]';
  const raw = ['---', 'tags: [daily]', '---', '```md', '## 视频随堂笔记', '```', '', '## 视频随堂笔记', '', '- [[旧课程]]', '', '## 手写', '保留原文', ''].join('\r\n');
  const next = L.addDailyNoteLink(raw, link);
  assert.equal(next, raw.replace('- [[旧课程]]', `- [[旧课程]]\r\n- ${link}`));
  assert.equal(L.addDailyNoteLink(next, link), next);
  assert.equal(L.addDailyNoteLink('## 视频随堂笔记', link), `## 视频随堂笔记\n\n- ${link}\n`);
  assert.equal(L.addDailyNoteLink('## 手写\n保留原文\n', link), `## 手写\n保留原文\n\n## 视频随堂笔记\n\n- ${link}\n`);
});

t('模型输入区分前文与当前证据，保留对同一知识点的新例子', () => {
  const text = L.buildNoteEvidenceText({ title: '数字逻辑', from: 73, at: 86,
    context: '与运算对应交集。', subtitle: '例如有 A/B 两个集合。Y 等于 A 交 B。' }, 0);
  const [background, evidence] = text.split('【当前区间的证据】');
  assert.match(background, /仅用于理解指代[\s\S]*与运算对应交集/);
  assert.match(evidence, /例如有 A\/B 两个集合[\s\S]*保留本段补充的例子/);
  assert.doesNotMatch(evidence, /画面：/);
});

t('预览隐藏账本所属条目的时间头，保留手写时间段与公式', () => {
  const generated = '- **00:12** [跳转](https://example.org/?t=12)\n\n  $$x=1$$';
  const manual = '- **00:34** [跳转](https://example.org/?t=34)\n\n  手写正文';
  const source = `## 随堂笔记\n\n${generated}\n\n${manual}\n`;
  assert.equal(L.withoutPreviewTimeline(source, undefined, text => text === generated),
    `## 随堂笔记\n\n$$x=1$$\n\n${manual}\n`);
});

t('含围栏的课程条目可在预览去掉时间锚，写入扫描保守处理', () => {
  const generated = '- **00:12** [跳转](https://example.org/?t=12)\n\n  ```js\n  const x = 1;\n  ```';
  const raw = `## 随堂笔记\n\n${generated}\n\n手写段落\n`;
  assert.ok(!L.scanBlocks(raw).blocks[0].text.includes('const x'));
  const preview = L.withoutPreviewTimeline(raw, undefined, text => text === generated);
  assert.equal(preview, '## 随堂笔记\n\n```js\nconst x = 1;\n```\n\n手写段落\n');
});

t('整段字幕更新原全文章节但不覆盖 frontmatter、编辑及后续章节', () => {
  const cues = [{ start: 2, text: '后句' }, { start: 1, text: '前句' }];
  const source = '---\ntags: [daily]\n---\n\n# 课程\n保留正文\n\n## 全文\n\n旧字幕\n\n## 随堂笔记\n\n手写课堂笔记\n';
  const result = L.upsertFullTranscript(source, cues);
  assert.match(result, /^---\ntags: \[daily\]\n---/);
  assert.match(result, /保留正文[\s\S]*- \*\*00:01\*\* 前句[\s\S]*- \*\*00:02\*\* 后句/);
  assert.match(result, /## 随堂笔记\n\n手写课堂笔记/);
  assert.doesNotMatch(result, /旧字幕/);
  assert.equal(L.upsertFullTranscript(result, cues), result);
});

t('时间轴显示开关只标记插件所有的时间头，不删除链接、正文或手写锚', () => {
  const generated = '- **00:12** [跳转](https://example.org/?t=12)\n\n  课程概念';
  const manual = '- **00:34** [跳转](https://example.org/?t=34)\n\n  手写正文';
  const source = `## 随堂笔记\n\n${generated}\n\n${manual}\n`;
  const hidden = toggleTimelineMarkers(source, undefined, false);
  assert.ok(hidden.includes('[跳转](https://example.org/?t=12)'));
  assert.ok(hidden.includes('[跳转](https://example.org/?t=34)'));
  assert.ok(hidden.includes('<!-- vm-preview-hidden -->'));
  assert.equal(toggleTimelineMarkers(hidden), source);
  assert.equal(toggleTimelineMarkers(`## 手写\n\n${manual}\n`, undefined, false), `## 手写\n\n${manual}\n`);
});

console.log(`\n${pass} passed, ${fails.length} failed, ${pass + fails.length} total`);
process.exit(fails.length ? 1 : 0);
