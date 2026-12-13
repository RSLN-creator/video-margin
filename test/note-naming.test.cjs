'use strict';

/**
 * Course-note naming and grouping rules (P1 · Issue #15).
 *
 * These tests protect the deterministic rules behind the promise that users configure
 * naming once and do not need to choose again for every lesson:
 *
 *   1. Folder + template produce predictable names independent of file-open order.
 *   2. Illegal characters never reach a path and cause Obsidian file creation to fail.
 *   3. An invalid template placeholder falls back to the title instead of producing an
 *      ambiguous filename.
 *   4. Per-part and per-course grouping both work, and course identity can be recovered
 *      from a part identity.
 *
 * `logic.notePathFor` is the single implementation; the settings preview calls it too.
 * These assertions therefore verify the same paths users see in the preview.
 */

const assert = require('node:assert/strict');
const { test } = require('node:test');

const {
  noteFolderPath, noteNameFor, notePathFor, courseGroupKey, partNumberFromKey,
  safeFileName, NOTE_GROUPING, NOTE_NAME_PLACEHOLDERS, disambiguatePartName,
} = require('../logic');

const BV = 'bilibili:BV1xx411c7mD';
const TITLE = '3. 高斯定理与电通量';

test('默认规则：每集一篇，文件名就是视频标题', () => {
  assert.equal(
    notePathFor({ folder: 'Video Notes', key: `${BV}#p3`, title: TITLE }, { grouping: NOTE_GROUPING.PER_PART }),
    `Video Notes/${TITLE}`,
  );
});

test('整门课一篇：文件名带课程号，且同一 BV 的各集算出同一个名字', () => {
  const options = { grouping: NOTE_GROUPING.PER_COURSE };
  const a = notePathFor({ folder: 'Video Notes', key: `${BV}#p1`, title: TITLE }, options);
  const b = notePathFor({ folder: 'Video Notes', key: `${BV}#p3`, title: TITLE }, options);
  assert.equal(a, b, '同一课程的不同分P必须落到同一个路径，否则"整门课一篇"在第二集就失效');
  assert.match(a, /BV1xx411c7mD$/, '课程号要进文件名，用户才能从文件认出是哪门课');
});

test('库内视频没有分 P 概念，命名不受归属策略影响', () => {
  const key = 'vault:课程/第1讲.mp4';
  const perPart = notePathFor({ folder: '', key, title: '第1讲 电路' }, { grouping: NOTE_GROUPING.PER_PART });
  const perCourse = notePathFor({ folder: '', key, title: '第1讲 电路' }, { grouping: NOTE_GROUPING.PER_COURSE });
  assert.equal(perPart, perCourse);
  assert.equal(perPart, '第1讲 电路');
});

test('模板占位符都能替换，{{part}} 只对分 P 视频有值', () => {
  const options = { template: '{{title}} · {{part}}', grouping: NOTE_GROUPING.PER_PART };
  assert.equal(
    noteNameFor({ key: `${BV}#p3`, title: TITLE }, options),
    `${TITLE} · P3`,
  );
  // Local-vault videos have no part number, so remove the empty placeholder and its separator.
  assert.equal(noteNameFor({ key: 'vault:a.mp4', title: '第1讲' }, options), '第1讲');
});

test('模板里写错占位符时回退到标题，不产出语义不明的文件名', () => {
  // Blindly replacing `{{titel}} lesson` would produce only `lesson`, which is not identifiable
  // and looks like a plugin failure. Falling back to the title is predictable.
  assert.equal(
    noteNameFor({ key: `${BV}#p3`, title: TITLE }, { template: '{{titel}} 课' }),
    TITLE,
  );
});

test('非法字符不会漏进文件名', () => {
  const name = noteNameFor({ key: `${BV}#p1`, title: 'a/b:c*d?"e<f>g|h#i^j[k]l' });
  assert.equal(/[\\/:*?"<>|#^[\]]/.test(name), false, `文件名仍含非法字符：${name}`);
  assert.ok(name.length > 0, '清洗后不能变成空文件名');
});

test('文件名不会以点或空格结尾（Windows 创建会失败）', () => {
  for (const title of ['课程.', '课程 ', ' 课程 · ', '...']) {
    const name = noteNameFor({ key: `${BV}#p1`, title });
    assert.equal(/[. ]$/.test(name), false, `文件名尾部不合法：${JSON.stringify(name)}`);
    assert.ok(name.length > 0, `标题 ${JSON.stringify(title)} 不能清洗成空名`);
  }
});

test('超长标题被截断，且截断后仍是合法文件名', () => {
  const name = noteNameFor({ key: `${BV}#p1`, title: '课'.repeat(200) });
  assert.ok(name.length <= 60, `文件名应当被限制长度，实际 ${name.length}`);
  assert.equal(/,/.test(name), false);
});

test('课程身份能从分 P 身份还原；库内视频原样返回', () => {
  assert.equal(courseGroupKey(`${BV}#p3`), BV);
  assert.equal(courseGroupKey(BV), BV);
  assert.equal(courseGroupKey('vault:课程/第1讲.mp4'), 'vault:课程/第1讲.mp4');
  assert.equal(courseGroupKey(''), '');
});

test('分 P 号解析：没有分 P 时是 0，不猜 1', () => {
  assert.equal(partNumberFromKey(`${BV}#p3`), 3);
  assert.equal(partNumberFromKey(BV), 0, '缺分P时不能假装是 P1：那会把整门课算成第一集');
  assert.equal(partNumberFromKey('vault:a.mp4'), 0);
});

test('目录校验仍然拒绝逃逸路径与非法段', () => {
  assert.equal(noteFolderPath('Video Notes/电磁场'), 'Video Notes/电磁场');
  assert.equal(noteFolderPath('  Video Notes  '), 'Video Notes');
  for (const bad of ['..', '../x', 'a/../b', 'a:b', 'a\x00b']) {
    assert.throws(() => noteFolderPath(bad), /库内相对路径/, `应当拒绝：${JSON.stringify(bad)}`);
  }
});

test('占位符清单是公开常量，设置页与实现同源', () => {
  assert.deepEqual([...NOTE_NAME_PLACEHOLDERS], ['title', 'part', 'course']);
  // Every advertised placeholder must be supported by the implementation.
  for (const name of NOTE_NAME_PLACEHOLDERS) {
    const out = noteNameFor({ key: `${BV}#p2`, title: 'T' }, { template: `{{${name}}}` });
    assert.equal(/\{\{/.test(out), false, `占位符 {{${name}}} 没有被实现识别`);
    assert.ok(out.length > 0, `占位符 {{${name}}} 替换后为空`);
  }
});

test('per-course 在"key 已被抹掉分P"时仍要生效（真机踩过的坑）', () => {
  // The call chain used `noteKey(meta)` as the key for `noteTargetPath`. Under per-course
  // grouping, `noteKey` stripped `#pN` to bind all parts to one identity. That made this
  // branch unreachable: both grouping modes produced the same filename, silently
  // disabling per-course behavior.
  //
  // The fix makes naming use the **video identity**, preserving `#pN`. This test locks in
  // half of the contract: a key that still contains its part number must not silently
  // fall back to per-part naming. The caller is responsible for passing that key.
  const withPart = noteNameFor({ key: `${BV}#p3`, title: TITLE }, { grouping: NOTE_GROUPING.PER_COURSE });
  assert.match(withPart, /BV1xx411c7mD$/, `带分P的 key 必须能算出课程名，实得 ${withPart}`);

  // Without `#pN`, the key cannot establish that this belongs to a multi-part course;
  // falling back to the title is intentional.
  const noPart = noteNameFor({ key: BV, title: TITLE }, { grouping: NOTE_GROUPING.PER_COURSE });
  assert.equal(noPart, TITLE, '缺分P信息时按标题兜底，不猜课程号');
});

test('库内视频在 per-course 下不追加课程号（它本来就没有分集）', () => {
  const out = noteNameFor({ key: 'vault:课程/第1讲.mp4', title: '第1讲 电路' }, { grouping: NOTE_GROUPING.PER_COURSE });
  assert.equal(out, '第1讲 电路', '库内视频没有"同一课程多集"的概念，不该被加课程号');
});

/* ------------------------------------------------------------------ */
/* Disambiguate identical part titles (observed in the real player).                */
/* ------------------------------------------------------------------ */

/**
 * Parts in the same Bilibili course often share an identical title; for example, P3 and
 * P4 may both be named `Chapter 3: Constant Current`. Title-only naming creates a collision, and the
 * second file receives `(2)`, leaving users unable to tell which part each note belongs to.
 *
 * Add the part number only when a real collision occurs. Existing notes keep their names
 * because they already exist and never enter this creation path; only new colliding parts
 * receive the part suffix.
 */
test('分集标题撞名时补 P 号，而不是静默加 (2)', () => {
  const base = 'Video Notes/第三章 恒定电流';
  const occupied = (p) => p === `${base}.md`;
  assert.equal(
    disambiguatePartName(base, 'bilibili:BV1xx411c7mD#p4', occupied),
    `${base} · P4`,
    '撞名时必须用 P 号区分，让用户看得出是哪一集',
  );
});

test('没有撞名时不改名字（既有笔记文件名不受影响）', () => {
  const base = 'Video Notes/第三章 恒定电流';
  assert.equal(
    disambiguatePartName(base, 'bilibili:BV1xx411c7mD#p4', () => false),
    base,
    '不撞名就不该凭空加 P 号：那会把所有既有笔记改名',
  );
});

test('库内视频撞名时不加 P 号（它没有分P概念）', () => {
  const base = '课程/第1讲 电路';
  assert.equal(
    disambiguatePartName(base, 'vault:课程/第1讲.mp4', () => true),
    base,
    '库内视频没有分P，撞名交给调用方的 (2) 逻辑',
  );
});

test('补了 P 号后仍然撞名时退回原路径（由调用方继续加序号）', () => {
  const base = 'Video Notes/第三章';
  // The `· P4` name is already occupied; avoid looping and let the caller continue.
  const occupied = () => true;
  assert.equal(disambiguatePartName(base, 'bilibili:BV1xx411c7mD#p4', occupied), base);
});

test('safeFileName 空输入返回空串，由调用方决定兜底', () => {
  assert.equal(safeFileName(''), '');
  assert.equal(safeFileName('///'), '');
  assert.equal(safeFileName(null), '');
});
