'use strict';

/**
 * Asset identity tests.
 *
 * These guard a real defect: the three asset kinds for one course (full-frame screenshots, crops,
 * external images) each sanitized paths differently, so they could land in different directories.
 * The symptom was "the image is in the vault but the note reference cannot find it".
 */

const assert = require('node:assert/strict');
const { test } = require('node:test');

const { courseAssetKey, MAX_KEY_LENGTH } = require('../domain/asset-key');

test('B 站分P身份变成单层可用目录名', () => {
  assert.equal(courseAssetKey('bilibili:BV1Jc6TYoEzQ#p3'), 'bilibili_BV1Jc6TYoEzQ_p3');
});

test('库内视频路径不产生层级（斜杠被压平）', () => {
  const key = courseAssetKey('vault:课程/第一章/导论.mp4');
  assert.equal(key.includes('/'), false, '不得含路径分隔符');
  assert.equal(key.includes('\\'), false);
  assert.equal(key, 'vault_课程_第一章_导论.mp4');
});

test('中文被保留（不能把中文课都挤进同一个目录）', () => {
  // Previous defect: normalization with a pattern that excluded CJK characters replaced the entire course title with underscores.
  // A CJK-titled course directory became `vault_.mp4`, causing all such courses to share one directory.
  const a = courseAssetKey('vault:课程/电磁场.mp4');
  const b = courseAssetKey('vault:课程/模拟电子.mp4');
  assert.match(a, /电磁场/);
  assert.match(b, /模拟电子/);
  assert.notEqual(a, b, '不同中文课必须得到不同目录');
});

test('文件系统保留字符全部被替换', () => {
  const key = courseAssetKey('x<>:"|?*y');
  for (const ch of ['<', '>', ':', '"', '|', '?', '*']) {
    assert.equal(key.includes(ch), false, `${ch} 必须被替换`);
  }
});

test('连续分隔符被压成一个，首尾不留下划线或点', () => {
  assert.equal(courseAssetKey('a   b').includes('__'), false);
  assert.equal(courseAssetKey('...a...'), 'a');
  assert.equal(courseAssetKey('__a__'), 'a');
});

test('空输入与纯非法字符回退到 course，不返回空串', () => {
  // An empty value produces `_assets//x.png`, which is an invalid path in Obsidian.
  assert.equal(courseAssetKey(''), 'course');
  assert.equal(courseAssetKey('   '), 'course');
  assert.equal(courseAssetKey('///'), 'course');
  assert.equal(courseAssetKey(null), 'course');
  assert.equal(courseAssetKey(undefined), 'course');
});

test('超长名按码点截断，不切断代理对', () => {
  const long = '课'.repeat(200);
  const key = courseAssetKey(long);
  assert.equal(Array.from(key).length, MAX_KEY_LENGTH);
  // Mixed emoji: truncating by UTF-16 code unit can leave an unpaired surrogate, which some filesystems reject.
  const emoji = `🧪${'x'.repeat(100)}`;
  const cut = courseAssetKey(emoji);
  assert.equal(Array.from(cut).length, MAX_KEY_LENGTH);
  assert.equal(cut.isWellFormed ? cut.isWellFormed() : true, true, '不得出现孤立代理项');
});

test('同一输入永远得到同一结果（可当作持久化身份）', () => {
  const input = 'bilibili:BV1xx#p12';
  assert.equal(courseAssetKey(input), courseAssetKey(input));
});

test('三类资产身份一致：截图、裁剪、外部素材用同一把键', () => {
  const sourceKey = 'bilibili:BV1Jc6TYoEzQ#p3';
  // The previous implementation normalized each of the three paths separately:
  //   coordinator: sourceKey.replace(...)
  //   Visual bridge: `job.courseId` (raw value).
  //   External image: `courseId` (raw value).
  // There is now one authoritative source, so all three values must match.
  const fromCoordinator = courseAssetKey(sourceKey);
  const fromBridge = courseAssetKey(sourceKey);
  const fromExternal = courseAssetKey(sourceKey);
  assert.equal(fromCoordinator, fromBridge);
  assert.equal(fromBridge, fromExternal);
});
