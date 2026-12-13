'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const {
  indexParagraphs,
  classifyParagraphOwnership,
  buildRollupMessage,
  parseRollupPlan,
  validateRollupPlan,
  applyRollupPlan,
} = require('../note/note-rollup');
const { NoteRollupService } = require('../application/note-rollup-service');

const note = [
  '---',
  'video: BV1',
  '---',
  '',
  '## 随堂笔记',
  '',
  '### 旧结构',
  '',
  '定义段落。',
  '',
  '公式段落。',
  '',
  '例题段落。',
  '',
  '## 手写复盘',
  '',
  '不能动。',
].join('\n');

test('整篇整理只索引随堂笔记正文，外部章节保持不动', () => {
  const index = indexParagraphs(note);
  assert.equal(index.paragraphs.length, 4);
  assert.match(buildRollupMessage(index), /不得改写段落文字/);
  const result = applyRollupPlan(index, validateRollupPlan({
    sections: [{ title: '概念与推导', paragraphIds: ['p1', 'p2', 'p3', 'p4'] }],
  }, index.paragraphs));
  assert.match(result, /## 手写复盘\n\n不能动/);
});

test('整理不改外部手写区的 CRLF、空行或代码格式', () => {
  const raw = [
    '---',
    'video: BV1',
    '---',
    '',
    '## 随堂笔记',
    '',
    '定义。',
    '',
    '例题。',
    '',
    '## 手写复盘',
    '',
    '```text',
    '保留',
    '',
    '',
    '空行',
    '```',
    '',
    '',
    '尾注。',
    '',
  ].join('\r\n');
  const index = indexParagraphs(raw);
  const result = applyRollupPlan(index, validateRollupPlan({
    sections: [{ title: '概念与例题', paragraphIds: ['p1', 'p2'] }],
  }, index.paragraphs));
  assert.ok(result.startsWith('---\r\nvideo: BV1\r\n---\r\n\r\n## 随堂笔记'));
  assert.ok(result.endsWith(index.after), '小节后的手写内容必须逐字保留');
  assert.ok(result.includes('```text\r\n保留\r\n\r\n\r\n空行\r\n```'), '代码块内空行不能被压缩');
});

test('模型只能引用已有段落，不能省略或用未知 ID', () => {
  const index = indexParagraphs(note);
  const omitted = validateRollupPlan({ sections: [{ title: 'A', paragraphIds: ['p1', 'p2'] }] }, index.paragraphs);
  assert.equal(omitted.ok, false);
  assert.match(omitted.reason, /遗漏/);
  const unknown = validateRollupPlan({ sections: [{ title: 'A', paragraphIds: ['p1', 'p2', 'p3', 'p4', 'p9'] }] }, index.paragraphs);
  assert.equal(unknown.ok, false);
  assert.match(unknown.reason, /未知/);
});

test('非完全重复段落不能删除，完全重复段落可以', () => {
  const withDuplicate = note.replace('例题段落。', '定义段落。');
  const index = indexParagraphs(withDuplicate);
  const allow = validateRollupPlan({
    sections: [{ title: '概念', paragraphIds: ['p1', 'p2', 'p3'] }],
    dropParagraphIds: ['p4'],
  }, index.paragraphs);
  assert.equal(allow.ok, true);
  const reject = validateRollupPlan({
    sections: [{ title: '概念', paragraphIds: ['p1', 'p2', 'p3'] }],
    dropParagraphIds: ['p4'],
  }, indexParagraphs(note).paragraphs);
  assert.equal(reject.ok, false);
});

test('整理计划输出可以被容错解析', () => {
  const parsed = parseRollupPlan('```json\n{"sections":[{"title":"A","paragraphIds":["p1"]}]}\n```');
  assert.equal(parsed.sections[0].title, 'A');
});

test('手写或来源不明段落被识别为保护内容，插件段落可整理', () => {
  const index = indexParagraphs(note);
  const ownership = classifyParagraphOwnership(index, ['定义段落。', '公式段落。']);
  assert.deepEqual(ownership.managedIds, ['p2', 'p3']);
  assert.deepEqual(ownership.protectedIds, ['p1', 'p4']);
});

test('装配层把草稿的 ## 降成 ### 后，标题不再被当成手写段落', () => {
  const markdown = '## 随堂笔记\n\n### 场效应管的两种分类\n\n正文段落。';
  const index = indexParagraphs(markdown);
  const ownership = classifyParagraphOwnership(index, ['## 场效应管的两种分类\n\n正文段落。']);
  assert.deepEqual(ownership.protectedIds, []);
  assert.deepEqual(ownership.managedIds, ['p1', 'p2']);
});

test('草稿里没出现过的标题仍然保护，不能被自动整理改写', () => {
  const markdown = '## 随堂笔记\n\n### 我自己加的标题\n\n正文段落。';
  const index = indexParagraphs(markdown);
  const ownership = classifyParagraphOwnership(index, ['正文段落。']);
  assert.deepEqual(ownership.protectedIds, ['p1']);
});

function serviceJobs(count, targetPath) {
  const drafts = [
    '### 旧结构\n\n定义段落。',
    '公式段落。',
    '例题段落。',
  ];
  return Array.from({ length: count }, (_, index) => ({
    jobId: `job-${index}`,
    status: 'committed',
    targetPath,
    updatedAtMs: 1000 + index,
    draft: { markdown: drafts[index] || '公式段落。' },
    evidence: { bundle: { frames: [] } },
  }));
}

function makeRollupService({
  raw = note,
  all = serviceJobs(6, 'notes/a.md'),
  commitNote = async () => {},
} = {}) {
  const saved = [];
  const modelCalls = [];
  const instance = new NoteRollupService({
    jobStore: { all: async () => all },
    model: {
      generate: async (request) => {
        modelCalls.push(request);
        return {
          raw: '{"sections":[{"title":"概念与推导","paragraphIds":["p1","p2","p3","p4"]}]}',
        };
      },
    },
    getFile: () => ({ path: 'notes/a.md' }),
    readNote: async () => raw,
    commitNote,
    saveSettings: async (settings) => saved.push(JSON.parse(JSON.stringify(settings))),
    now: () => 5000,
  });
  return { instance, modelCalls, saved };
}

test('检查点整理首轮只建基线，六段后才请求模型并 CAS 提交', async () => {
  const { instance, modelCalls } = makeRollupService();
  const settings = {
    autoRollupEverySegments: 6,
    autoRollupAtSection: true,
    minSegmentsBeforeSectionRollup: 3,
    noteRollupState: {},
  };
  const record = {
    targetPath: 'notes/a.md',
    updatedAtMs: 2000,
    draft: { section: { action: 'continue' } },
  };

  const baseline = await instance.maybeRun({ record, settings });
  assert.equal(baseline.applied, false);
  assert.equal(modelCalls.length, 0);
  assert.equal(settings.noteRollupState['notes/a.md'].lastResult, 'baseline');

  settings.noteRollupState['notes/a.md'].lastRollupAtMs = 0;
  const commits = [];
  const second = makeRollupService({
    commitNote: async (file, before, after) => commits.push({ file, before, after }),
  });
  const applied = await second.instance.maybeRun({ record, settings });
  assert.equal(applied.applied, true);
  assert.equal(second.modelCalls.length, 1);
  assert.equal(commits.length, 1);
  assert.equal(commits[0].before, note);
  assert.match(commits[0].after, /## 手写复盘\n\n不能动/);
});

test('检查点时存在手写段落则延期，不请求模型', async () => {
  const raw = note.replace('例题段落。', '例题段落。\n\n用户手写复盘。');
  const { instance, modelCalls } = makeRollupService({ raw });
  const settings = {
    autoRollupEverySegments: 6,
    autoRollupAtSection: true,
    minSegmentsBeforeSectionRollup: 3,
    noteRollupState: {
      'notes/a.md': { lastRollupAtMs: 0, lastResult: 'baseline' },
    },
  };
  const result = await instance.maybeRun({
    record: {
      targetPath: 'notes/a.md',
      updatedAtMs: 2000,
      draft: { section: { action: 'continue' } },
    },
    settings,
  });
  assert.equal(result.applied, false);
  assert.equal(modelCalls.length, 0);
  assert.equal(settings.noteRollupState['notes/a.md'].lastResult, 'deferred-managed-content');
});

test('CAS 冲突如实失败，不把用户改动当成已整理', async () => {
  const { instance } = makeRollupService({
    commitNote: async () => { throw new Error('笔记在整理期间已改变'); },
  });
  const settings = {
    autoRollupEverySegments: 6,
    autoRollupAtSection: true,
    minSegmentsBeforeSectionRollup: 3,
    noteRollupState: {
      'notes/a.md': { lastRollupAtMs: 0, lastResult: 'baseline' },
    },
  };
  await assert.rejects(() => instance.maybeRun({
    record: {
      targetPath: 'notes/a.md',
      updatedAtMs: 2000,
      draft: { section: { action: 'continue' } },
    },
    settings,
  }), /整理期间已改变/);
  assert.equal(settings.noteRollupState['notes/a.md'].lastResult, 'failed');
  assert.match(settings.noteRollupState['notes/a.md'].reason, /已改变/);
});
