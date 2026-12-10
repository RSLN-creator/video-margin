'use strict';

/**
 * 课程笔记的**命名与归属规则**（P1 · Issue #15）。
 *
 * 这一组守的是"用户配一次、之后每节课都不用再选"背后的那几条确定性规则：
 *
 *   1. 目录 + 模板 → 文件名可预测，且文件名只由规则决定，不由"当时碰巧打开的顺序"决定；
 *   2. 非法字符不会漏进路径（否则 Obsidian 直接创建失败，用户看到的是"跟随没写"）；
 *   3. 模板写错占位符时回退到标题，而不是产出一个语义不明的名字；
 *   4. 多 P 两种归属各自成立，且课程身份能从分 P 身份还原。
 *
 * 规则实现只在 `logic.notePathFor` 一处；设置页预览也调它。
 * 因此这里断言它就是断言"用户预览里看到的那个路径"。
 */

const assert = require('node:assert/strict');
const { test } = require('node:test');

const {
  noteFolderPath, noteNameFor, notePathFor, courseGroupKey, partNumberFromKey,
  safeFileName, NOTE_GROUPING, NOTE_NAME_PLACEHOLDERS, disambiguatePartName,
} = require('../logic');

const BV = 'bilibili:BV1xx411c7mD';
const TITLE = '3. 高斯定理与电通量';

test('默认规则：多分P 每集一篇，落在同一课程文件夹里', () => {
  // 组织方式：一门课一个文件夹，一集一篇。
  // 文件夹名取课程级身份（BV 号），文件名取本集标题——
  // 用分P 标题当文件夹名会把 P3/P4 这种同名集分到两个目录里。
  assert.equal(
    notePathFor({ folder: 'Video Notes', key: `${BV}#p3`, title: TITLE }, { grouping: NOTE_GROUPING.PER_PART }),
    `Video Notes/BV1xx411c7mD/${TITLE}`,
  );
});

test('整门课一篇：文件名带课程号，且同一 BV 的各集算出同一个名字', () => {
  const options = { grouping: NOTE_GROUPING.PER_COURSE };
  const a = notePathFor({ folder: 'Video Notes', key: `${BV}#p1`, title: TITLE }, options);
  const b = notePathFor({ folder: 'Video Notes', key: `${BV}#p3`, title: TITLE }, options);
  assert.equal(a, b, '同一课程的不同分P必须落到同一个路径，否则"整门课一篇"在第二集就失效');
  assert.match(a, /BV1xx411c7mD/, '课程号要能认出来，用户才能从路径认出是哪门课');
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
  // 库内视频没有分P：占位符为空，多余的连接符必须被收掉，不留 "第1讲 · "
  assert.equal(noteNameFor({ key: 'vault:a.mp4', title: '第1讲' }, options), '第1讲');
});

test('模板里写错占位符时回退到标题，不产出语义不明的文件名', () => {
  // "{{titel}} 课" 若被机械替换会得到 "课" —— 用户无法从名字找回这门课，
  // 而且看起来像插件坏了。回退到标题是可解释的行为。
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
  // 清单里的每一个都必须真能替换（不能文档里有、实现里没有）
  for (const name of NOTE_NAME_PLACEHOLDERS) {
    const out = noteNameFor({ key: `${BV}#p2`, title: 'T' }, { template: `{{${name}}}` });
    assert.equal(/\{\{/.test(out), false, `占位符 {{${name}}} 没有被实现识别`);
    assert.ok(out.length > 0, `占位符 {{${name}}} 替换后为空`);
  }
});

test('per-course 在"key 已被抹掉分P"时仍要生效（真机踩过的坑）', () => {
  // 实际调用链是：noteTargetPath 用 noteKey(meta) 当 key，而 noteKey 在 per-course 下
  // 会把 `#pN` 抹掉（绑定要用同一个身份）。于是这段分支曾永远不执行——
  // 两种归属算出同一个文件名，per-course 实际失效，而且不报错。
  //
  // 修法是让命名改看**视频身份**（保留 #pN）；这条测试锁住"即使传进来的是抹掉分P的 key，
  // 也不能静默退回 per-part 行为"这个契约的一半——另一半靠调用方传对 key。
  const withPart = noteNameFor({ key: `${BV}#p3`, title: TITLE }, { grouping: NOTE_GROUPING.PER_COURSE });
  assert.match(withPart, /BV1xx411c7mD$/, `带分P的 key 必须能算出课程名，实得 ${withPart}`);

  // 抹掉分P的 key：无法判断"这属于多分P课程"，只能按标题——这是有意的降级。
  const noPart = noteNameFor({ key: BV, title: TITLE }, { grouping: NOTE_GROUPING.PER_COURSE });
  assert.equal(noPart, TITLE, '缺分P信息时按标题兜底，不猜课程号');
});

test('库内视频在 per-course 下不追加课程号（它本来就没有分集）', () => {
  const out = noteNameFor({ key: 'vault:课程/第1讲.mp4', title: '第1讲 电路' }, { grouping: NOTE_GROUPING.PER_COURSE });
  assert.equal(out, '第1讲 电路', '库内视频没有"同一课程多集"的概念，不该被加课程号');
});

/* ------------------------------------------------------------------ */
/* 分集标题相同的去重（真机实测的坑）                                    */
/* ------------------------------------------------------------------ */

/**
 * B 站同一门课的分集标题常常一模一样：P3 与 P4 都叫"第三章 恒定电流"。
 * 只按标题命名会得到同名文件，后者被加 `(2)`——用户看到
 * "第三章 恒定电流.md" 与 "第三章 恒定电流 (2).md"，分不清哪篇是哪一集。
 *
 * 修法只在**真撞名**时补 P 号：既有用户的笔记文件名不受影响
 * （它们已经存在，不会进到这条路），新建的分集才带 P 号。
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
  // 连 `· P4` 都已被占用：不能死循环，交回调用方
  const occupied = () => true;
  assert.equal(disambiguatePartName(base, 'bilibili:BV1xx411c7mD#p4', occupied), base);
});

test('safeFileName 空输入返回空串，由调用方决定兜底', () => {
  assert.equal(safeFileName(''), '');
  assert.equal(safeFileName('///'), '');
  assert.equal(safeFileName(null), '');
});
