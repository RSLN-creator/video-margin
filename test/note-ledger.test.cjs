'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { NoteLedger } = require('../note-ledger');
const { legacyNoteMarkers, upsertManagedEntry } = require('../logic');
const heading = '## 随堂笔记';

test('迁移只删随堂笔记标题行的旧标记，保留时间戳、换行和手写示例', () => {
  const id = '0123456789abcdef-10-20';
  const marked = `- **00:01** [跳转](https://example.org) · \\<!-- vm --> <!-- vm-segment:${id} -->`;
  const before = ['## 手写', marked, heading, '```md', marked, '```', marked, '', '  $x=1$', ''].join('\r\n');
  const result = legacyNoteMarkers(before, heading);
  assert.deepEqual(result.segments, [id]);
  assert.equal(result.text, before.replace(`${marked}\r\n\r\n`, '- **00:01** [跳转](https://example.org)\r\n\r\n'));
});

test('纯 Markdown 插入不会覆盖同秒手写条目', () => {
  const note = upsertManagedEntry(`${heading}\n\n- **00:01**\n\n  手写内容\n`, heading, 1, '新生成内容', { insertOnly: true });
  assert.match(note, /手写内容[\s\S]*新生成内容/);
  assert.doesNotMatch(note, /<!-- vm/);
});

test('恢复已经落笔的片段，重试不覆盖手写修改，改名仍保留片段身份', async () => {
  let stored = { version: 1, notes: {} }, text = '原文', writes = 0, fail = true;
  const ledger = new NoteLedger(() => structuredClone(stored), (state) => {
    if (fail && writes) throw new Error('模拟确认前退出');
    stored = structuredClone(state);
  });
  const write = (path) => ledger.commit(path, () => text, (_, next) => { text = next; writes++; },
    (raw, note) => note.segments.id ? null : { text: `${raw}\n落笔`, segments: ['id'] });
  await assert.rejects(write('old.md'), /模拟确认前退出/);
  fail = false;
  assert.equal(await write('old.md'), false);
  await ledger.rename('old.md', 'new.md');
  text += '\n手写';
  assert.equal(await write('new.md'), false);
  assert.equal(writes, 1);
  assert.match(text, /手写$/);
});

test('恢复时笔记被改动，拒绝推测写入', async () => {
  let state = { version: 1, notes: {} }, text = '原文';
  const ledger = new NoteLedger(() => structuredClone(state), (data) => { state = structuredClone(data); });
  const write = () => ledger.commit('a.md', () => text, () => { throw new Error('模拟写入中断'); },
    () => ({ text: '新正文', segments: ['id'] }));
  await assert.rejects(write(), /模拟写入中断/);
  text = '用户已改';
  await assert.rejects(write(), /已改变/);
  assert.equal(text, '用户已改');
});
