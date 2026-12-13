'use strict';

/**
 * Identity flapping: when in-page navigation switches to another video, the URL and player can alternate between old and new identities.
 *
 * Observed in the production job store: segments from two different videos appeared within the same media-time range,
 * with overlapping time ranges, and were written into two notes. Users experienced this as following the wrong video or being unable to find the note.
 * Enforce this rule: do not settle or rebind during an alternating identity sequence; a stable single switch should still take effect immediately.
 */

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { FollowSession } = require('../follow');

function frame(t, extras = {}) {
  return { t, playing: true, seeking: false, src: 'video', duration: 600, ...extras };
}

function makeSession({ keys, onBind }) {
  let index = 0;
  const reports = [];
  const session = new FollowSession({
    identify: () => ({ key: keys[Math.min(index, keys.length - 1)], meta: {} }),
    snapshot: async () => frame(index * 10),
    bind: async (source) => {
      onBind?.(source);
      return { ...source, cues: [] };
    },
    audio: async () => null,
    resetAudio: async () => {},
    persist: async () => ({ ok: true }),
    report: (event) => reports.push(event),
    speechEnabled: () => false,
    intervalSeconds: () => 5,
    sessionId: 'sess:test',
  });
  return {
    session,
    reports,
    advance() { index += 1; },
  };
}

test('两支视频交替出现时不重新绑定、不结算', async () => {
  const keys = ['video-A', 'video-B', 'video-A', 'video-B', 'video-A'];
  const binds = [];
  const { session, reports, advance } = makeSession({ keys, onBind: (source) => binds.push(source.key) });
  for (let i = 0; i < keys.length; i += 1) {
    await session.sample();
    advance();
  }
  assert.deepEqual(binds, ['video-A'], '抖动期间只应保留最初的一次绑定');
  assert.ok(reports.some((event) => event.identityFlapping), '必须记录抖动，便于诊断');
});

test('真正切到另一支视频时立刻重绑', async () => {
  const keys = ['video-A', 'video-B', 'video-B', 'video-B'];
  const binds = [];
  const { session, advance } = makeSession({ keys, onBind: (source) => binds.push(source.key) });
  for (let i = 0; i < keys.length; i += 1) {
    await session.sample();
    advance();
  }
  assert.deepEqual(binds, ['video-A', 'video-B'], '稳定的新身份只重绑一次');
});
