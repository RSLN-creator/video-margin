'use strict';

/**
 * P1-C 装配层的边界测试。
 *
 * 这一层最容易出的错不是"功能不work"，而是"在没有授权的地方生效了"：
 * 默认启用、误写正式库、把 2.0 状态混进旧链路。因此测试重心在权限与隔离，
 * 而不是跑通一次生成——生成链路由 integration/p1a 覆盖。
 */

const assert = require('node:assert/strict');
const { test } = require('node:test');

const { createPipeline2, vaultAllowed, obsidianCourseTranscriptStore, courseTranscriptArchivePath, obsidianCourseSemanticTimelineStore, courseSemanticTimelinePath } = require('../adapters/obsidian-pipeline');
const { ERROR_KIND } = require('../contracts');

/** 最小 App stub：只提供装配层真正会碰到的接口。 */
function makeApp({ vaultName = 'isolated-vault', files = new Map() } = {}) {
  const adapter = {
    exists: async (p) => files.has(p) || [...files.keys()].some((k) => k.startsWith(`${p}/`)),
    read: async (p) => files.get(p) ?? '',
    write: async (p, text) => { files.set(p, text); },
    writeBinary: async (p) => { files.set(p, Buffer.alloc(0)); },
    mkdir: async (p) => { files.set(`${p}/`, null); },
  };
  return {
    vault: {
      configDir: '.obsidian',
      getName: () => vaultName,
      adapter,
      getAbstractFileByPath: (p) => (files.has(p) ? { path: p } : null),
      read: async (p) => files.get(p) ?? '',
      modify: async (p, text) => { files.set(p, text); },
      getFiles: () => [],
    },
    files,
    adapter,
  };
}

test('装配层在没有迁移标志时拒绝装配，且不说成"用户没打开开关"', () => {
  const app = makeApp();
  const settings = {};
  const result = createPipeline2({ app, settings, getModel: () => null });
  assert.equal(result.enabled, false);
  // F-06：设置页已经删掉"启用 2.0 链路"开关，所以这里不能再把原因说成
  // "设置中未开启"——那会把用户引到一个不存在的设置项上。
  assert.doesNotMatch(result.reason, /设置中未开启|未开启 2\.0/, '不得再声称用户可以在设置里开启它');
  assert.match(result.reason, /未就绪|未迁移/, '原因必须指向配置迁移，而不是用户选择');
  // 不得创建任何文件
  assert.equal(app.files.size, 0, '未启用时不得写盘');
});

test('只认真正的 true，字符串 "true" 不算开启', () => {
  const app = makeApp();
  for (const value of ['true', 1, 'yes', {}, []]) {
    const result = createPipeline2({ app, settings: { pipeline2: value }, getModel: () => null });
    assert.equal(result.enabled, false, `pipeline2=${JSON.stringify(value)} 不得被当作开启`);
  }
});

test('正式库默认拒绝：即使打开了 2.0 开关', () => {
  const app = makeApp({ vaultName: '0-Obsidian' });
  const settings = { pipeline2: true, pipeline2RealVault: '0-Obsidian' };
  const result = createPipeline2({ app, settings, getModel: () => ({ generate: async () => '' }) });
  assert.equal(result.enabled, false);
  assert.equal(result.scope, 'real');
  assert.match(result.reason, /正式库/);
  assert.equal(app.files.size, 0, '被拒绝时不得写入正式库任何文件');
});

test('正式库必须显式授权才放行', () => {
  const app = makeApp({ vaultName: '0-Obsidian' });
  const settings = { pipeline2: true, pipeline2RealVault: '0-Obsidian', pipeline2AllowRealVault: true };
  const result = createPipeline2({ app, settings, getModel: () => ({ generate: async () => '' }) });
  assert.equal(result.enabled, true);
  assert.equal(result.scope, 'real');
  result.dispose();
});

test('未标记库直接放行但状态不冒充“已确认的隔离库”', () => {
  const app = makeApp({ vaultName: 'vm-isolated-vault' });
  const settings = { pipeline2: true };
  const result = createPipeline2({ app, settings, getModel: () => ({ generate: async () => '' }) });
  assert.equal(result.enabled, true);
  assert.equal(result.scope, 'unmarked');
  assert.match(result.paths.jobStore, /^\.obsidian\/plugins\/video-margin\/pipeline2\//);
  assert.match(result.paths.semanticTimeline, /^\.obsidian\/plugins\/video-margin\/pipeline2\/course-semantic-timeline$/);
  assert.ok(result.semanticTimelineStore, '语义时间轴存储必须由生产装配层暴露给 UI');
  // 不能把任务账本写到库根或课程目录
  assert.ok(!result.paths.jobStore.startsWith('课程/'));
  result.dispose();
});

test('未填写正式库名称时按未标记库放行（不误拦测试库）', () => {
  const app = makeApp({ vaultName: 'whatever' });
  const verdict = vaultAllowed(app, {});
  assert.equal(verdict.ok, true);
  assert.equal(verdict.scope, 'unmarked');
});

test('正式库名字为空时不会被误判（避免空串匹配所有库）', () => {
  const app = makeApp({ vaultName: '' });
  const verdict = vaultAllowed(app, { pipeline2RealVault: '' });
  assert.equal(verdict.ok, true, '空名字不得让所有库都被当成正式库');
});

test('缺少 getModel 时明确报错，不静默降级', () => {
  const app = makeApp();
  assert.throws(
    () => createPipeline2({ app, settings: { pipeline2: true } }),
    /需要 getModel/,
  );
});

test('装配出的 coordinator 具备完整依赖，且能读空账本', async () => {
  const app = makeApp();
  const result = createPipeline2({ app, settings: { pipeline2: true }, getModel: () => ({ generate: async () => '' }) });
  assert.equal(result.enabled, true);
  assert.equal(typeof result.coordinator.ingest, 'function');
  assert.equal(typeof result.coordinator.process, 'function');
  assert.equal(typeof result.coordinator.resume, 'function');
  assert.equal(typeof result.coordinator.recordSemanticTimeline, 'function');
  assert.equal(typeof result.coordinator.backfillSemanticTimeline, 'function');
  assert.ok(result.semanticTimelineStore, '语义时间轴存储必须实际装配');
  assert.equal(result.coordinator.semanticTimelineStore, result.semanticTimelineStore);
  // 空账本：不存在的文件按"没有任务"处理，而不是抛错
  const jobs = await result.jobStore.all();
  assert.deepEqual(jobs, []);
  assert.deepEqual(await result.semanticTimelineStore.all({ courseId: 'vault:test.mp4' }), []);
  result.dispose();
});

test('课程档案适配器按 courseId 写入独立文件，且路径不受课程标识符影响', async () => {
  const app = makeApp();
  const store = obsidianCourseTranscriptStore(app, '.obsidian/plugins/video-margin/pipeline2');
  const batch = (courseId, sourceKey) => ({
    courseId,
    targetPath: '课程/总笔记.md',
    media: { provider: 'vault', sourceKey, videoId: null, pageId: null },
    jobId: `job:${courseId}`,
    sessionId: 'session',
    segmentId: `segment:${courseId}`,
    capturedAtMs: 1_700_000_000_000,
    subtitles: [{ startMs: 0, endMs: 1_000, text: '独立课程证据' }],
    transcripts: [],
  });

  await store.appendMany(batch('bilibili:BV1xx411c7mD', 'bilibili:BV1xx411c7mD#p1'));
  await store.appendMany(batch('../../other-course', 'vault:other.mp4'));

  const firstPath = courseTranscriptArchivePath('.obsidian/plugins/video-margin/pipeline2', 'bilibili:BV1xx411c7mD');
  const secondPath = courseTranscriptArchivePath('.obsidian/plugins/video-margin/pipeline2', '../../other-course');
  assert.notEqual(firstPath, secondPath);
  assert.match(firstPath, /course-transcripts\/[a-f0-9]{64}\.json$/);
  assert.match(secondPath, /course-transcripts\/[a-f0-9]{64}\.json$/);
  assert.equal(JSON.parse(app.files.get(firstPath)).entries.length, 1);
  assert.equal(JSON.parse(app.files.get(secondPath)).entries.length, 1);
  assert.equal((await store.all({ courseId: 'bilibili:BV1xx411c7mD' })).length, 1);
  assert.equal((await store.all({ courseId: '../../other-course' })).length, 1);
});

test('语义时间轴按 courseId 独立分片，且 UI 只能通过课程与目标笔记查询', async () => {
  const app = makeApp();
  const stateDir = '.obsidian/plugins/video-margin/pipeline2';
  const store = obsidianCourseSemanticTimelineStore(app, stateDir);
  const makeEntry = (courseId, sourceKey, id) => ({
    id,
    courseId,
    targetPath: '课程/总笔记.md',
    provider: 'bilibili',
    sourceKey,
    videoId: 'BV1xx411c7mD',
    pageId: 'p1',
    kind: 'concept',
    label: '电压增益',
    sectionPath: ['放大电路'],
    startMs: 1000,
    endMs: 2000,
    anchors: [{ evidenceRef: 'sub-001-1000', evidenceType: 'subtitle', startMs: 1000, endMs: 2000 }],
    evidenceRefs: ['sub-001-1000'],
    jobId: 'job-' + id,
    sessionId: 'session',
    segmentId: 'segment-' + id,
    recordedAtMs: 1_700_000_000_000,
  });

  await store.appendMany({
    courseId: 'bilibili:BV1xx411c7mD',
    entries: [makeEntry('bilibili:BV1xx411c7mD', 'bilibili:BV1xx411c7mD#p1', 'entry-a')],
  });
  await store.appendMany({
    courseId: '../../another-course',
    entries: [makeEntry('../../another-course', 'vault:other.mp4', 'entry-b')],
  });

  const firstPath = courseSemanticTimelinePath(stateDir, 'bilibili:BV1xx411c7mD');
  const secondPath = courseSemanticTimelinePath(stateDir, '../../another-course');
  assert.notEqual(firstPath, secondPath);
  assert.match(firstPath, /course-semantic-timeline\/[a-f0-9]{64}\.json$/);
  assert.match(secondPath, /course-semantic-timeline\/[a-f0-9]{64}\.json$/);
  assert.equal(JSON.parse(app.files.get(firstPath)).entries.length, 1);
  assert.equal(JSON.parse(app.files.get(secondPath)).entries.length, 1);
  assert.equal((await store.all({ courseId: 'bilibili:BV1xx411c7mD', targetPath: '课程/总笔记.md' })).length, 1);
  assert.equal((await store.all({ courseId: 'bilibili:BV1xx411c7mD', targetPath: '课程/其他.md' })).length, 0);
});

test('状态出口只有一条：coordinator 快照写进 StudySessionState 的 pipeline 组', async () => {
  const app = makeApp();
  const seen = [];
  const result = createPipeline2({
    app,
    settings: { pipeline2: true },
    getModel: () => ({ generate: async () => '' }),
    onState: (snap) => seen.push(snap),
  });
  assert.equal(result.enabled, true);
  // 触发一次快照
  await result.coordinator.snapshot();
  result.coordinator.emit();
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.ok(seen.length >= 1, 'onState 必须被调用');
  assert.ok(Object.hasOwn(seen[0], 'pipeline'));
  // StudySessionState 里也拿到了同一份
  const snapshot = result.state.snapshot();
  assert.equal(typeof snapshot.pipeline.pending, 'number');
  result.dispose();
});

/* ------------------------------------------------------------------ */
/* 模型适配：错误必须可归因，否则用户不知道该去改什么                   */
/* ------------------------------------------------------------------ */

/** 构造一个只暴露 ModelAdapter 关键面的假模型。 */
function fakeModel({ key = 'sk-test', post = null } = {}) {
  return {
    name: 'deepseek',
    key: () => key,
    plugin: { settings: { model: 'deepseek-flash', effort: 'none', detail: 'high' } },
    post: post || (async () => ({ choices: [{ message: { content: '正文' }, finish_reason: 'stop' }] })),
  };
}

test('没配密钥报成 AUTH，不是"请求参数被拒绝"', async () => {
  const app = makeApp();
  const result = createPipeline2({
    app,
    settings: { pipeline2: true },
    getModel: () => fakeModel({ key: '' }),
  });
  await assert.rejects(
    () => result.coordinator.model.generate({ system: 's', message: 'm', images: [], signal: null }),
    (error) => {
      // bad-request 会被判成"不可重试的失败"，auth 才是"去填密钥"。
      // 必须是契约枚举的小写值：写成 'AUTH' 会与 ERROR_KIND.AUTH 全等比较不成立。
      assert.equal(error.kind, ERROR_KIND.AUTH);
      assert.match(error.message, /未配置 API Key/);
      return true;
    },
  );
  result.dispose();
});

test('模型请求按 system/message 组包，截断标记原样传出', async () => {
  const app = makeApp();
  let captured = null;
  const result = createPipeline2({
    app,
    settings: { pipeline2: true },
    getModel: () => fakeModel({
      post: async (path, body) => {
        captured = { path, body };
        return { choices: [{ message: { content: '半段' }, finish_reason: 'length' }] };
      },
    }),
  });
  const out = await result.coordinator.model.generate({
    system: '你是助教', message: '字幕内容', images: [], signal: null,
  });
  assert.equal(captured.path, '/chat/completions');
  assert.equal(captured.body.messages[0].role, 'system');
  assert.equal(captured.body.messages[0].content, '你是助教');
  assert.equal(captured.body.messages[1].content[0].text, '字幕内容');
  // finish_reason 必须原样传出，coordinator 靠它判截断
  assert.equal(out.finishReason, 'length');
  result.dispose();
});

test('图片路径读不到时跳过该帧，不让整段失败', async () => {
  const app = makeApp();
  let images = null;
  const result = createPipeline2({
    app,
    settings: { pipeline2: true },
    getModel: () => fakeModel({
      post: async (path, body) => {
        images = body.messages[1].content.filter((c) => c.type === 'image_url');
        return { choices: [{ message: { content: '有字幕就能写' }, finish_reason: 'stop' }] };
      },
    }),
  });
  // app 里没有这个文件 → 读不到
  const out = await result.coordinator.model.generate({
    system: 's', message: 'm', images: ['Video Notes/_assets/x/missing.png'], signal: null,
  });
  assert.deepEqual(images, [], '读不到的图不得塞进请求');
  assert.equal(out.raw, '有字幕就能写', '少一张图不该让整段失败');
  result.dispose();
});

/* ------------------------------------------------------------------ */
/* 收口后只剩一条链路：未装配时采集无处可去，不能假装还能落到别处        */
/* ------------------------------------------------------------------ */

test('未装配时不产出 coordinator，避免调用方拿到半接对象', () => {
  const app = makeApp();
  const off = createPipeline2({ app, settings: { pipeline2: false }, getModel: () => fakeModel() });
  assert.equal(off.enabled, false);
  // F-06 之后 main.js 的 generate 只有一个入口（ingestIntoSegment），
  // 不再按"this.pipeline2 是否存在"分岔到旧链路。所以这里只需要保证：
  // 未装配时不得给出 coordinator，否则调用方会拿到一个半接对象去双写。
  assert.equal(off.coordinator, undefined, '未启用时不得给出 coordinator，否则会双写');
});

/* ------------------------------------------------------------------ */
/* 真实装配层：createPipeline2 造出来的桥必须真的带着两个来源            */
/* ------------------------------------------------------------------ */

/**
 * 这一组是 S6-A 的直接验收。
 *
 * 前面的 pipeline-assembly 只看 createVisualBridge 这一个函数；
 * 真正出事的地方是 createPipeline2 里那段装配代码——它把 externalImages
 * 传给了桥，而桥的签名不接。所以这里必须走**完整装配链**，
 * 然后从 coordinator 上取回桥实例检查，而不是重新 new 一个。
 */

function pipelineWith(settings) {
  const app = makeApp();
  const result = createPipeline2({
    app,
    settings: { pipeline2: true, ...settings },
    getModel: () => fakeModel(),
  });
  assert.equal(result.enabled, true, `装配必须成功（settings=${JSON.stringify(settings)}）`);
  return { result, app };
}

test('只开视频视觉：coordinator 上的视觉桥存在且走视频路线', () => {
  const { result } = pipelineWith({ visualAssets: true });
  const bridge = result.coordinator.visualBridge;
  assert.ok(bridge, '装配层必须把桥挂到 coordinator 上');
  assert.ok(bridge.visualCoordinator, '视频协调器必须被创建');
  assert.equal(bridge.externalImages, null, '未开搜图时外部来源为空');
  assert.equal(bridge.enabled, true);
  result.dispose();
});

test('只开联网搜图：桥必须真的拿到外部协调器（S6-A 断点）', () => {
  // 上一版：调用方传了 externalImages，但 createVisualBridge 的签名没接，
  // 于是 bridge.externalImages 恒为 null，Q3 在运行时完全不通。
  const { result } = pipelineWith({ imageSearchText: true });
  const bridge = result.coordinator.visualBridge;
  assert.ok(bridge, '只开搜图也必须造出桥，否则开关打开却没有效果');
  assert.ok(bridge.externalImages, '外部协调器必须真的注入到桥实例上');
  assert.equal(typeof bridge.externalImages.resolve, 'function');
  assert.equal(bridge.enabled, true, '只有外部来源时也必须算可用');
  assert.equal(bridge.visualCoordinator, null, '没开视频视觉就不创建视频协调器');
  result.dispose();
});

test('两者都开：视频与外部两个来源同时到位', () => {
  const { result } = pipelineWith({ visualAssets: true, imageSearchText: true });
  const bridge = result.coordinator.visualBridge;
  assert.ok(bridge.visualCoordinator, '视频路线在位');
  assert.ok(bridge.externalImages, '外部路线在位');
  result.dispose();
});

test('两个开关都关：不造桥，提交路径行为与未引入视觉时一致', () => {
  const { result } = pipelineWith({});
  assert.equal(result.coordinator.visualBridge ?? null, null);
  result.dispose();
});

test('装配出的 coordinator 带有必需的安全过滤器（S6-C）', () => {
  // 过滤器是必需依赖：装配层漏传会在 createPipeline2 里直接抛，
  // 而不是等到提交路径静默放行一次。
  const { result } = pipelineWith({});
  assert.equal(typeof result.coordinator.embedSanitizer.sanitizeEmbeds, 'function');
  assert.equal(typeof result.coordinator.embedSanitizer.stripEmbeds, 'function');
  result.dispose();
});

test('互斥：同一段在 2.0 里重复投递只产生一个任务（旧链路不会被触发）', async () => {
  const app = makeApp();
  const result = createPipeline2({
    app,
    settings: { pipeline2: true },
    getModel: () => fakeModel(),
  });
  const input = {
    jobId: 'job:seg:vault:a.mp4:0-1000',
    courseId: 'vault:a.mp4',
    sessionId: 's',
    segmentId: 'seg:vault:a.mp4:0-1000',
    media: { provider: 'vault', sourceKey: 'vault:a.mp4', videoId: null, pageId: null, durationMs: 30000 },
    targetPath: '课程/x.md',
    range: { startMs: 0, endMs: 1000 },
    samples: [],
    subtitles: [{ id: 'sub-001-0', startMs: 0, endMs: 1000, text: '证据' }],
    nowMs: 0,
  };
  const a = await result.coordinator.ingest(input);
  const b = await result.coordinator.ingest(input);
  assert.equal(b.deduplicated, true);
  assert.equal(b.job.jobId, a.job.jobId);
  assert.equal((await result.jobStore.all()).length, 1, '只能有一个任务');
  result.dispose();
});
