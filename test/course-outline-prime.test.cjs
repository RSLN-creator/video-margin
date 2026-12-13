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
