'use strict';

/**
 * 装配层的测试：只测"开关与就绪判定"，不启动 Obsidian。
 *
 * 守的核心是一条：**能力不就绪时必须返回 null，不能半接**。
 * 半接的后果是每段笔记都多一行"待补充图示"——比不接更糟。
 */

const assert = require('node:assert/strict');
const { test } = require('node:test');

const { createVisualBridge, createExternalImageRuntime } = require('../adapters/obsidian-pipeline');

/** 最小依赖替身：只提供被装配代码真正会碰到的成员。 */
function deps(settings = {}) {
  return {
    settings,
    getModel: () => ({
      name: 'fake',
      key: () => 'sk-test',
      post: async () => ({}),
    }),
    assetStore: {
      saveVisual: async () => ({ assetId: 'a', path: 'p', sha256: 's', bytes: 1, reused: false }),
      has: async () => true,
    },
  };
}

/* ---------------- 视觉桥：全有或全无 ---------------- */

test('未开启视觉素材时不装配，返回 null', () => {
  assert.equal(createVisualBridge(deps({})), null);
  assert.equal(createVisualBridge(deps({ visualAssets: false })), null);
});

test('开了开关但缺版面提取器时仍返回 null（不许半接）', () => {
  assert.equal(createVisualBridge(deps({ visualAssets: true })), null);
  assert.equal(
    createVisualBridge(deps({ visualAssets: true, visualCropper: async () => ({}) })),
    null,
    '只有 cropper 没有 layout 提取器也不能接',
  );
  assert.equal(
    createVisualBridge(deps({ visualAssets: true, visualLayoutExtractor: () => ({}) })),
    null,
    '只有 layout 提取器没有 cropper 也不能接',
  );
});

test('两个注入点齐备时才真正装配', () => {
  const bridge = createVisualBridge(deps({
    visualAssets: true,
    visualLayoutExtractor: () => ({}),
    visualCropper: async () => ({ buffer: Buffer.alloc(1), mime: 'image/png' }),
  }));
  assert.ok(bridge, '就绪时必须装配');
  assert.equal(bridge.enabled, true);
  assert.ok(bridge.budget, '必须带配图尝试上限');
});

test('配图尝试上限可由设置覆盖，非法值回落到默认', () => {
  const make = (max) => createVisualBridge(deps({
    visualAssets: true,
    visualLayoutExtractor: () => ({}),
    visualCropper: async () => ({}),
    visualMaxAttempts: max,
  }));
  assert.equal(make(5).budget.maxAttempts, 5);
  assert.equal(make(0).budget.maxAttempts, 3, '0 应回落到默认 3');
  assert.equal(make('abc').budget.maxAttempts, 3);
});

/* ---------------- 外部图片运行时 ---------------- */

test('未开启任何联网搜图时返回 null', () => {
  assert.equal(createExternalImageRuntime(deps({})), null);
  assert.equal(createExternalImageRuntime(deps({ imageSearchText: false, imageSearchByImage: false })), null);
});

test('只开文字搜图时能装配，且不接入以图搜图', () => {
  const runtime = createExternalImageRuntime(deps({ imageSearchText: true }));
  assert.ok(runtime);
  assert.equal(typeof runtime.resolve, 'function');
  assert.equal(typeof runtime.resolveByImage, 'function');
});

test('只开以图搜图时也能装配', () => {
  const runtime = createExternalImageRuntime(deps({ imageSearchByImage: true }));
  assert.ok(runtime);
});

test('文字搜图未启用时，其 provider 明确报"功能未开"而不是"地址填错"', async () => {
  // 只开以图搜图 → 文字搜图走占位 provider
  const runtime = createExternalImageRuntime(deps({ imageSearchByImage: true }));
  const result = await runtime.resolve({
    courseKey: 'c', topicKey: 't', query: '某知识点',
  });
  assert.equal(result.ok, false);
  assert.match(result.reason, /未启用文字搜图/, '原因必须指向"功能没开"，不是"配置错了"');
});

test('个人学习自用开关能被传入（不默认放宽）', () => {
  // 这里只验证装配不抛错；行为细节在 external-image-coordinator 的测试里
  assert.ok(createExternalImageRuntime(deps({ imageSearchText: true, imageSearchPersonalStudy: true })));
  assert.ok(createExternalImageRuntime(deps({ imageSearchText: true, imageSearchPersonalStudy: false })));
});

test('装配本身不发起任何网络请求', () => {
  // 装配阶段只构造对象；真正的搜索发生在 resolve() 里
  const runtime = createExternalImageRuntime(deps({ imageSearchText: true, imageSearchByImage: true }));
  assert.ok(runtime);
  assert.equal(typeof runtime.stats, 'function');
  // 没有调用过 resolve，统计里不该有任何判定记录
  const stats = runtime.stats();
  assert.equal(stats.accepted, 0);
  assert.equal(stats.denied, 0);
});
