'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { decideImageUse } = require('../domain/image-necessity');

const layout = ({ figures = [], textBlocks = [], content = { x: 0, y: 0, w: 1, h: 1 } } = {}) => ({
  contentBox: content,
  figureBlocks: figures.map((bbox) => ({ bbox })),
  textBlocks: textBlocks.map((bbox) => ({ bbox })),
});

test('内部有有效图形时优先裁课堂图，即使模型请求了外部图', () => {
  const result = decideImageUse({
    request: { kind: 'external', relatedTopic: '电路结构', sourceEvidenceRefs: ['evidence-frame-1'] },
    layouts: { 'evidence-frame-1': layout({ figures: [{ x: 0.1, y: 0.2, w: 0.7, h: 0.5 }] }) },
  });
  assert.equal(result.source, 'internal_crop');
  assert.deepEqual(result.evidenceIds, ['evidence-frame-1']);
});

test('纯文字普通页不配图', () => {
  const result = decideImageUse({
    request: { kind: 'video_crop', relatedTopic: '定义', purpose: '看到文字页', sourceEvidenceRefs: ['evidence-frame-1'] },
    layouts: { 'evidence-frame-1': layout({ textBlocks: [{ x: 0.1, y: 0.1, w: 0.8, h: 0.7 }] }) },
  });
  assert.equal(result.source, 'none');
});

test('模型基于直接证据明确请求箭头/标注时，即使版面漏检图块也保留整页', () => {
  const result = decideImageUse({
    request: {
      kind: 'video_crop',
      relatedTopic: '关联与非关联参考方向的判断',
      purpose: '保留电容上 u 的正负标注与 i 的箭头方向',
      sourceEvidenceRefs: ['evidence-frame-1'],
    },
    layouts: { 'evidence-frame-1': layout({}) },
  });
  assert.equal(result.source, 'internal_crop');
  assert.equal(result.wholePage, true);
  assert.deepEqual(result.evidenceIds, ['evidence-frame-1']);
});

test('版面提取结果缺失时，明确的插画请求仍保留直接帧', () => {
  const result = decideImageUse({
    request: {
      kind: 'video_crop',
      relatedTopic: '不理解知识的两种典型状态',
      purpose: '保留两个圆形插画：左侧人物头顶问号，右侧人物被缠绕线条包围',
      alt: '两个人物插画分别表现困惑和被抽象描述绕晕',
      sourceEvidenceRefs: ['evidence-frame-60020'],
    },
    layouts: {},
  });
  assert.equal(result.source, 'internal_crop');
  assert.equal(result.wholePage, true);
  assert.deepEqual(result.evidenceIds, ['evidence-frame-60020']);
});

test('纯文字请求即使带帧证据，没有视觉语义仍不配图', () => {
  const result = decideImageUse({
    request: {
      kind: 'video_crop',
      relatedTopic: '概念定义',
      purpose: '看到普通文字页',
      sourceEvidenceRefs: ['evidence-frame-1'],
    },
    layouts: { 'evidence-frame-1': layout({}) },
  });
  assert.equal(result.source, 'none');
});

test('公式推导的完整文字板书允许保留整页', () => {
  const result = decideImageUse({
    request: { kind: 'video_crop', relatedTopic: '公式推导', purpose: '推导步骤' },
    layouts: {
      'evidence-frame-1': layout({
        textBlocks: [{ x: 0.1, y: 0.1, w: 0.8, h: 0.1 }, { x: 0.1, y: 0.3, w: 0.8, h: 0.1 }, { x: 0.1, y: 0.5, w: 0.8, h: 0.1 }],
      }),
    },
  });
  assert.equal(result.source, 'internal_crop');
  assert.equal(result.wholePage, true);
});

test('内部没有可用图且外网策略关闭时返回 none', () => {
  const result = decideImageUse({
    request: { kind: 'external', relatedTopic: '电机结构' },
    layouts: {},
    externalPolicy: 'off',
  });
  assert.equal(result.source, 'none');
  assert.match(result.reason, /策略已关闭/);
});

test('正文已有 Markdown 表格时，表格请求被判为重复', () => {
  const result = decideImageUse({
    request: { kind: 'video_crop', relatedTopic: '三种组态对照表', purpose: '截一张表格', sourceEvidenceRefs: ['evidence-frame-1'] },
    layouts: { 'evidence-frame-1': layout({}) },
    draftMarkdown: '| 基本接法 | 共射 | 共集 |\n| --- | --- | --- |\n| Au | 大 | 小于1 |\n',
  });
  assert.equal(result.source, 'none');
  assert.equal(result.tableLike, true);
  assert.match(result.reason, /重复/);
});

test('正文没有表格时，表格请求仍可保留课堂帧', () => {
  const result = decideImageUse({
    request: { kind: 'video_crop', relatedTopic: '三区判据表', purpose: '保留板书表格', sourceEvidenceRefs: ['evidence-frame-1'] },
    layouts: { 'evidence-frame-1': layout({ figures: [{ x: 0.1, y: 0.2, w: 0.7, h: 0.5 }] }) },
    draftMarkdown: '正文只有文字，没有表格。',
  });
  assert.equal(result.source, 'internal_crop');
  assert.equal(result.tableLike, true);
});

test('正文已有表格时，"横向对比"类请求同样判重复', () => {
  const result = decideImageUse({
    request: { kind: 'video_crop', relatedTopic: '三种组态横向对比', purpose: '对比增益与输入输出电阻', sourceEvidenceRefs: ['evidence-frame-1'] },
    layouts: { 'evidence-frame-1': layout({ figures: [{ x: 0.1, y: 0.2, w: 0.7, h: 0.5 }] }) },
    draftMarkdown: '| 基本接法 | 共射 | 共集 |\n| --- | --- | --- |\n| 用途 | 一般放大 | 缓冲级 |\n',
  });
  assert.equal(result.source, 'none');
  assert.equal(result.tableLike, true);
});
