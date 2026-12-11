'use strict';

/** 大纲预生成：宿主在拿到整门课字幕时提前规划，第一段就能用上。 */
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { PipelineCoordinator } = require('../application/pipeline-coordinator');

function fakeCoordinator() {
  const stub = Object.create(PipelineCoordinator.prototype);
  stub.outlineCache = new Map();
  stub.calls = [];
  stub.buildCourseOutline = async ({ key }) => {
    stub.calls.push(key);
    const value = '- outline: ' + key;
    stub.outlineCache.set(key, value);
    return value;
  };
  return stub;
}

test('预生成按课程缓存，键不带笔记路径', async () => {
  const stub = fakeCoordinator();
  await stub.primeCourseOutline({ courseId: 'bilibili:BV1xx411c7mD#p1', rows: [], title: '模电' });
  assert.deepEqual(stub.calls, ['bilibili:BV1xx411c7mD']);
  assert.match(stub.outlineCache.get('bilibili:BV1xx411c7mD'), /outline/);
});

test('同一课程重复预生成不会再次调用模型', async () => {
  const stub = fakeCoordinator();
  await stub.primeCourseOutline({ courseId: 'bilibili:BV1xx411c7mD', rows: [], title: '模电' });
  await stub.primeCourseOutline({ courseId: 'bilibili:BV1xx411c7mD#p2', rows: [], title: '模电' });
  assert.deepEqual(stub.calls, ['bilibili:BV1xx411c7mD'], '同名课程只规划一次');
});

test('没有课程身份时直接跳过，不抛错', () => {
  const stub = fakeCoordinator();
  assert.equal(stub.primeCourseOutline({ courseId: '', rows: [] }), null);
  assert.equal(stub.calls.length, 0);
});
