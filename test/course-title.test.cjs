'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const {
  MediaAdapter,
  decodeHtmlEntities,
  normalizeDisplayTitle,
  resolveBvTitles,
  resolveCheeseTitles,
} = require('../adapters/obsidian-media');
const { toSegment, mediaFromBinding } = require('../adapters/capture-bridge');
const { loadSettingTab } = require('./helpers/settings-sandbox.cjs');

const BV = 'BV1xx411c7mD';
const view = { containerEl: { querySelector: () => null } };

test('标题清洗会还原 HTML 实体、去掉零宽字符与站点后缀', () => {
  assert.equal(decodeHtmlEntities('A &amp; B &#x4e2d; &#25991;'), 'A & B 中 文');
  assert.equal(normalizeDisplayTitle(' 线代 &amp; 概统\u200b｜哔哩哔哩_bilibili  '), '线代 & 概统');
  assert.equal(normalizeDisplayTitle('标题 - bilibili'), '标题');
});

test('B 站视频标题解析：合集用系列名，多 P 笔记用分 P 名，单 P 用视频名', () => {
  const data = {
    title: '【合集】线性代数速成',
    pages: [
      { page: 1, part: '第1讲 行列式', cid: 101 },
      { page: 2, part: '第2讲 矩阵', cid: 102 },
    ],
    ugc_season: { title: '大学数学期末速成 &amp; 提分', ep_count: 2 },
  };
  const multi = resolveBvTitles(data, 2);
  assert.equal(multi.courseTitle, '大学数学期末速成 & 提分');
  assert.equal(multi.noteTitle, '第2讲 矩阵');

  const noSeason = resolveBvTitles({ title: '模电 5 小时速成', pages: data.pages }, 1);
  assert.equal(noSeason.courseTitle, '模电 5 小时速成');
  assert.equal(noSeason.noteTitle, '第1讲 行列式');

  const single = resolveBvTitles({ title: '单集课程', pages: [{ page: 1, part: '单集课程', cid: 1 }] }, 1);
  assert.equal(single.courseTitle, '单集课程');
  assert.equal(single.noteTitle, '单集课程');
});

test('付费课程标题解析：课程名用整季标题，笔记名用当前集标题', () => {
  const result = resolveCheeseTitles(
    { title: '模拟电子技术基础 &amp; 实验' },
    { title: '09 场效应管及其基本放大电路\u200b' },
  );
  assert.equal(result.courseTitle, '模拟电子技术基础 & 实验');
  assert.equal(result.noteTitle, '09 场效应管及其基本放大电路');
  assert.equal(resolveCheeseTitles(null, { title: '只拿到集标题' }).courseTitle, '只拿到集标题');
});

test('noteTitleFor 按分 P 缓存，切换分 P 必须得到各自标题', async () => {
  const adapter = new MediaAdapter({ capture: { webContentsFor: () => null } });
  let fetches = 0;
  adapter.biliParams = async (_view, meta) => {
    fetches += 1;
    const part = Number(new URL(meta.video).searchParams.get('p')) || 1;
    return {
      title: '课程总标题',
      partTitle: part === 1 ? '第一讲 极限' : '第二讲 导数',
      noteTitle: part === 1 ? '第一讲 极限' : '第二讲 导数',
      courseTitle: '高等数学',
    };
  };
  const p1 = { video: `https://www.bilibili.com/video/${BV}/?p=1`, title: '页面旧标题' };
  const p2 = { video: `https://www.bilibili.com/video/${BV}/?p=2`, title: '页面旧标题' };

  assert.equal(await adapter.noteTitleFor(view, p1), '第一讲 极限');
  assert.equal(await adapter.noteTitleFor(view, p2), '第二讲 导数', '同一 BV 的不同分 P 不能共用标题缓存');
  assert.equal(await adapter.noteTitleFor(view, p1), '第一讲 极限');
  assert.equal(fetches, 2, '同分 P 第二次应命中缓存');
});

test('courseTitleFor 取合集/整季名；接口失败时返回兜底但不污染缓存', async () => {
  const adapter = new MediaAdapter({ capture: { webContentsFor: () => null } });
  let calls = 0;
  adapter.biliParams = async () => {
    calls += 1;
    if (calls === 1) throw new Error('temporary');
    return { courseTitle: '概率论与数理统计', title: '视频标题', partTitle: '第一讲' };
  };
  const meta = { video: `https://www.bilibili.com/video/${BV}/?p=1`, title: '页面回退标题' };

  assert.equal(await adapter.courseTitleFor(view, meta), '页面回退标题');
  assert.equal(await adapter.courseTitleFor(view, meta), '概率论与数理统计');
  assert.equal(await adapter.courseTitleFor(view, meta), '概率论与数理统计');
  assert.equal(calls, 2, '成功结果才进入缓存');
});

test('cheese 课程名走整季标题且同样不缓存失败回退', async () => {
  const adapter = new MediaAdapter({ capture: { webContentsFor: () => null } });
  let calls = 0;
  adapter.cheeseParams = async () => {
    calls += 1;
    if (calls === 1) return null;
    return { courseTitle: '信号与系统', cheese: { seasonTitle: '信号与系统', title: '第2讲' } };
  };
  const meta = { video: 'https://www.bilibili.com/cheese/play/ep1658773', title: '页面标题' };
  assert.equal(await adapter.courseTitleFor(view, meta), '页面标题');
  assert.equal(await adapter.courseTitleFor(view, meta), '信号与系统');
  assert.equal(calls, 2);
});

test('绑定阶段解析出的 API 标题和课程名必须保留在实时 binding 上', async () => {
  const { PluginClass } = loadSettingTab();
  const key = 'bilibili:BV1xx411c7mD#p2';
  const initial = { video: `https://www.bilibili.com/video/${BV}/?p=2`, title: '旧页面标题' };
  let passedMeta = null;
  const plugin = Object.create(PluginClass.prototype);
  Object.assign(plugin, {
    settings: { useSubtitles: false },
    primeCourseOutline: () => null,
    media: {
      meta: () => initial,
      noteTitleFor: async () => '第二讲 导数',
      courseTitleFor: async () => '高等数学',
      noteFileFor: async (_view, options) => { passedMeta = options.meta; return { path: 'Video Notes/高等数学/第二讲 导数.md' }; },
      identity: () => key,
      videoMeta: async () => null,
      cues: async () => [],
    },
  });
  const binding = await plugin.bindSource({ containerEl: {} }, { key, meta: initial }, true);
  await binding.subtitles;
  assert.equal(binding.meta.title, '第二讲 导数');
  assert.equal(binding.meta.courseTitle, '高等数学');
  assert.equal(passedMeta.courseTitle, '高等数学');
  assert.equal(passedMeta.title, '第二讲 导数');
});

test('网页媒体保留真实 provider，任务数据带课程名与集标题给生成链路', async () => {
  const binding = {
    key: 'youtube.com/watch?v=abc',
    meta: { title: 'Lecture 3', courseTitle: 'Signals and Systems', video: 'https://youtube.com/watch?v=abc' },
    file: { path: 'Video Notes/Signals/Lecture 3.md' },
    sessionId: 'sess-1', cues: [],
  };
  const fp = mediaFromBinding(binding, { durationMs: 1000 });
  assert.equal(fp.provider, 'web');
  assert.equal(fp.title, 'Lecture 3');
  assert.equal(fp.courseTitle, 'Signals and Systems');

  const segment = await toSegment({ binding, from: 0, to: 15, page: {}, audio: null });
  assert.equal(segment.courseId, binding.key);
  assert.equal(segment.media.provider, 'web');
  assert.equal(segment.media.title, 'Lecture 3');
  assert.equal(segment.media.courseTitle, 'Signals and Systems');
});

test('旧笔记的整季链接不会在切换到下一集后把新一集吸进旧笔记', async () => {
  const { PluginClass } = loadSettingTab();
  const wrong = { path: 'Video Notes/{{course}}/功率放大电路(输出级).md', extension: 'md' };
  const frames = new Map([[
    wrong,
    { frontmatter: {
      video: 'https://www.bilibili.com/cheese/play/ss136679049?csource=common_myclass_purchasedlecture_null',
      'video-margin-source': 'bilibili:cheese:ep1658777',
      'video-margin-note': 'bilibili:cheese:ep1658777',
    } },
  ]]);
  const created = [];
  const folders = [];
  const saved = [];
  const plugin = {
    app: {
      vault: {
        getMarkdownFiles: () => [wrong],
        getFileByPath: (p) => (p === wrong.path ? wrong : null),
        getAbstractFileByPath: (p) => (p === wrong.path ? wrong : null),
        getFolderByPath: () => null,
        createFolder: async (p) => { folders.push(p); },
        create: async (p, body) => { const file = { path: p, extension: 'md', body }; created.push(file); return file; },
      },
      metadataCache: { getFileCache: (file) => frames.get(file) || null },
    },
    settings: {
      noteFolder: 'Video Notes/{{course}}', noteNameTemplate: '', noteGrouping: 'per-part',
      noteBindings: { 'bilibili:cheese:ep1658778': wrong.path }, autoCreateNotes: true,
    },
    saveData: async (settings) => { saved.push(JSON.parse(JSON.stringify(settings))); },
  };
  const media = new MediaAdapter(plugin);
  // Simulate the live cache holding the episode currently being played.
  media.cheeseEpisodeBySeason = new Map([['bilibili:cheese:ss136679049', 1658778]]);
  const meta = {
    video: 'https://www.bilibili.com/cheese/play/ep1658778?csource=common_myclass_purchasedlecture_null',
    title: '反馈', courseTitle: '模电',
  };
  const file = await media.noteFileFor(null, { choose: true, meta });

  assert.equal(file.path, 'Video Notes/模电/反馈.md');
  assert.notEqual(file.path, wrong.path);
  assert.equal(created.length, 1);
  assert.deepEqual(folders, ['Video Notes', 'Video Notes/模电']);
  assert.match(file.body, /video-margin-note: "bilibili:cheese:ep1658778"/);
  assert.match(file.body, /video: "https:\/\/www\.bilibili\.com\/cheese\/play\/ep1658778"/);
  assert.equal(saved.at(-1).noteBindings['bilibili:cheese:ep1658778'], file.path);

  const pluginHost = Object.create(PluginClass.prototype);
  Object.assign(pluginHost, { app: plugin.app, settings: plugin.settings, media });
  assert.equal(
    PluginClass.prototype.needsNoteChoice.call(pluginHost, null, meta),
    false,
    '前一集的整季链接笔记不能被当成当前集的候选，自动新建不需要弹选择器',
  );
});

test('B 站字幕正文接口瞬断时会重取 player/v2 并拿到完整字幕', async () => {
  const adapter = new MediaAdapter({ capture: { webContentsFor: () => null } });
  adapter.biliParams = async () => ({
    aid: 123, bvid: '', cid: 456,
    cheese: { purchase: 'purchased', guessed: false, title: '反馈放大电路', seasonTitle: '模拟电子技术基础', duration: 100 },
  });
  adapter.videoDurationSeconds = async () => 100;
  let bodyCalls = 0;
  adapter.fetchJson = async (_wc, url) => {
    if (url.includes('/x/player/v2')) {
      return { code: 0, data: { subtitle: { subtitles: [{ lan: 'zh-CN', subtitle_url: 'https://aisubtitle.hdslb.com/bfs/ai_subtitle/prod/feedback.json' }] } } };
    }
    if (url.includes('feedback.json')) {
      bodyCalls += 1;
      if (bodyCalls === 1) return null;
      return { body: [
        { from: 0, to: 30, content: '负反馈放大电路的反馈信号削弱净输入' },
        { from: 30, to: 60, content: '瞬时极性法判断反馈极性' },
        { from: 60, to: 95, content: '反馈网络由电阻电容组成' },
      ] };
    }
    throw new Error(`unexpected ${url}`);
  };
  const result = await adapter.biliSubtitle(null, { video: 'https://www.bilibili.com/cheese/play/ep1658778', title: '反馈放大电路' });
  assert.equal(bodyCalls, 2);
  assert.equal(result.length, 3);
  assert.equal(result.status || 'available', 'available');
});
