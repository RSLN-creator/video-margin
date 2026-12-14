'use strict';

/** Outline priming: the host plans ahead once it has the whole-course subtitles, so the first segment can use it. */
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { PipelineCoordinator } = require('../application/pipeline-coordinator');

function fakeCoordinator() {
  const stub = Object.create(PipelineCoordinator.prototype);
  stub.outlineCache = new Map();
  stub.calls = [];
  stub.buildCourseOutline = async ({ key, videoMeta = null }) => {
    stub.calls.push({ key, videoMeta });
    const value = '- outline: ' + key;
    stub.outlineCache.set(key, value);
    return value;
  };
  return stub;
}

test('预生成按课程缓存，键不带笔记路径', async () => {
  const stub = fakeCoordinator();
  await stub.primeCourseOutline({ courseId: 'bilibili:BV1xx411c7mD#p1', rows: [], title: '模电' });
  assert.deepEqual(stub.calls.map((call) => call.key), ['bilibili:BV1xx411c7mD']);
  assert.match(stub.outlineCache.get('bilibili:BV1xx411c7mD'), /outline/);
});

test('同一课程重复预生成不会再次调用模型', async () => {
  const stub = fakeCoordinator();
  await stub.primeCourseOutline({ courseId: 'bilibili:BV1xx411c7mD', rows: [], title: '模电' });
  await stub.primeCourseOutline({ courseId: 'bilibili:BV1xx411c7mD#p2', rows: [], title: '模电' });
  assert.deepEqual(stub.calls.map((call) => call.key), ['bilibili:BV1xx411c7mD'], '同名课程只规划一次');
});

test('预生成把分区、简介与 UP 主一起交给课程规划器', async () => {
  const stub = fakeCoordinator();
  const videoMeta = { partition: '知识', uploader: 'CharlieIC', description: '模电期末速成' };
  await stub.primeCourseOutline({
    courseId: 'bilibili:BV1xx411c7mD#p1',
    rows: [],
    title: '模电',
    videoMeta,
  });
  assert.deepEqual(stub.calls[0].videoMeta, videoMeta);
});

test('没有课程身份时直接跳过，不抛错', () => {
  const stub = fakeCoordinator();
  assert.equal(stub.primeCourseOutline({ courseId: '', rows: [] }), null);
  assert.equal(stub.calls.length, 0);
});

function outlineCoordinator(model, persistence = null) {
  const stub = Object.create(PipelineCoordinator.prototype);
  stub.outlineCache = new Map();
  stub.outlineStatus = new Map();
  stub.outlinePriming = new Map();
  stub.stateErrors = [];
  stub.model = model;
  stub.outlinePersistence = persistence;
  return stub;
}

const outlineRows = Array.from({ length: 24 }, (_, i) => ({ startMs: i * 15000, text: `第${i}句反馈讲解` }));

test('大纲请求禁用思考并在失败后重试，解析成功即记录 ready', async () => {
  const calls = [];
  const saved = [];
  const model = {
    async generate(request) {
      calls.push(request);
      if (calls.length === 1) return { raw: '这不是 JSON', finishReason: 'stop' };
      return {
        raw: '```json\n' + JSON.stringify({
          plan: { noteType: 'knowledge', organization: '按反馈类型' },
          outline: [{ title: '反馈的分类', points: ['正负反馈'], startSec: 0, endSec: 120 }],
        }) + '\n```',
        finishReason: 'stop',
      };
    },
  };
  const persistence = { async load() { return null; }, async save(record) { saved.push(record); } };
  const coordinator = outlineCoordinator(model, persistence);
  const text = await coordinator.buildCourseOutline({ key: 'bilibili:cheese:ep1658778', rows: outlineRows, title: '反馈' });

  assert.match(text, /\*\*反馈的分类\*\*/);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].disableThinking, true);
  assert.equal(calls[0].maxTokensCap, 3000);
  assert.equal(coordinator.outlineCache.get('bilibili:cheese:ep1658778'), text);
  assert.equal(coordinator.outlineStatus.get('bilibili:cheese:ep1658778').status, 'ready');
  assert.equal(coordinator.outlineStatus.get('bilibili:cheese:ep1658778').attempts, 2);
  assert.equal(saved[0].text, text);
});

test('持久化的大纲在重启后直接复用，不再调用模型', async () => {
  let called = 0;
  const persistence = {
    async load() { return { key: 'k', status: 'ready', text: '- **旧大纲**', chars: 10 }; },
    async save() {},
  };
  const coordinator = outlineCoordinator({ async generate() { called += 1; return { raw: '' }; } }, persistence);
  const text = await coordinator.buildCourseOutline({ key: 'k', rows: outlineRows, title: '反馈' });
  assert.equal(text, '- **旧大纲**');
  assert.equal(called, 0);
  assert.equal(coordinator.outlineStatus.get('k').persistence, 'disk');
});

test('模型两次都不可解析时给出非空兜底大纲并标注 fallback', async () => {
  let called = 0;
  const coordinator = outlineCoordinator({ async generate() { called += 1; return { raw: '{broken', finishReason: 'length' }; } });
  const text = await coordinator.buildCourseOutline({ key: 'k2', rows: outlineRows, title: '反馈' });
  assert.equal(called, 2);
  assert.match(text, /反馈/);
  assert.equal(coordinator.outlineStatus.get('k2').status, 'fallback');
  assert.match(coordinator.outlineStatus.get('k2').reason, /截断/);
});

test('字幕暂未到达时先跳过，字幕恢复后必须能重新生成并覆盖空缓存', async () => {
  let calls = 0;
  const coordinator = outlineCoordinator({
    async generate() {
      calls += 1;
      return {
        raw: JSON.stringify({ plan: { noteType: 'knowledge' }, outline: [{ title: '反馈的分类', points: ['正负反馈'] }] }),
        finishReason: 'stop',
      };
    },
  });
  assert.equal(await coordinator.buildCourseOutline({ key: 'ep', rows: [], title: '反馈' }), '');
  assert.equal(coordinator.outlineStatus.get('ep').status, 'skipped');
  assert.equal(coordinator.outlineCache.get('ep'), '');

  const text = await coordinator.buildCourseOutline({ key: 'ep', rows: outlineRows, title: '反馈' });
  assert.match(text, /反馈的分类/);
  assert.equal(calls, 1);
  assert.equal(coordinator.outlineStatus.get('ep').status, 'ready');

  const primed = outlineCoordinator({ async generate() { calls += 1; return { raw: '{}' }; } });
  assert.equal(typeof primed.primeCourseOutline({ courseId: 'ep2', rows: [], title: '反馈' })?.then, 'function');
  await primed.outlinePriming.get('ep2');
  const retried = primed.primeCourseOutline({ courseId: 'ep2', rows: outlineRows, title: '反馈' });
  assert.ok(retried, '空缓存且已有足够字幕时必须允许重新预生成');
});
