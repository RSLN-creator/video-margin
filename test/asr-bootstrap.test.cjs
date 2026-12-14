'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { AsrBootstrapSession } = require('../application/course-flow/asr-bootstrap');
const { loadSettingTab } = require('./helpers/settings-sandbox.cjs');

function pcmAudio(fromMs, toMs, { silent = false, sampleRate = 1000 } = {}) {
  const count = Math.max(0, Math.round(((toMs - fromMs) / 1000) * sampleRate));
  const pcm = new Float32Array(count);
  if (!silent) pcm.fill(0.4);
  return {
    sampleRate, sampleCount: count, startMs: fromMs, endMs: toMs, seconds: count / sampleRate,
    pcmBase64: Buffer.from(pcm.buffer).toString('base64'),
  };
}

test('ASR bootstrap transcribes audible PCM on 20s windows, flushes the final tail, and meters cost', async () => {
  const binding = { cues: [], subtitleStatus: 'empty' };
  const calls = [];
  const session = new AsrBootstrapSession({
    binding, token: 4,
    getModel: () => ({
      async asr(blob, signal) {
        assert.ok(blob instanceof Blob);
        assert.equal(blob.type, 'audio/wav');
        const bytes = new Uint8Array(await blob.arrayBuffer());
        assert.equal(String.fromCharCode(...bytes.slice(0, 4)), 'RIFF', 'must send a real WAV container');
        assert.equal(signal.aborted, false);
        calls.push(blob.size);
        return `转写${calls.length}`;
      },
    }),
    readAudio: async (from, to) => pcmAudio(Math.round(from * 1000), Math.round(to * 1000)),
  });
  assert.equal(session.observe({ positionMs: 0, durationMs: 45000, playing: false }), false);
  assert.equal(session.nextStartMs, null, 'paused playback never starts a capture window');
  assert.equal(session.observe({ positionMs: 100, durationMs: 45000, playing: true }), false);
  assert.equal(session.observe({ positionMs: 20100, durationMs: 45000, playing: true }), true);
  const first = await session.transcribePending(20100);
  assert.equal(first.transcribed, 1);
  assert.deepEqual(session.cues[0], { start: 0.1, end: 20.1, text: '转写1', source: 'asr' });
  assert.equal(session.observe({ positionMs: 40100, durationMs: 45000, playing: true }), true);
  await session.transcribePending(40100);
  assert.equal(session.cues[1].text, '转写2');
  assert.deepEqual(session.ranges[1], { startMs: 20100, endMs: 40100 });
  const collected = await session.finish(45000);
  assert.equal(collected.cues.length, 3);
  assert.deepEqual(collected.ranges[2], { startMs: 40100, endMs: 45000 });
  assert.ok(collected.costCny > 0, 'sent audio must be metered into the course budget');
  assert.ok(collected.costCny <= session.budgetCny, 'metered estimate must stay inside the auto quote');
  assert.equal(binding.cues.length, 0, 'session returns evidence; host owns binding updates');
  assert.equal(session.active, false);
});

test('silent audio consumes no ASR call and errors remain visible without inventing cues', async () => {
  let calls = 0;
  const silent = new AsrBootstrapSession({
    binding: { cues: [] }, token: 1,
    getModel: () => ({ async asr() { calls += 1; return 'never'; } }),
    readAudio: async (from, to) => pcmAudio(Math.round(from * 1000), Math.round(to * 1000), { silent: true }),
  });
  silent.observe({ positionMs: 0, playing: true });
  silent.observe({ positionMs: 3000, playing: true });
  const none = await silent.finish(3000);
  assert.equal(calls, 0);
  assert.equal(none.cues.length, 0);
  assert.equal(none.empty, 0);

  const failed = new AsrBootstrapSession({
    binding: { cues: [] }, token: 1,
    getModel: () => ({ async asr() { throw new Error('ASR 401'); } }),
    readAudio: async (from, to) => pcmAudio(Math.round(from * 1000), Math.round(to * 1000)),
  });
  failed.observe({ positionMs: 0, playing: true });
  failed.observe({ positionMs: 2000, playing: true });
  const failedResult = await failed.finish(2000);
  assert.equal(failedResult.cues.length, 0);
  assert.deepEqual(failedResult.failures, ['ASR 401']);
  assert.equal(failedResult.lastError, 'ASR 401');
});

test('ASR stops sending audio once the per-course budget would be exceeded', async () => {
  let calls = 0;
  const session = new AsrBootstrapSession({
    binding: { cues: [] }, token: 1, budgetCny: 0.001,
    getModel: () => ({ async asr() { calls += 1; return '不应发送'; } }),
    readAudio: async (from, to) => pcmAudio(Math.round(from * 1000), Math.round(to * 1000)),
  });
  session.observe({ positionMs: 0, durationMs: 60000, playing: true });
  session.observe({ positionMs: 20000, durationMs: 60000, playing: true });
  await session.transcribePending(20000);
  assert.equal(calls, 0, 'an unaffordable audio window must not call the paid ASR endpoint');
  assert.equal(session.budgetExceeded, true);
  assert.match(session.lastError, /预算上限/);
  const result = await session.finish(20000);
  assert.equal(result.cues.length, 0);
  assert.equal(result.costCny, 0);
  assert.equal(result.budgetExceeded, true);
});

test('subtitle-less start uses ASR fallback, respects opt-out, and carries prior spend into the text engine', async () => {
  const loaded = loadSettingTab();
  try {
    const { PluginClass } = loaded;
    const watched = [];
    const engineEvents = [];
    let startBindingArgs = null;
    const makePlugin = (asrFallback) => {
      const plugin = Object.create(PluginClass.prototype);
      Object.assign(plugin, {
        settings: { asrFallback, useSubtitles: true, recordIntervalSec: 45, courseFlowSoftCap: 0, model: 'deepseek-flash' },
        model: { key: () => 'test-key', async asr() { return '课堂语音内容'; } },
        playerCapture: { audio: async (view, from, to) => pcmAudio(Math.round(from * 1000), Math.round(to * 1000)) },
        paint() {}, paintStatus() {}, notifyError() {},
        lastPreflight: null,
        courseFlow: {
          async preflightBinding() { return { episodeId: 'ep-asr', defaultSoftCap: 0.3, reserveForFinalize: 0.1 }; },
          async engine() {
            return {
              state: { phase: 'following', lastError: null },
              map: { getPoint() { return null; } },
              getStatus: () => ({ phase: engineEvents.at(-1) || 'following', label: '状态', clickable: false }),
              async markWatched(startMs, endMs) { watched.push({ startMs, endMs }); return true; },
              async stop() { engineEvents.push('stopped'); this.state.phase = 'stopped'; return true; },
              async finalize() { engineEvents.push('finalized'); this.state.phase = 'finalized'; return { ok: true, status: { phase: 'finalized', label: '已保存', clickable: false } }; },
            };
          },
          async startBinding(args) { startBindingArgs = args; return { ok: true }; },
        },
      });
      return plugin;
    };

    const off = makePlugin(false);
    const sOff = { runToken: 1, enabled: false, phase: 'idle', label: '' };
    await off.startCourseFlow(sOff, { binding: { cues: [], subtitles: Promise.resolve() }, token: 1 });
    assert.equal(sOff.enabled, false);
    assert.equal(sOff.phase, 'error');
    assert.match(sOff.label, /开启.*ASR|语音转写/);

    const on = makePlugin(true);
    const binding = { cues: [], subtitleStatus: 'empty', subtitles: Promise.resolve(), file: { path: 'Video Notes/无字幕.md' } };
    const s = { runToken: 2, enabled: false, phase: 'idle', label: '', lastCourseFlowPlaying: false };
    await on.startCourseFlow(s, { binding, token: 2 });
    assert.ok(s.asrSession, 'no-cue video must start ASR mode rather than reject');
    assert.equal(s.enabled, true);
    assert.equal(s.phase, 'asr');
    assert.match(s.label, /ASR/);
    s.asrSession.observe({ positionMs: 0, durationMs: 5000, playing: true });
    s.asrSession.observe({ positionMs: 2000, durationMs: 5000, playing: true });
    const result = await on.finishAsrSession(s, { trigger: 'ended', toMs: 4000 });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.cues, 1);
    assert.ok(startBindingArgs.priorSpent > 0, 'ASR spend must carry into the text engine budget');
    assert.equal(binding.cues.length, 1);
    assert.equal(binding.subtitleStatus, 'asr');
    assert.equal(binding.cues[0].source, 'asr');
    assert.deepEqual(watched, [{ startMs: 0, endMs: 4000 }]);
    assert.deepEqual(engineEvents, ['stopped', 'finalized']);
    assert.equal(s.enabled, false);
    assert.equal(s.phase, 'finalized');
    assert.equal(s.asrSession, null);
  } finally {
    loaded.uninstall();
  }
});
