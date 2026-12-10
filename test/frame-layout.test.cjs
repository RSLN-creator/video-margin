'use strict';

/**
 * 版面提取测试。
 *
 * 这组用例的判据都是"画出来的"：用合成像素构造黑边、板书行、控制条，
 * 再看提取器是否把它们分开。不用真实课程截图，是因为那无法覆盖
 * "黑边有多宽""控制条多高"这些边界，只会变成一次快照比较。
 */

const assert = require('node:assert/strict');
const { test } = require('node:test');

const {
  probeImageSize,
  lumaFromRgba,
  edgeFromLuma,
  rowProfile,
  columnProfile,
  detectContentBox,
  detectPlayerBars,
  rowLumaProfile,
  detectTextBlocks,
  extractLayout,
  DEFAULTS,
  EXTRACTOR_VERSION,
} = require('../adapters/frame-layout');
const { encodePng } = require('../adapters/frame-cropper');

/* ---------------- 合成帧构造 ---------------- */

/** 纯色 RGBA 画布。 */
function canvas(width, height, value = 0) {
  const data = Buffer.alloc(width * height * 4, value);
  for (let i = 3; i < data.length; i += 4) data[i] = 255;
  return { width, height, data };
}

function fillRect(img, rect, value) {
  for (let y = rect.y; y < rect.y + rect.height; y += 1) {
    for (let x = rect.x; x < rect.x + rect.width; x += 1) {
      const i = (y * img.width + x) * 4;
      img.data[i] = value;
      img.data[i + 1] = value;
      img.data[i + 2] = value;
    }
  }
}

/** 画一条"文字行"：白底上一串黑块，块之间留空。 */
function drawTextLine(img, { x, y, width, thickness, blockWidth = 6, gap = 4, value = 20 }) {
  let cursor = x;
  while (cursor < x + width) {
    const w = Math.min(blockWidth, x + width - cursor);
    fillRect(img, { x: cursor, y, width: w, height: thickness }, value);
    cursor += w + gap;
  }
}

/** 平台解码替身：把合成画布按请求尺寸做最近邻缩放。 */
function fakeDecode(img) {
  return async ({ gridWidth, gridHeight }) => {
    if (gridWidth === img.width && gridHeight === img.height) return img.data;
    const out = Buffer.alloc(gridWidth * gridHeight * 4);
    for (let y = 0; y < gridHeight; y += 1) {
      const sy = Math.min(img.height - 1, Math.floor((y * img.height) / gridHeight));
      for (let x = 0; x < gridWidth; x += 1) {
        const sx = Math.min(img.width - 1, Math.floor((x * img.width) / gridWidth));
        img.data.copy(out, (y * gridWidth + x) * 4, (sy * img.width + sx) * 4, (sy * img.width + sx) * 4 + 4);
      }
    }
    return out;
  };
}

/* ---------------- 图片头部 ---------------- */

test('probeImageSize 认得 PNG / JPEG / WebP，且不解整图', () => {
  const png = encodePng(canvas(7, 5, 128));
  assert.deepEqual(probeImageSize(png), { width: 7, height: 5, mime: 'image/png' });

  // 最小 JPEG：SOI + SOF0（宽 640 高 480）
  const jpeg = Buffer.from([
    0xff, 0xd8,
    0xff, 0xc0, 0x00, 0x11, 0x08, 0x01, 0xe0, 0x02, 0x80, 0x03, 0x01, 0x22, 0x00, 0x02, 0x11, 0x01, 0x03, 0x11, 0x01,
  ]);
  assert.deepEqual(probeImageSize(jpeg), { width: 640, height: 480, mime: 'image/jpeg' });

  // WebP VP8X：宽 300 高 200（各减一存放）
  const webp = Buffer.alloc(30, 0);
  webp.write('RIFF', 0, 'latin1');
  webp.write('WEBP', 8, 'latin1');
  webp.write('VP8X', 12, 'latin1');
  webp.writeUIntLE(299, 24, 3);
  webp.writeUIntLE(199, 27, 3);
  assert.deepEqual(probeImageSize(webp), { width: 300, height: 200, mime: 'image/webp' });

  assert.equal(probeImageSize(Buffer.from('not an image at all')), null);
  assert.equal(probeImageSize(Buffer.alloc(2)), null);
});

/* ---------------- 基础度量 ---------------- */

test('亮度按 Rec.601 权重，与 capture.js 的场景指纹同源', () => {
  const rgba = Uint8ClampedArray.from([255, 255, 255, 255, 0, 0, 0, 255]);
  const luma = lumaFromRgba(rgba, 2, 1);
  assert.equal(luma[0], 255);
  assert.equal(luma[1], 0);
});

test('拉普拉斯对细线响应强，对纯色无响应', () => {
  const flat = canvas(10, 10, 128);
  const flatLuma = lumaFromRgba(flat.data, 10, 10);
  const flatEdge = edgeFromLuma(flatLuma, 10, 10);
  assert.equal(Math.max(...flatEdge), 0, '纯色没有边缘');

  const lined = canvas(10, 10, 240);
  fillRect(lined, { x: 2, y: 4, width: 6, height: 1 }, 10);
  const lineEdge = edgeFromLuma(lumaFromRgba(lined.data, 10, 10), 10, 10);
  assert.ok(Math.max(...lineEdge) > 0.5, '细线必须产生强边缘');
});

/* ---------------- 内容带 ---------------- */

test('黑边被削掉，内容带落在真实画面内', () => {
  const img = canvas(200, 200, 0);
  fillRect(img, { x: 20, y: 20, width: 160, height: 160 }, 200);
  // 内容区里放一点结构，否则"纯色也没有边缘"，整帧都会被判成边框
  for (let y = 40; y < 160; y += 20) drawTextLine(img, { x: 30, y, width: 140, thickness: 6 });

  const luma = lumaFromRgba(img.data, img.width, img.height);
  const edge = edgeFromLuma(luma, img.width, img.height);
  const box = detectContentBox(rowProfile(edge, 200, 200), columnProfile(edge, 200, 200), 200, 200, DEFAULTS);

  assert.ok(box.x > 0.05 && box.x < 0.15, `左边黑边应被削掉，实际 x=${box.x}`);
  assert.ok(box.y > 0.05 && box.y < 0.15);
  assert.ok(box.x + box.w < 0.95, '右边黑边应被削掉');
  assert.ok(box.y + box.h < 0.95);
});

test('整帧都有内容时不削（上限保护不能把板书切掉）', () => {
  const img = canvas(200, 200, 200);
  for (let y = 5; y < 195; y += 12) drawTextLine(img, { x: 5, y, width: 190, thickness: 5 });

  const luma = lumaFromRgba(img.data, img.width, img.height);
  const edge = edgeFromLuma(luma, img.width, img.height);
  const box = detectContentBox(rowProfile(edge, 200, 200), columnProfile(edge, 200, 200), 200, 200, DEFAULTS);

  assert.ok(box.w > 0.9, `满幅内容不该被削，实际 w=${box.w}`);
  assert.ok(box.h > 0.9);
});

/* ---------------- 播放器 UI ---------------- */

test('上下强边缘带被标成 player-ui 排除区', () => {
  const img = canvas(200, 200, 220);
  // 顶部导航条与底部控制条：满宽、与内容亮度明显不同的纯色窄带
  fillRect(img, { x: 0, y: 0, width: 200, height: 16 }, 30);
  fillRect(img, { x: 0, y: 184, width: 200, height: 16 }, 30);
  for (let y = 40; y < 170; y += 24) drawTextLine(img, { x: 20, y, width: 160, thickness: 6 });

  const luma = lumaFromRgba(img.data, img.width, img.height);
  const edge = edgeFromLuma(luma, img.width, img.height);
  const rows = rowProfile(edge, 200, 200);
  const box = detectContentBox(rows, columnProfile(edge, 200, 200), 200, 200, DEFAULTS);
  const bars = detectPlayerBars(rows, rowLumaProfile(luma, 200, 200), 200, 200, box, DEFAULTS);

  assert.ok(bars.length >= 1, '至少应识别出一条 UI 条');
  assert.ok(bars.some((bar) => bar.kind === 'player-ui'), 'kind 必须是 player-ui，规划层据此削区域');
  assert.ok(bars.some((bar) => bar.bbox.y < 0.2), '顶部条应被标出');
  assert.ok(bars.some((bar) => bar.bbox.y + bar.bbox.h > 0.8), '底部条应被标出');
});

/* ---------------- 文本块 ---------------- */

test('板书行被切成文本块，纯色区域不产生文本块', () => {
  const img = canvas(240, 240, 235);
  drawTextLine(img, { x: 30, y: 60, width: 180, thickness: 10 });
  drawTextLine(img, { x: 30, y: 80, width: 180, thickness: 10 });
  drawTextLine(img, { x: 30, y: 100, width: 180, thickness: 10 });
  // 下方留一大片纯色：不该出现文本块
  const luma = lumaFromRgba(img.data, img.width, img.height);
  const edge = edgeFromLuma(luma, img.width, img.height);
  const blocks = detectTextBlocks(edge, luma, 240, 240, { x: 0, y: 0, w: 1, h: 1 }, DEFAULTS);

  assert.ok(blocks.length >= 1, '必须有文本块');
  const first = blocks[0];
  assert.ok(first.bbox.y > 0.2 && first.bbox.y < 0.3, `文本块应在 y≈0.25，实际 ${first.bbox.y}`);
  assert.ok(first.bbox.h < 0.25, `三行应合成一块而不是整屏，实际 h=${first.bbox.h}`);
  assert.equal(first.lines >= 2, true, '相邻行应合并成同一块');
  assert.equal(first.lineBoxes.length, first.lines, '合并时必须保留每一条原始行框');
  assert.ok(first.lineBoxes.every((line) => line.w > 0 && line.h > 0));
  assert.equal(typeof first.id, 'string');
});

test('纵向远离的行不会被并成同一块（换题要分开）', () => {
  const img = canvas(240, 300, 235);
  drawTextLine(img, { x: 30, y: 40, width: 180, thickness: 10 });
  drawTextLine(img, { x: 30, y: 240, width: 180, thickness: 10 });

  const luma = lumaFromRgba(img.data, img.width, img.height);
  const edge = edgeFromLuma(luma, img.width, img.height);
  const blocks = detectTextBlocks(edge, luma, 240, 300, { x: 0, y: 0, w: 1, h: 1 }, DEFAULTS);
  assert.equal(blocks.length, 2, `相距 200px 的两行必须分成两块，实际 ${blocks.length}`);
});

/* ---------------- 整链路 ---------------- */

test('extractLayout 输出归一化版面线索，坐标全部落在 0..1', async () => {
  const img = canvas(200, 200, 0);
  fillRect(img, { x: 0, y: 10, width: 200, height: 16 }, 40); // 顶部 UI 条
  fillRect(img, { x: 20, y: 40, width: 160, height: 120 }, 235); // 内容区
  for (let y = 50; y < 150; y += 14) drawTextLine(img, { x: 32, y, width: 136, thickness: 8 });

  const png = encodePng(img);
  const result = await extractLayout({ buffer: png, decode: fakeDecode(img), gridWidth: 200 });
  assert.equal(result.ok, true);
  const { layout } = result;

  assert.equal(layout.coordSpace, 'normalized');
  assert.equal(layout.frameWidth, 200);
  assert.equal(layout.frameHeight, 200);
  assert.ok(layout.textBlocks.length >= 1, '应当找出文本块');
  assert.ok(layout.textLines.length >= 1, '还必须保留可用于逐行完整性检查的行框');
  assert.ok(layout.textLines.every((line) => line.text === ''), '行框不是 OCR，不能伪造识别文字');
  assert.ok(layout.textLines.every((line) => line.groupId && layout.textBlocks.some((block) => block.id === line.groupId)));
  for (const line of layout.textLines) {
    assert.ok(line.bbox.x >= 0 && line.bbox.x + line.bbox.w <= 1.0001);
    assert.ok(line.bbox.y >= 0 && line.bbox.y + line.bbox.h <= 1.0001);
  }
  assert.equal(layout.diagnostic.textLines, layout.textLines.length);
  for (const block of layout.textBlocks) {
    assert.ok(block.bbox.x >= 0 && block.bbox.x + block.bbox.w <= 1.0001, 'x 越界');
    assert.ok(block.bbox.y >= 0 && block.bbox.y + block.bbox.h <= 1.0001, 'y 越界');
  }
  for (const block of layout.figureBlocks) {
    assert.ok(block.bbox.x >= 0 && block.bbox.x + block.bbox.w <= 1.0001);
  }
  assert.equal(layout.diagnostic.extractor, EXTRACTOR_VERSION);
});

test('extractLayout 在缺解码能力时明确失败，不用空版面冒充"没有板书"', async () => {
  const png = encodePng(canvas(8, 8, 128));
  const result = await extractLayout({ buffer: png, decode: null });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'NO_DECODER');
  assert.match(result.reason, /解码/);
});

test('extractLayout 对非图片字节报未知格式，不抛错', async () => {
  const result = await extractLayout({ buffer: Buffer.from('definitely not an image'), decode: async () => new Uint8ClampedArray(4) });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'UNKNOWN_IMAGE');
});

test('extractLayout 对空帧报错而不是返回空版面', async () => {
  const result = await extractLayout({ buffer: Buffer.alloc(0), decode: async () => new Uint8ClampedArray(4) });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'EMPTY_FRAME');
});

test('解码返回尺寸不符时明确失败（不能拿半张图当版面）', async () => {
  const png = encodePng(canvas(8, 8, 128));
  const result = await extractLayout({ buffer: png, decode: async () => new Uint8ClampedArray(16), gridWidth: 8 });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'DECODE_SIZE_MISMATCH');
});

/* ---------------- UI 条与文本块的相互作用（实机缺陷回归） ---------------- */

test('顶部横幅不得把整块板书一起吃掉（实机缺陷）', async () => {
  // 真机现象：红色横幅 + 下方板书被合并成同一块，整块因"与 UI 重叠"被删，
  // 于是 textBlocks 归零、规划层回退整帧。这里复现那个布局。
  const img = canvas(640, 360, 250);
  fillRect(img, { x: 0, y: 0, width: 640, height: 26 }, 60); // 顶部横幅
  // 紧贴横幅下方的板书行
  for (let y = 30; y < 200; y += 18) {
    let cursor = 40;
    while (cursor < 600) {
      fillRect(img, { x: cursor, y, width: 10, height: 9 }, 20);
      cursor += 18;
    }
  }

  const png = encodePng(img);
  const result = await extractLayout({ buffer: png, decode: fakeDecode(img), gridWidth: 640 });
  assert.equal(result.ok, true);
  assert.ok(result.layout.exclusions.length >= 1, '顶部横幅应被识别为排除区');
  assert.ok(result.layout.textBlocks.length >= 1,
    '板书必须仍在；被横幅压住的部分只需裁剪，不能整块丢弃');
  // 保留下来的块必须不与横幅重叠
  const bar = result.layout.exclusions[0];
  for (const block of result.layout.textBlocks) {
    const overlapTop = Math.max(block.bbox.y, bar.bbox.y);
    const overlapBottom = Math.min(block.bbox.y + block.bbox.h, bar.bbox.y + bar.bbox.h);
    assert.ok(overlapBottom - overlapTop <= 0.02, `文本块仍与 UI 条重叠：${JSON.stringify(block.bbox)}`);
  }
  for (const line of result.layout.textLines) {
    const overlapTop = Math.max(line.bbox.y, bar.bbox.y);
    const overlapBottom = Math.min(line.bbox.y + line.bbox.h, bar.bbox.y + bar.bbox.h);
    assert.ok(overlapBottom <= overlapTop, `被 UI 遮挡的行不应作为完整文本行证据：${JSON.stringify(line.bbox)}`);
  }
});

test('排除整块以外的裁剪不改变块的位置（不该乱动无关内容）', async () => {
  const img = canvas(640, 360, 250);
  for (let y = 120; y < 220; y += 18) {
    let cursor = 40;
    while (cursor < 600) {
      fillRect(img, { x: cursor, y, width: 10, height: 9 }, 20);
      cursor += 18;
    }
  }
  const result = await extractLayout({ buffer: encodePng(img), decode: fakeDecode(img), gridWidth: 640 });
  assert.equal(result.ok, true);
  assert.ok(result.layout.textBlocks.length >= 1);
  for (const block of result.layout.textBlocks) {
    assert.ok(block.bbox.y > 0.2, '没有 UI 条时块位置不该被改动');
  }
});
