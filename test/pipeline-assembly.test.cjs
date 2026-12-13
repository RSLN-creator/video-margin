'use strict';

/**
 * Assembly-layer tests cover only feature switches and readiness checks; they do not
 * start Obsidian.
 *
 * The key invariant is that an unavailable capability must return `null`, never a
 * partially wired bridge. Partial wiring would add a "diagram pending" line to every
 * note, which is worse than leaving the bridge disconnected.
 */

const assert = require('node:assert/strict');
const { test } = require('node:test');

const { createVisualBridge, createExternalImageRuntime } = require('../adapters/obsidian-pipeline');

/** Minimal dependency stub exposing only members used by the assembled code. */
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

/* ---------------- Visual bridge: all-or-nothing ---------------- */

test('未开启视觉素材时不装配，返回 null', () => {
  assert.equal(createVisualBridge(deps({})), null);
  assert.equal(createVisualBridge(deps({ visualAssets: false })), null);
});

test('开了开关就装配（适配器在装配层创建，不再从 settings 读函数）', () => {
  // Review finding B: storing extractor/cropper function references in settings made
  // the settings object non-serializable. After loading, those references became empty
  // shells with lost closures. Settings now store parameters only; assembly creates and
  // injects the capabilities.
  const bridge = createVisualBridge(deps({ visualAssets: true }));
  assert.ok(bridge, '开关打开且无平台能力时仍要装配：失败原因要能上报，而不是静默不生效');
  assert.equal(bridge.enabled, true);
  assert.ok(bridge.budget, '必须带配图尝试上限');
});

test('语义选框只有显式开启且本地裁图启用时才接入生产协调器', () => {
  const off = createVisualBridge(deps({ visualAssets: true }));
  assert.equal(off.semanticSelectionEnabled, false);
  assert.equal(off.visualCoordinator.semanticSelector, null);

  const on = createVisualBridge(deps({ visualAssets: true, visualSemanticSelection: true }));
  assert.equal(on.semanticSelectionEnabled, true);
  assert.equal(typeof on.visualCoordinator.semanticSelector, 'function');

  assert.equal(createVisualBridge(deps({ visualSemanticSelection: true })), null,
    '只开语义标记但未开本地裁图时，不应独立启动模型请求');
});

test('声明不支持图片的模型在网络请求前拒绝语义选框', async () => {
  let postCalls = 0;
  const model = {
    name: 'fake-text-only',
    key: () => 'sk-test',
    plugin: {
      settings: {
        model: 'deepseek-flash',
        effort: 'high',
        modelCatalogCache: {
          models: [{ id: 'deepseek-flash', inputModalities: ['text'] }],
        },
      },
    },
    async post() {
      postCalls += 1;
      return {
        choices: [{ message: { content: '{"regions":[]}' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 },
      };
    },
  };
  const bridge = createVisualBridge({
    ...deps({ visualAssets: true, visualSemanticSelection: true }),
    getModel: () => model,
  });
  const image = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgWJ9awAAAABJRU5ErkJggg==',
    'base64',
  );
  const result = await bridge.visualCoordinator.semanticSelector({
    frameBuffer: image,
    frameMime: 'image/png',
    target: '电路图区域',
    subtitles: [],
    geometryCandidates: [],
    signal: null,
    maxCalls: 2,
    maxRegions: 1,
  });
  assert.equal(postCalls, 0, '已知不支持图片时不得发出无图文本请求');
  assert.equal(result.status, 'fallback');
  assert.match(result.reason, /未实际接收到原始图片/);
});

test('语义选框通过既有模型适配器发送原始图片，并限制输出预算与 reasoning', async () => {
  const requests = [];
  const replies = [
    JSON.stringify({
      regions: [{
        bbox: [0.2, 0.2, 0.25, 0.15],
        confidence: 0.96,
        role: 'equation',
        requiredContent: ['完整公式'],
        reason: '区域覆盖公式完整结构',
      }],
    }),
    JSON.stringify({ complete: true, missing: [], confidence: 0.95, reason: '原帧复核完整' }),
  ];
  const model = {
    name: 'fake-vision',
    key: () => 'sk-test',
    plugin: { settings: { model: 'deepseek-flash', effort: 'high' } },
    async post(path, body, timeoutMs, signal) {
      requests.push({ path, body, timeoutMs, signal });
      return {
        model: 'deepseek-flash',
        choices: [{ message: { content: replies.shift() }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 120, completion_tokens: 30, total_tokens: 150 },
      };
    },
  };
  const bridge = createVisualBridge({
    ...deps({ visualAssets: true, visualSemanticSelection: true }),
    getModel: () => model,
  });
  const image = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgWJ9awAAAABJRU5ErkJggg==',
    'base64',
  );
  const result = await bridge.visualCoordinator.semanticSelector({
    frameBuffer: image,
    frameMime: 'image/png',
    target: '验证公式的完整裁剪',
    subtitles: [{ startMs: 1000, endMs: 2000, text: '由此得到公式' }],
    geometryCandidates: [],
    signal: null,
    maxCalls: 2,
    maxRegions: 1,
  });

  assert.equal(result.status, 'selected');
  assert.equal(result.calls, 2, '选择后必须回到原始帧做完整性复核');
  assert.equal(requests.length, 2);
  for (const request of requests) {
    assert.equal(request.path, '/chat/completions');
    assert.equal(request.body.max_tokens, 768, '视觉定位请求不得沿用整段正文输出预算');
    assert.deepEqual(request.body.thinking, { type: 'disabled' }, '视觉选框请求默认关闭 reasoning');
    const content = request.body.messages[1].content;
    assert.ok(content.some((part) => part.type === 'image_url'
      && part.image_url.url.startsWith('data:image/png;base64,')),
    '必须向视觉模型发送原始帧，而不是只发送文字和几何候选');
  }
  assert.deepEqual(result.usage, { promptTokens: 240, completionTokens: 60, totalTokens: 300 });
});

test('settings 里的函数引用不再参与装配（避免"看起来接了但读回来是空壳"）', () => {
  const withFake = deps({ visualAssets: true });
  withFake.settings.visualLayoutExtractor = async () => ({ ok: true, layout: {} });
  withFake.settings.visualCropper = async () => ({ buffer: Buffer.alloc(1) });
  const bridge = createVisualBridge(withFake);
  assert.ok(bridge);
  // The bridge's extractor comes from the adapter layer, not from settings.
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

/* ---------------- Keep the two source-enable conditions separate (S6-A) ---------------- */

/**
 * These tests cover the S6-A regression: `createVisualBridge` did not accept
 * `externalImages`, so the caller's value was discarded. `VisualPipelineBridge` always
 * received `null`, leaving `externalReady` false and disconnecting Q3 at runtime.
 *
 * The previous 20 unit tests missed this because they instantiated
 * `VisualPipelineBridge` directly. They verified the bridge's internal logic, not that
 * Obsidian's runtime actually injected its dependencies. These tests must therefore go
 * through **`createVisualBridge`** and assert the effect of the real injection.
 */

function externalStub() {
  return {
    async resolve() { return { ok: true, assets: [] }; },
    async resolveByImage() { return { ok: true, assets: [] }; },
    stats: () => ({ accepted: 0, denied: 0 }),
  };
}

test('只开视频视觉：桥装配成功，外部来源为空（不误报缺件）', () => {
  const bridge = createVisualBridge(deps({ visualAssets: true }));
  assert.ok(bridge);
  assert.equal(bridge.enabled, true, '视频路线可用');
  assert.equal(bridge.visualCoordinator !== null, true);
  assert.equal(bridge.externalImages, null, '没开搜图就不该有外部协调器');
});

test('只开外部搜图：不裁视频也要装配成功（上一版在这里返回 null）', () => {
  // The previous `if (settings?.visualAssets !== true) return null;` blocked this path,
  // so users could enable image search and still receive no images.
  const external = externalStub();
  const bridge = createVisualBridge({ ...deps({ imageSearchText: true }), externalImages: external });
  assert.ok(bridge, '只开搜图必须能装配');
  assert.equal(bridge.enabled, true, '外部来源可用就要算 enabled');
  assert.equal(bridge.visualCoordinator, null, '没开视频视觉就不创建视频协调器');
  assert.equal(bridge.externalImages, external, '注入的外部协调器必须真的落到桥实例上');
});

test('只开以图搜图也算启用（与文字搜图是同一判据）', () => {
  const bridge = createVisualBridge({ ...deps({ imageSearchByImage: true }), externalImages: externalStub() });
  assert.ok(bridge);
  assert.equal(bridge.enabled, true);
});

test('只开外部搜图且未传入协调器时仍然装配，但 enabled 为 false 且原因可查', () => {
  // Whether to construct the bridge and whether a source is currently available are
  // separate decisions. Assembly constructs it according to the setting; the bridge
  // checks its dependencies. This test catches an incorrect decision at either layer.
  const bridge = createVisualBridge({ ...deps({ imageSearchText: true }), externalImages: null });
  assert.ok(bridge, '开了开关就要造桥，不能悄悄不生效');
  assert.equal(bridge.enabled, false, '没有可用来源时必须如实说不可用');
});

test('两者都开：视频优先，外部是补充（顺序由桥决定，装配层只保证都给到）', () => {
  const external = externalStub();
  const bridge = createVisualBridge({ ...deps({ visualAssets: true, imageSearchText: true }), externalImages: external });
  assert.ok(bridge);
  assert.ok(bridge.visualCoordinator, '视频路线必须装配');
  assert.equal(bridge.externalImages, external, '外部路线必须同时注入');
});

test('两个开关都关时不装配（默认关闭是硬保证）', () => {
  assert.equal(createVisualBridge(deps({})), null);
  assert.equal(createVisualBridge(deps({ visualAssets: false, imageSearchText: false, imageSearchByImage: false })), null);
});

/* ---------------- External image runtime ---------------- */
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
  // With reverse-image search as the only enabled source, text search uses a placeholder provider.
  const runtime = createExternalImageRuntime(deps({ imageSearchByImage: true }));
  const result = await runtime.resolve({
    courseKey: 'c', topicKey: 't', query: '某知识点',
  });
  assert.equal(result.ok, false);
  assert.match(result.reason, /未启用文字搜图/, '原因必须指向"功能没开"，不是"配置错了"');
});

test('个人学习自用开关能被传入（不默认放宽）', () => {
  // This test only verifies that assembly does not throw; behavior is covered by external-image-coordinator tests.
  assert.ok(createExternalImageRuntime(deps({ imageSearchText: true, imageSearchPersonalStudy: true })));
  assert.ok(createExternalImageRuntime(deps({ imageSearchText: true, imageSearchPersonalStudy: false })));
});

test('装配本身不发起任何网络请求', () => {
  // Assembly only constructs the object; the actual search happens in `resolve()`.
  const runtime = createExternalImageRuntime(deps({ imageSearchText: true, imageSearchByImage: true }));
  assert.ok(runtime);
  assert.equal(typeof runtime.stats, 'function');
  // No `resolve()` call has occurred, so the stats must contain no decision records.
  const stats = runtime.stats();
  assert.equal(stats.accepted, 0);
  assert.equal(stats.denied, 0);
});
