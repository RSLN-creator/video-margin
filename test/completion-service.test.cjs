'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { JOB_STATUS, WATCH_STATUS, NOTE_STATUS } = require('../contracts');
const {
  evaluateFileCompletion,
  jobsForTarget,
  completionBlockedReason,
} = require('../application/completion-service');
const { reviewDueFrom, localDateString } = require('../domain/completion-policy');

const TARGET = '课程/电磁场.md';
const timeline = (overrides = {}) => ({
  durationMs: 600_000,
  watched: [{ startMs: 0, endMs: 580_000 }],
  naturallyEnded: true,
  ...overrides,
});
const job = (status, targetPath = TARGET) => ({ jobId: `${status}-${Math.random()}`, status, targetPath });

test('one-pass target job counts equal the filter-based reference', () => {
  const statuses = [JOB_STATUS.QUEUED, JOB_STATUS.BLOCKED, JOB_STATUS.FAILED, JOB_STATUS.COMMITTED, JOB_STATUS.CANCELLED, 'FUTURE_STATUS'];
  const targets = [TARGET, '课程/另一门课.md'];
  const terminal = [JOB_STATUS.COMMITTED, JOB_STATUS.FAILED, JOB_STATUS.CANCELLED];
  const reference = (jobs) => {
    const scoped = jobsForTarget(jobs, TARGET);
    return {
      total: scoped.length,
      pending: scoped.filter((item) => !terminal.includes(item.status)).length,
      failed: scoped.filter((item) => item.status === JOB_STATUS.FAILED).length,
      committed: scoped.filter((item) => item.status === JOB_STATUS.COMMITTED).length,
      cancelled: scoped.filter((item) => item.status === JOB_STATUS.CANCELLED).length,
      blocked: scoped.filter((item) => item.status === JOB_STATUS.BLOCKED).length,
    };
  };
  for (let sample = 0; sample < statuses.length ** 4; sample += 1) {
    let value = sample;
    const jobs = [];
    for (let index = 0; index < 4; index += 1) {
      const status = statuses[value % statuses.length];
      value = Math.floor(value / statuses.length);
      jobs.push({ status, targetPath: targets[(sample >> index) & 1] });
    }
    const result = evaluateFileCompletion({ targetPath: TARGET, jobs, timeline: null });
    assert.deepEqual(result.jobs, reference(jobs), 'sample ' + sample);
  }
});
test('自然播完 + 覆盖率达门槛 + 任务全部提交 → 课程完成', () => {
  const result = evaluateFileCompletion({
    targetPath: TARGET,
    timeline: timeline(),
    jobs: [job(JOB_STATUS.COMMITTED), job(JOB_STATUS.COMMITTED)],
  });
  assert.equal(result.watchStatus, WATCH_STATUS.COMPLETE);
  assert.equal(result.noteStatus, NOTE_STATUS.COMPLETE);
  assert.equal(result.courseCompleted, true);
  assert.equal(result.coveragePercent, 96.67);
  assert.equal(result.jobs.committed, 2);
});

test('85% 是规格门槛：86% 自然结束完成，84% 不完成', () => {
  const at86 = evaluateFileCompletion({
    targetPath: TARGET,
    timeline: timeline({ durationMs: 100_000, watched: [{ startMs: 0, endMs: 86_000 }] }),
    jobs: [job(JOB_STATUS.COMMITTED)],
  });
  assert.equal(at86.coveragePercent, 86);
  assert.equal(at86.courseCompleted, true);
  const at84 = evaluateFileCompletion({
    targetPath: TARGET,
    timeline: timeline({ durationMs: 100_000, watched: [{ startMs: 0, endMs: 84_000 }] }),
    jobs: [job(JOB_STATUS.COMMITTED)],
  });
  assert.equal(at84.courseCompleted, false);
  assert.match(completionBlockedReason(at84), /覆盖率/);
});

test('拖到结尾但非自然结束不算完成；手动确认只放宽这一条', () => {
  const seeked = evaluateFileCompletion({
    targetPath: TARGET,
    timeline: timeline({ naturallyEnded: false }),
    jobs: [job(JOB_STATUS.COMMITTED)],
  });
  assert.equal(seeked.watchStatus, WATCH_STATUS.MAIN_CONTENT);
  assert.equal(seeked.courseCompleted, false);
  assert.match(completionBlockedReason(seeked), /没有自然播完/);

  const manual = evaluateFileCompletion({
    targetPath: TARGET,
    timeline: timeline({ naturallyEnded: false }),
    jobs: [job(JOB_STATUS.COMMITTED)],
    manual: true,
  });
  assert.equal(manual.courseCompleted, true);
  assert.equal(manual.manual, true);
  assert.equal(manual.watchStatus, WATCH_STATUS.MAIN_CONTENT, '手动确认不得伪造观看状态');
});

test('pending / blocked / failed / cancelled 都会阻止完成', () => {
  for (const status of [JOB_STATUS.QUEUED, JOB_STATUS.BLOCKED, JOB_STATUS.FAILED, JOB_STATUS.CANCELLED]) {
    const result = evaluateFileCompletion({
      targetPath: TARGET,
      timeline: timeline(),
      jobs: [job(JOB_STATUS.COMMITTED), job(status)],
    });
    assert.equal(result.courseCompleted, false, `${status} 不应完成`);
    if (status === JOB_STATUS.FAILED) assert.equal(result.noteStatus, NOTE_STATUS.FAILED);
    else assert.equal(result.noteStatus, NOTE_STATUS.PENDING);
    if (status === JOB_STATUS.BLOCKED) {
      assert.equal(result.jobs.blocked, 1);
      assert.match(completionBlockedReason(result), /人工处理/);
    }
  }
  const allCancelled = evaluateFileCompletion({
    targetPath: TARGET,
    timeline: timeline(),
    jobs: [job(JOB_STATUS.CANCELLED)],
  });
  assert.equal(allCancelled.noteStatus, NOTE_STATUS.PENDING);
  assert.match(completionBlockedReason(allCancelled), /取消/);
});

test('只统计目标笔记相同的任务，别的课程 pending 不阻塞本课', () => {
  const jobs = [
    job(JOB_STATUS.COMMITTED),
    job(JOB_STATUS.QUEUED, '课程/另一门课.md'),
  ];
  assert.equal(jobsForTarget(jobs, TARGET).length, 1);
  const result = evaluateFileCompletion({ targetPath: TARGET, timeline: timeline(), jobs });
  assert.equal(result.courseCompleted, true);
  assert.equal(result.jobs.total, 1);
});

test('没有任务或没有视频时长时不谎称完成', () => {
  const noJobs = evaluateFileCompletion({ targetPath: TARGET, timeline: timeline(), jobs: [] });
  assert.equal(noJobs.courseCompleted, false);
  assert.match(completionBlockedReason(noJobs), /没有已记录|没有任何/);

  const noDuration = evaluateFileCompletion({
    targetPath: TARGET,
    timeline: { durationMs: 0, watched: [], naturallyEnded: true },
    jobs: [job(JOB_STATUS.COMMITTED)],
  });
  assert.equal(noDuration.watchStatus, WATCH_STATUS.UNKNOWN);
  assert.equal(noDuration.courseCompleted, false);
});

test('自然结束后自动写完成状态', async () => {
  const { loadSettingTab } = require('./helpers/settings-sandbox.cjs');
  const { PluginClass } = loadSettingTab();
  let frontmatter = null;
  const file = { path: TARGET, extension: 'md' };
  const follow = { binding: { file }, completionSnapshot: () => timeline() };
  const plugin = Object.create(PluginClass.prototype);
  Object.assign(plugin, {
    unloading: false,
    settings: { courseAssetRetention: 'cleanup' },
    followers: new Set([follow]),
    pipeline2: { jobStore: { all: async () => [job(JOB_STATUS.COMMITTED)] } },
    app: {
      fileManager: {
        processFrontMatter: async (_file, fn) => {
          frontmatter = { tags: [] };
          fn(frontmatter);
        },
      },
    },
    sync: () => {},
    short: (error) => String(error?.message || error),
  });
  await plugin.handleFollowEnded(follow, timeline());
  assert.ok(frontmatter, '自然结束且任务已提交时必须写 frontmatter');
  assert.equal(frontmatter.course_status, 'completed');
  assert.equal(frontmatter.watch_coverage, 96.67);
});

test('自然播完后自动把全课总结写入笔记顶部，保留已有随堂笔记', async () => {
  const { loadSettingTab } = require('./helpers/settings-sandbox.cjs');
  const { PluginClass } = loadSettingTab();
  let frontmatter = null;
  const original = '---\nvideo: https://www.bilibili.com/cheese/play/ep1658778\nvideo-margin-note: "bilibili:cheese:ep1658778"\n---\n\n## 随堂笔记\n\n已有的推导与例题笔记。\n';
  let content = original;
  let seen = null;
  const file = { path: TARGET, extension: 'md', basename: '反馈' };
  const follow = {
    binding: { file, key: 'bilibili:cheese:ep1658778', meta: { title: '反馈' }, cues: [{ startMs: 0, text: '反馈' }] },
    completionSnapshot: () => timeline(),
  };
  const plugin = Object.create(PluginClass.prototype);
  Object.assign(plugin, {
    unloading: false,
    settings: { courseAssetRetention: 'cleanup' },
    followers: new Set([follow]),
    pipeline2: {
      jobStore: { all: async () => [job(JOB_STATUS.COMMITTED)] },
      coordinator: {
        outlineCache: new Map([['bilibili:cheese:ep1658778', '- **反馈的判断**']]),
        synthesizeCourseSummary: async (args) => {
          seen = args;
          return {
            ok: true, attempts: 1, promptVersion: 'course-summary/1',
            markdown: `### 反馈的概念\n\n${'反馈信号削弱净输入时为负反馈。'.repeat(12)}`,
          };
        },
      },
    },
    app: {
      fileManager: { processFrontMatter: async (_file, fn) => { frontmatter = {}; fn(frontmatter); } },
    },
    readNote: async () => content,
    backupNote: async () => {},
    updateNote: async (_file, _raw, next) => { content = next; },
    noteLedger: {
      commit: async (_path, read, write, prepare) => {
        const raw = await read();
        const operation = prepare(raw);
        if (!operation) return false;
        await write(raw, operation.text);
        return true;
      },
    },
    sync: () => {},
    short: (error) => String(error?.message || error),
  });
  await plugin.handleFollowEnded(follow, timeline());
  assert.ok(frontmatter, '完成属性仍应写入');
  assert.equal(frontmatter.course_status, 'completed');
  assert.ok(seen, '自然结束必须触发全课总结');
  assert.equal(seen.courseId, 'bilibili:cheese:ep1658778');
  assert.match(seen.outline, /反馈的判断/);
  assert.ok(content.indexOf('## 全课总结') < content.indexOf('## 随堂笔记'));
  assert.match(content, /### 反馈的概念/);
  assert.match(content, /已有的推导与例题笔记/);
  assert.equal(plugin.lastCourseSummary.ok, true);
});

test('播完时部分分段被费用上限阻塞，仍会用完整字幕生成全课总结且不谎报完成', async () => {
  const { loadSettingTab } = require('./helpers/settings-sandbox.cjs');
  const { PluginClass } = loadSettingTab();
  let frontmatter = null;
  let content = '---\nvideo-margin-note: "bilibili:cheese:ep1658778"\n---\n\n## 随堂笔记\n\n已写入的前半段。\n';
  let summaryCalled = 0;
  const file = { path: TARGET, extension: 'md', basename: '反馈' };
  const follow = {
    binding: { file, key: 'bilibili:cheese:ep1658778', meta: { title: '反馈' }, cues: [] },
    completionSnapshot: () => timeline(),
  };
  const plugin = Object.create(PluginClass.prototype);
  Object.assign(plugin, {
    unloading: false,
    settings: {},
    followers: new Set([follow]),
    pipeline2: {
      jobStore: { all: async () => [job(JOB_STATUS.COMMITTED), job(JOB_STATUS.BLOCKED)] },
      coordinator: {
        outlineCache: new Map(),
        outlinePersistence: { load: async () => ({ text: '- **反馈**' }) },
        synthesizeCourseSummary: async () => {
          summaryCalled += 1;
          return { ok: true, attempts: 1, markdown: `### 全课核心\n\n${'反馈与瞬时极性法的核心结论。'.repeat(12)}` };
        },
      },
    },
    app: {
      fileManager: { processFrontMatter: async (_file, fn) => { frontmatter = {}; fn(frontmatter); } },
    },
    readNote: async () => content,
    backupNote: async () => {},
    updateNote: async (_file, _raw, next) => { content = next; },
    noteLedger: {
      commit: async (_path, read, write, prepare) => {
        const raw = await read();
        const operation = prepare(raw);
        if (!operation) return false;
        await write(raw, operation.text);
        return true;
      },
    },
    sync: () => {},
    short: (error) => String(error?.message || error),
  });
  await plugin.handleFollowEnded(follow, timeline());
  assert.equal(summaryCalled, 1);
  assert.equal(frontmatter, null, '存在 blocked 分段时不得把课程写成 completed');
  assert.match(content, /## 全课总结/);
  assert.match(content, /### 全课核心/);
  assert.equal(plugin.lastCourseSummary.ok, true);
});

test('精简重写按钮流程：先写全篇重写与配图，再清理未引用附件', async () => {
  const { loadSettingTab } = require('./helpers/settings-sandbox.cjs');
  const { PluginClass } = loadSettingTab();
  const raw = '---\nvideo-margin-note: "bilibili:cheese:ep1658778"\n---\n\n## 随堂笔记\n\n旧的重复草稿。\n';
  let content = raw;
  const order = [];
  const file = { path: TARGET, extension: 'md', basename: '反馈' };
  const plugin = Object.create(PluginClass.prototype);
  Object.assign(plugin, {
    unloading: false,
    settings: {},
    app: { workspace: { getActiveFile: () => file } },
    pipeline2: {
      jobStore: { all: async () => [{ targetPath: TARGET, courseAssetKey: 'c' }] },
      coordinator: {
        outlineCache: new Map([['bilibili:cheese:ep1658778', '- **反馈**']]),
        synthesizeCourseRewrite: async (args) => {
          assert.equal(args.courseId, 'bilibili:cheese:ep1658778');
          assert.equal(args.rows.length, 0, '字幕由 coordinator 从完整归档读取');
          order.push('rewrite');
          return { ok: true, attempts: 1, promptVersion: 'course-rewrite/1', markdown: `### 反馈的定义\n\n${'反馈量削弱净输入时为负反馈。'.repeat(8)}\n\n### 例题一\n\n{{figure:1}}\n\n${'反馈系数由反馈网络决定。'.repeat(8)}` };
        },
      },
    },
    readNote: async () => content,
    backupNote: async () => { order.push('backup'); },
    updateNote: async (_file, _before, next) => { order.push('write'); content = next; },
    noteLedger: {
      commit: async (_path, read, write, prepare) => {
        const latest = await read();
        const operation = prepare(latest);
        if (!operation) return false;
        await write(latest, operation.text);
        return true;
      },
    },
    collectRewriteFigures: async () => [{ index: 1, path: 'Video Notes/_assets/c/full-slide.png', caption: '例题一完整电路图' }],
    cleanupCourseAttachmentsAfterRewrite: async (_file, markdown) => { order.push('cleanup'); assert.match(markdown, /full-slide\.png/); return { removed: ['old-frame.jpg'], failed: [] }; },
    short: (error) => String(error?.message || error),
  });
  const result = await plugin.rewriteCourseNote(file);
  assert.equal(result.ok, true);
  assert.deepEqual(order, ['rewrite', 'backup', 'write', 'cleanup'], '顺序必须是全篇重写写入后再清理附件');
  assert.match(content, /^---\nvideo-margin-note:/);
  assert.match(content, /## 全课总结/);
  assert.match(content, /!\[\[Video Notes\/_assets\/c\/full-slide\.png\]\]/);
  assert.match(content, /例题一完整电路图/);
  assert.doesNotMatch(content, /旧草稿/);
  assert.equal(plugin.lastCourseRewrite.ok, true);
  assert.equal(plugin.lastCourseRewrite.removed, 1);
});

test('frontmatter 写入保留用户属性，并补完成状态/下次复习/已完成标签', async () => {
  const { loadSettingTab } = require('./helpers/settings-sandbox.cjs');
  const { PluginClass } = loadSettingTab();
  let frontmatter = null;
  const plugin = Object.create(PluginClass.prototype);
  plugin.app = {
    fileManager: {
      processFrontMatter: async (_file, fn) => {
        frontmatter = {
          tags: ['课程'], custom: 'keep-me',
          completed_at: '2026-01-01', review_due: '2026-01-02', review_plan: 'custom-plan',
        };
        fn(frontmatter);
      },
    },
  };
  await plugin.writeCourseFrontmatter({ path: TARGET }, {
    courseCompleted: true,
    watchStatus: WATCH_STATUS.COMPLETE,
    coveragePercent: 96.67,
    noteStatus: NOTE_STATUS.COMPLETE,
    learningStatus: 'not-reviewed',
  });
  assert.equal(frontmatter.course_status, 'completed');
  assert.equal(frontmatter.watch_coverage, 96.67);
  assert.equal(frontmatter.custom, 'keep-me');
  assert.equal(frontmatter.completed_at, '2026-01-01', '首次完成日不能被重复执行覆盖');
  assert.equal(frontmatter.review_due, '2026-01-02', '下次复习不能被重复执行覆盖');
  assert.equal(frontmatter.review_plan, 'custom-plan', '用户/流程改过的复习计划必须保留');
  assert.ok(frontmatter.tags.includes('课程'));
  assert.ok(frontmatter.tags.includes('已完成'));
  assert.match(frontmatter.review_due, /^\d{4}-\d{2}-\d{2}$/);
});

test('started_at 用首个真实播放采样日期，不用完成日', async () => {
  const { loadSettingTab } = require('./helpers/settings-sandbox.cjs');
  const { PluginClass } = loadSettingTab();
  let frontmatter = null;
  const plugin = Object.create(PluginClass.prototype);
  plugin.app = {
    fileManager: {
      processFrontMatter: async (_file, fn) => {
        frontmatter = { tags: [] };
        fn(frontmatter);
      },
    },
  };
  const startedAtMs = new Date(2026, 11, 1, 12, 0, 0).getTime();
  await plugin.writeCourseFrontmatter({ path: TARGET }, {
    courseCompleted: true,
    watchStatus: WATCH_STATUS.COMPLETE,
    coveragePercent: 96,
    noteStatus: NOTE_STATUS.COMPLETE,
    learningStatus: 'not-reviewed',
    startedAtMs,
  });
  assert.equal(frontmatter.started_at, '2026-12-01');
  assert.notEqual(frontmatter.started_at, frontmatter.completed_at, '跨日学习时开始日不能等于完成日');
});

// Regression: fixed 24-hour arithmetic must not shift local review dates across DST.
test('reviewDueFrom 按本地日历日递增，跨夏令时不错一天', { skip: process.platform === 'win32' ? false : false }, () => {
  // Use `Intl` to verify that the process timezone actually changes; otherwise fall back to calendar-consistency checks.
  const probe = new Date(2026, 0, 1).getTimezoneOffset();
  const probeSummer = new Date(2026, 6, 1).getTimezoneOffset();
  const hasDst = probe !== probeSummer;

  assert.equal(reviewDueFrom(new Date(2026, 5, 10, 9, 0).getTime(), 0), '2026-06-10', 'days=0 是当天');
  assert.equal(reviewDueFrom(new Date(2026, 5, 10, 9, 0).getTime(), 1), '2026-06-11', '次日按日历日');
  // Month-end and year-end rollover must use `Date#setDate()`, not manual month arithmetic.
  assert.equal(reviewDueFrom(new Date(2026, 11, 31, 23, 30).getTime(), 1), '2027-01-01', '跨年进位');
  assert.equal(reviewDueFrom(new Date(2026, 1, 28, 23, 30).getTime(), 1), '2026-03-01', '非闰年 2 月进位');

  if (!hasDst) return;
  // Spring transition day (starting at 23:30): the previous implementation returned 03-09.
  assert.equal(reviewDueFrom(new Date(2026, 2, 7, 23, 30).getTime(), 1), '2026-03-08', '春季 DST 边界只前进一个日历日');
  // Fall transition day (starting at 00:30): the previous implementation returned 11-01.
  assert.equal(reviewDueFrom(new Date(2026, 10, 1, 0, 30).getTime(), 1), '2026-11-02', '秋季 DST 边界只前进一个日历日');
  // The 1/3/7/14-day schedule must remain correct across the same calendar boundary.
  assert.deepEqual(
    [1, 3, 7, 14].map((d) => reviewDueFrom(new Date(2026, 2, 7, 23, 30).getTime(), d)),
    ['2026-03-08', '2026-03-10', '2026-03-14', '2026-03-21'],
    '复习计划阶梯跨 DST 不错位',
  );
});

test('localDateString 与 reviewDueFrom 对非法输入不产出 NaN 日期', () => {
  assert.match(localDateString(Number.NaN), /^\d{4}-\d{2}-\d{2}$/);
  assert.match(reviewDueFrom(Number.NaN, 1), /^\d{4}-\d{2}-\d{2}$/);
  assert.match(reviewDueFrom(Date.now(), Number.NaN), /^\d{4}-\d{2}-\d{2}$/, 'days 非法时退回 1 天');
});


test('reviewDueFrom 在固定 America/New_York 时区真实跨越 DST 仍按日历日递增', () => {
  const { spawnSync } = require('node:child_process');
  const policyPath = require.resolve('../domain/completion-policy');
  const script = [
    `const { reviewDueFrom } = require(${JSON.stringify(policyPath)});`,
    'const start = (y, m, d, h, min) => new Date(y, m - 1, d, h, min).getTime();',
    'const results = [',
    '  reviewDueFrom(start(2026, 3, 7, 23, 30), 1),',
    '  reviewDueFrom(start(2026, 11, 1, 0, 30), 1),',
    '  ...[1, 3, 7, 14].map((days) => reviewDueFrom(start(2026, 3, 7, 23, 30), days)),',
    '];',
    'process.stdout.write(JSON.stringify(results));',
  ].join('\n');
  const child = spawnSync(process.execPath, ['-e', script], {
    encoding: 'utf8',
    env: { ...process.env, TZ: 'America/New_York' },
  });
  assert.equal(child.status, 0, child.stderr);
  assert.deepEqual(JSON.parse(child.stdout), [
    '2026-03-08',
    '2026-11-02',
    '2026-03-08',
    '2026-03-10',
    '2026-03-14',
    '2026-03-21',
  ]);
});
