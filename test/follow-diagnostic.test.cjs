'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const {
  classifyFollowSession,
  buildFollowDiagnostic,
} = require('../ui/follow-diagnostic');

test('开启跟随不等于成功：首段落盘前显示等待', () => {
  const now = 100000;
  const result = classifyFollowSession({
    enabled: true,
    startedAt: now - 1000,
    lastSampleAttemptAt: now - 500,
    lastReportAt: now - 500,
    lastPlaying: true,
  }, { now, intervalSeconds: 5 });

  assert.equal(result.phase, 'waiting-first-capture');
  assert.match(result.reason, /尚无持久化片段/);
});

test('首段落盘后进入跟随中', () => {
  const now = 100000;
  const result = classifyFollowSession({
    enabled: true,
    startedAt: now - 12000,
    lastSampleAttemptAt: now - 500,
    lastReportAt: now - 500,
    lastPersistAt: now - 3000,
    lastPlaying: true,
  }, { now, intervalSeconds: 5 });

  assert.equal(result.phase, 'following');
});

test('播放暂停与首段落盘超时能被区分', () => {
  const now = 100000;
  const paused = classifyFollowSession({
    enabled: true,
    startedAt: now - 8000,
    lastSampleAttemptAt: now - 500,
    lastReportAt: now - 500,
    lastPlaying: false,
  }, { now, intervalSeconds: 5 });
  const timedOut = classifyFollowSession({
    enabled: true,
    startedAt: now - 30000,
    lastSampleAttemptAt: now - 500,
    lastReportAt: now - 500,
    lastPlaying: true,
  }, { now, intervalSeconds: 5 });

  assert.equal(paused.phase, 'paused');
  assert.equal(timedOut.phase, 'first-capture-timeout');
});

test('采样停止会压过等待首段的乐观判断', () => {
  const now = 100000;
  const result = classifyFollowSession({
    enabled: true,
    startedAt: now - 2000,
    lastSampleAttemptAt: now - 6000,
    lastPlaying: true,
  }, { now, intervalSeconds: 5 });

  assert.equal(result.phase, 'sample-stalled');
});

test('诊断输出只含运行元数据，不泄露证据正文或密钥', () => {
  const result = buildFollowDiagnostic({
    vault: '0-Obsidian',
    pluginVersion: '0.4.12',
    pluginEnabled: true,
    pipelineReady: true,
    hasApiKey: true,
    view: { type: 'webviewer', connected: true, webviewConnected: true, videoConnected: true, url: 'https://example.test/video' },
    meta: { title: '课程', duration: 100, partUnstable: false },
    sourceKey: 'bilibili:BV1#p1',
    noteKey: 'bilibili:BV1#p1',
    session: {
      enabled: true,
      startedAt: 70000,
      lastSampleAttemptAt: 99500,
      lastPersistAt: 90000,
      lastPlaying: true,
      targetPath: 'Video Notes/a.md',
      pendingInMemory: 2,
      subtitleStatus: 'empty',
      stallReason: '音频区间越界',
    },
    counts: { committed: 1 },
    now: 100000,
  });

  assert.equal(result.follow.phase, 'following');
  assert.equal(result.follow.targetPath, 'Video Notes/a.md');
  assert.equal(result.follow.pendingInMemory, 2);
  assert.equal(result.follow.stallReason, '音频区间越界');
  assert.equal(result.plugin.hasApiKey, true);
  assert.doesNotMatch(JSON.stringify(result), /apiKey"|Authorization|Bearer|sk-/);
});
