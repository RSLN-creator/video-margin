'use strict';

/**
 * Tests for visual-evidence planning.
 *
 * Protect **restraint**: do not search when an image is not actually needed.
 * Every additional search adds license risk, another download, and more quota usage.
 * Replacing the teacher's original board work with an online image is a net loss.
 * Every decision must also include a `reason`; a boolean alone never tells users
 * why a segment has no supporting image.
 */

const assert = require('node:assert/strict');
const { test } = require('node:test');

const {
  COVERED_RATIO,
  planImageNeeds,
  buildSearchQuery,
  topicKeyOf,
} = require('../ai/image-need-planner');

const planOf = (plans, topicKey) => plans.find((p) => p.topicKey === topicKey);

test('视频原图已覆盖的主题不再搜', () => {
  const plans = planImageNeeds({
    topics: [{ topicKey: 't1', title: 'PN 结的结构与空间电荷区' }],
    existingVisuals: [{ source: 'video_crop', topicKey: 't1' }],
    coverage: [{ topicKey: 't1', ratio: 0.9 }],
  });
  const plan = planOf(plans, 't1');
  assert.equal(plan.need, false);
  assert.match(plan.reason, /视频原图已覆盖/);
  assert.equal(plan.priority, 0);
  assert.equal(plan.query, '');
});

test('覆盖率不足时仍可补图，但优先级低于无现场证据的主题', () => {
  const plans = planImageNeeds({
    topics: [
      { topicKey: 't1', title: 'Bode 图的对数坐标结构' },
      { topicKey: 't2', title: '放大电路的拓扑结构' },
    ],
    existingVisuals: [{ source: 'video_crop', topicKey: 't1' }],
    coverage: [{ topicKey: 't1', ratio: 0.2 }, { topicKey: 't2', ratio: 0 }],
  });
  const withCrop = planOf(plans, 't1');
  const withoutCrop = planOf(plans, 't2');
  assert.equal(withCrop.need, true);
  assert.equal(withoutCrop.need, true);
  assert.ok(withCrop.priority < withoutCrop.priority, '已有现场截图时外部图只作补充');
  assert.match(withCrop.reason, /仅作补充/);
});

test('纯公式/推导类主题不搜图', () => {
  const plans = planImageNeeds({
    topics: [
      { topicKey: 'f1', title: '高斯定律的积分形式公式推导' },
      { topicKey: 'f2', title: '麦克斯韦方程组的表达式' },
      { topicKey: 'f3', title: '戴维南定理的证明' },
    ],
  });
  for (const key of ['f1', 'f2', 'f3']) {
    const plan = planOf(plans, key);
    assert.equal(plan.need, false, `${key} 不该搜图`);
    assert.match(plan.reason, /纯公式|推导/);
  }
});

test('对比/结构/空间关系类主题需要图', () => {
  const plans = planImageNeeds({
    topics: [
      { topicKey: 'c1', title: '共射与共基放大电路的对比' },
      { topicKey: 'c2', title: '三极管内部结构剖面' },
      { topicKey: 'c3', title: '电场线在空间中的分布方向' },
    ],
  });
  for (const key of ['c1', 'c2', 'c3']) {
    const plan = planOf(plans, key);
    assert.equal(plan.need, true, `${key} 应搜图`);
    assert.ok(plan.query.length > 0);
    assert.ok(plan.priority > 0);
  }
  // The reason must identify the specific evidence, not merely say "an image is needed".
  assert.match(planOf(plans, 'c1').reason, /对比/);
  assert.match(planOf(plans, 'c2').reason, /结构/);
});

test('没有任何信号的普通主题不搜图（克制原则）', () => {
  const plans = planImageNeeds({
    topics: [{ topicKey: 'n1', title: '这一节先介绍课程安排' }],
  });
  const plan = planOf(plans, 'n1');
  assert.equal(plan.need, false);
  assert.match(plan.reason, /没有出现对比\/结构\/空间关系/);
});

test('模型显式标注为图表类时直接需要图', () => {
  const plans = planImageNeeds({
    topics: [
      { topicKey: 'k1', title: '某种晦涩的内容', kind: 'diagram' },
      { topicKey: 'k2', title: '另一种晦涩的内容', kind: 'chart' },
      { topicKey: 'k3', title: '又一种晦涩的内容', kind: 'text' },
    ],
  });
  assert.equal(planOf(plans, 'k1').need, true);
  assert.equal(planOf(plans, 'k2').need, true);
  assert.equal(planOf(plans, 'k3').need, false);
  assert.match(planOf(plans, 'k1').reason, /diagram/);
});

test('已有外部图的主题不重复搜', () => {
  const plans = planImageNeeds({
    topics: [{ topicKey: 'e1', title: 'PN 结的对比示意图' }],
    existingVisuals: [{ source: 'external', topicKey: 'e1' }],
  });
  const plan = planOf(plans, 'e1');
  assert.equal(plan.need, false);
  assert.match(plan.reason, /已有落盘的外部图片/);
});

test('同一主题重复出现只规划一次', () => {
  const plans = planImageNeeds({
    topics: [
      { topicKey: 'dup', title: 'PN 结结构' },
      { topicKey: 'dup', title: 'PN 结结构（重复）' },
    ],
  });
  assert.equal(plans.length, 1);
});

test('coverage 支持映射形状与数组形状', () => {
  const topic = [{ topicKey: 't', title: '结构对比' }];
  const visuals = [{ source: 'video_crop', topicKey: 't' }];
  const asMap = planImageNeeds({ topics: topic, existingVisuals: visuals, coverage: { t: { ratio: 0.8 } } });
  const asArray = planImageNeeds({ topics: topic, existingVisuals: visuals, coverage: [{ topicKey: 't', ratio: 0.8 }] });
  assert.equal(planOf(asMap, 't').need, false);
  assert.equal(planOf(asArray, 't').need, false);
});

test('没有 coverage 记录视为未覆盖，而不是覆盖率为 0 的已覆盖', () => {
  const plans = planImageNeeds({
    topics: [{ topicKey: 't', title: '结构对比' }],
    existingVisuals: [{ source: 'video_crop', topicKey: 't' }],
  });
  assert.equal(planOf(plans, 't').need, true, '没有覆盖率数据时不能凭空判定已覆盖');
});

test('buildSearchQuery 保留学科术语原文并追加检索意图', () => {
  const query = buildSearchQuery({ title: 'PN 结 伏安特性曲线', keywords: ['diode', 'V-I'] });
  assert.match(query, /PN 结 伏安特性曲线/);
  assert.match(query, /diode/);
  assert.match(query, /示意图$/);
});

test('buildSearchQuery 不因超长而砍掉主题本身', () => {
  const longTitle = '很长的主题名称'.repeat(10);
  const query = buildSearchQuery({ title: longTitle, keywords: ['extra'] });
  assert.equal(query.length <= 120, true);
  assert.ok(query.startsWith('很长的主题名称'), '截断只能砍尾部，不能砍主题');
});

test('topicKey 推导稳定：同一标题在任何一次规划里得到同一个键', () => {
  const a = topicKeyOf({ title: 'PN 结 结构' });
  const b = topicKeyOf({ title: 'PN  结   结构' });
  assert.equal(a, b, '空白差异不该改变主题身份，否则幂等失效');
  assert.equal(topicKeyOf({ topicKey: 'explicit' }), 'explicit', '显式键优先');
  assert.throws(() => topicKeyOf({}), /缺少 topicKey/);
});

test('参数非法时明确报错，不静默返回空规划', () => {
  assert.throws(() => planImageNeeds({}), /topics 数组/);
  assert.throws(() => planImageNeeds({ topics: 'not-array' }), /topics 数组/);
});

test('规划结果同时包含 need 与具体 reason，可解释', () => {
  const plans = planImageNeeds({
    topics: [{ topicKey: 'x', title: '结构对比' }],
  });
  for (const plan of plans) {
    assert.equal(typeof plan.need, 'boolean');
    assert.equal(typeof plan.reason, 'string');
    assert.ok(plan.reason.length > 8, 'reason 必须能解释判断依据');
    assert.equal(typeof plan.priority, 'number');
  }
  assert.equal(COVERED_RATIO, 0.6);
});
