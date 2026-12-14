'use strict';

/**
 * Protection against captions fetched from the wrong video.
 *
 * Observed failure: in 10 real-device samples, Bilibili's caption CDN returned the correct content only 2–3 times.
 * Other responses contained unrelated material such as an absurd upload's episode 7, recent market trends, and a minor scientific award.
 * Other unrelated captions included greetings to the internet and references to a respected committee member.
 * Without validation, these captions would be written into users' course notes.
 */

const assert = require('node:assert/strict');
const { test } = require('node:test');

const { titleTokens, subtitleBelongsToVideo } = require('../domain/subtitle-verify');

const TITLE = '03 第二章 静电场';
const DURATION = 1143;

const mk = (texts, end = 1142) => texts.map((t) => ({ start: 0, end, text: t }));

test('正确字幕：与标题共现足够词，通过', () => {
  const cues = mk([
    '各位同学大家好', '我是蚂蚁期末团队的张老师',
    '今天很高兴和大家分享', '有关电磁场与电磁波课程的相关内容',
    '这一节我们讲静电场', '电场的法向分量与切向分量',
  ]);
  const r = subtitleBelongsToVideo(cues, { title: TITLE, durationSeconds: DURATION });
  assert.equal(r.ok, true, r.reason);
  assert.ok(r.matches >= 2);
});

test('串台字幕：与标题毫无共现，必须拒绝', () => {
  const samples = [
    ['嗨互联网', '这一期我们聊聊'],
    ['OK啊离谱投稿第七集', '赶紧抢购吧'],
    ['最近一周的行情', '今天大盘走高'],
    ['作为科学界小有分量的奖项', '然后他就获奖了'],
  ];
  for (const s of samples) {
    const r = subtitleBelongsToVideo(mk(s), { title: TITLE, durationSeconds: DURATION });
    assert.equal(r.ok, false, `串台样本应被拒绝：${s[0]}`);
  }
});

test('时长明显不符也必须拒绝（即使主题词碰巧命中）', () => {
  const cues = mk(['静电场', '高斯定律'], 300); // only 300 seconds
  const r = subtitleBelongsToVideo(cues, { title: TITLE, durationSeconds: 1143 });
  assert.equal(r.ok, false);
  assert.match(r.reason, /不符/);
});

test('没有标题时不能仅凭时长把字幕判为可信', () => {
  const cues = mk(['那第一场WBG和LNG的内战呢', 'Scout永恩也够抽象的'], 1142);
  const r = subtitleBelongsToVideo(cues, { title: '', durationSeconds: DURATION });
  assert.equal(r.ok, false, '时长吻合不能代替主题归属核验');
  assert.match(r.reason, /缺少可信的视频标题/);
});

test('真实失败样本：电竞解说不能进入半导体二极管课程', () => {
  const cues = mk([
    '那第一场WBG和LNG的内战呢',
    'BP方面呢更像是WBG玩的是现代',
    '我LNG玩的是怀旧服啊',
    'Scout永恩也够抽象的',
    'BLG打韩华',
  ], 1142);
  const r = subtitleBelongsToVideo(cues, {
    titles: ['01 半导体二极管及其应用电路1', '《模拟电子技术》5小时期末速成课'],
    durationSeconds: DURATION,
  });
  assert.equal(r.ok, false, '字幕内容与课程主题不符，必须拒绝');
});

test('通用二元词不能把手机评测字幕误认成音乐视频字幕', () => {
  const cues = mk([
    '续航弱',
    '系统卡',
    '直到我接触了橘子和后来的鸿蒙',
    '那些我接受不了的功能',
    '我们下期视频再见',
  ], 343);
  const r = subtitleBelongsToVideo(cues, {
    title: '那些被烂梗毁掉的神曲，你最接受不了那个？',
    durationSeconds: 344,
  });
  assert.equal(r.ok, false, '“那些/不了/接受”等通用词不构成主题归属证据');
  assert.ok(r.matches < 2);
});

test('字幕比视频长 23% 时拒绝，不再落入旧的宽松时长窗口', () => {
  const cues = mk(['那些被烂梗毁掉的神曲', '我们下期视频再见'], 423);
  const r = subtitleBelongsToVideo(cues, {
    title: '那些被烂梗毁掉的神曲，你最接受不了那个？',
    durationSeconds: 344,
  });
  assert.equal(r.ok, false);
  assert.match(r.reason, /不符/);
});

test('具体主题二元词仍可作为归属证据', () => {
  const cues = mk(['这一期聊被烂梗毁掉的神曲', '第一首曾经非常流行'], 343);
  const r = subtitleBelongsToVideo(cues, {
    title: '那些被烂梗毁掉的神曲，你最接受不了那个？',
    durationSeconds: 344,
  });
  assert.equal(r.ok, true, r.reason);
  assert.ok(r.matches >= 2);
});

test('没有时长时跳过时长检查，仍做主题检查', () => {
  const good = subtitleBelongsToVideo(mk(['静电场', '高斯定律']), { title: TITLE, durationSeconds: 0 });
  assert.equal(good.ok, true);
  const bad = subtitleBelongsToVideo(mk(['最近一周的行情']), { title: TITLE, durationSeconds: 0 });
  assert.equal(bad.ok, false, '没有时长也必须挡住串台');
});

test('标题分词能提取中文片段与英文术语', () => {
  const t = titleTokens('2.2 电场的高斯定律 Maxwell');
  assert.ok(t.includes('电场'), '应抽出 2 字片段');
  assert.ok(t.includes('高斯'), '应抽出 2 字片段');
  assert.ok(t.some((x) => x.toLowerCase() === 'maxwell'), '应抽出英文术语');
});

test('空字幕直接判失败', () => {
  assert.equal(subtitleBelongsToVideo([], { title: TITLE, durationSeconds: DURATION }).ok, false);
  assert.equal(subtitleBelongsToVideo(null, { title: TITLE, durationSeconds: DURATION }).ok, false);
});

test('两字的分集标题只有一个有效词元时，命中该词元即可通过归属核验', () => {
  const cues = mk(['各位同学大家好', '这次课我们来讲讲反馈', '负反馈会削弱净输入'], 1143);
  const good = subtitleBelongsToVideo(cues, { title: '反馈', durationSeconds: 1143 });
  assert.equal(good.ok, true, good.reason);
  assert.equal(good.matches, 1);
  const bad = subtitleBelongsToVideo(mk(['最近一周的行情', '我们下期再见'], 1143), { title: '反馈', durationSeconds: 1143 });
  assert.equal(bad.ok, false);
});
