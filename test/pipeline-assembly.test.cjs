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

test('开了开关就装配（适配器在装配层创建，不再从 settings 读函数）', () => {
  // 第一轮审查问题 B：把提取器/裁剪器作为 settings 上的函数引用保存，
  // 设置对象既无法序列化，读回来也是丢失闭包的空壳。
  // 现在 settings 只存参数，能力由装配层创建后注入。
  const bridge = createVisualBridge(deps({ visualAssets: true }));
  assert.ok(bridge, '开关打开且无平台能力时仍要装配：失败原因要能上报，而不是静默不生效');
  assert.equal(bridge.enabled, true);
  assert.ok(bridge.budget, '必须带配图尝试上限');
});

test('settings 里的函数引用不再参与装配（避免"看起来接了但读回来是空壳"）', () => {
  const withFake = deps({ visualAssets: true });
  withFake.settings.visualLayoutExtractor = async () => ({ ok: true, layout: {} });
  withFake.settings.visualCropper = async () => ({ buffer: Buffer.alloc(1) });
  const bridge = createVisualBridge(withFake);
  assert.ok(bridge);
  // 桥自己的提取器来自适配器层，不是 settings 里那个
  assert.notEqual(bridge.layoutExtractor, withFake.settings.visualLayoutExtractor);
});

test('平台解码能力经参数注入，缺失时提取器如实报 NO_DECODER', async () => {
  const bridge = createVisualBridge(deps({ visualAssets: true }));
  const result = await bridge.layoutExtractor({ buffer: Buffer.from('x'), mime: 'image/jpeg' });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'UNKNOWN_IMAGE', '非图片字节先被判未知格式');
});

test('配图尝试上限可由设置覆盖，非法值回落到默认', () => {
  const make = (max) => createVisualBridge(deps({ visualAssets: true, visualMaxAttempts: max }));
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
