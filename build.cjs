'use strict';
/*
 * 构建：把 logic.js 与 glass.js 内联进 main.js -> dist.main.js
 * Obsidian 只提供 `obsidian` 模块，插件内相对 require 在库里会失败。
 * logic.js / glass.js 仍是唯一正本，测试直接 require 它们。
 */
const fs = require('node:fs');
const path = require('node:path');

const root = __dirname;
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');

const LOGIC_TOKEN = '/* __LOGIC_INLINE__ */';
const GLASS_TOKEN = '/* __GLASS_INLINE__ */';

const logic = read('logic.js');
const glass = read('glass.js');
const main = read('main.js');

for (const [tok, name] of [
  [LOGIC_TOKEN, 'logic'],
  [GLASS_TOKEN, 'glass'],
]) {
  if (!main.includes(tok)) {
    console.error(`main.js 缺少占位符 ${tok}（${name}）`);
    process.exit(1);
  }
}

/**
 * 准备内联用的源码体。
 *
 * 只做三件确定的事：去掉 'use strict'、去掉末尾的 module.exports、去掉文件头块注释。
 * 不再"剥掉所有块注释"—— 那是无词法分析的全文替换，将来任何人在提示词、
 * SVG 路径或字符串里写一个 `/*` 都会被静默截断。注释留在产物里无害。
 */
function strip(src) {
  return src
    .replace(/^'use strict';\s*/m, '')
    .replace(/if \(typeof module[\s\S]*?;\s*$/m, '')
    .replace(/module\.exports\s*=\s*\{[\s\S]*?\};\s*$/m, '')
    .replace(/^\/\*[\s\S]*?\*\/\s*/, '') // 仅文件首个块注释
    .trim();
}

/* ---- logic.js ---- */

const LOGIC_EXPORTS = [
  'formatTime',
  'parseTime',
  'scanBlocks',
  'indentBody',
  'upsertEntry',
  'sliceSubtitle',
  'dedupeCues',
  'keepLast',
  'sanitizeModelText',
  'encodeWavPcm16',
  'cleanSourceUrl',
  'timestampUrl',
  'resolveKey',
  'maskKey',
  'preflightReason',
  'tweenScale',
  'errorCode',
  'videoKey',
  'videoKeyLoose',
  'removeBlocks',
  'splitBlockText',
  'fenceMask',
];
const LOGIC_CONSTS = ['VM_MARK', 'RE_HEAD_BOLD', 'RE_HEAD_MX'];

const logicBody = strip(logic);

for (const name of LOGIC_EXPORTS) {
  if (!new RegExp(`function\\s+${name}\\s*\\(`).test(logicBody)) {
    console.error(`logic.js 缺少函数 ${name}`);
    process.exit(1);
  }
}

/*
 * 关键防线：main.js 里凡是用到 L.xxx，必须都在 LOGIC_EXPORTS / LOGIC_CONSTS 里。
 * 之前漏加 videoKey 时构建照样成功，直到运行时才 TypeError —— 这类错要让构建拦住。
 */
const declared = new Set(LOGIC_EXPORTS.concat(LOGIC_CONSTS));
const used = new Set([...main.matchAll(/\bL\.([A-Za-z_$][\w$]*)/g)].map((m) => m[1]));
const missing = [...used].filter((n) => !declared.has(n));
if (missing.length) {
  console.error(`main.js 引用了未内联的 L.${missing.join(', L.')}（请加入 LOGIC_EXPORTS）`);
  process.exit(1);
}

const unused = [...declared].filter((n) => !used.has(n));

const logicInlined = [
  '/* ==== 由 build.cjs 从 logic.js 内联，勿手改 ==== */',
  'const L = (() => {',
  logicBody,
  `  return { ${LOGIC_EXPORTS.concat(LOGIC_CONSTS).join(', ')} };`,
  '})();',
  '/* ==== 内联结束 ==== */',
].join('\n');

/* ---- glass.js ---- */

const glassBody = strip(glass);
if (!/const GLASS = \(\(\) => \{/.test(glassBody)) {
  console.error('glass.js 结构与预期不符：找不到 const GLASS = (() => {');
  process.exit(1);
}
for (const fn of ['displacementMap', 'specularMap', 'ensureFilter', 'setScale', 'supportsFilter', 'luminanceOf']) {
  if (!new RegExp(`${fn}`).test(glassBody)) {
    console.error(`glass.js 缺少 ${fn}`);
    process.exit(1);
  }
}

// GLASS.xxx 同样要求存在
const glassUsed = new Set([...main.matchAll(/\bGLASS\.([A-Za-z_$][\w$]*)/g)].map((m) => m[1]));
for (const n of glassUsed) {
  if (!new RegExp(`\\b${n}\\b`).test(glassBody)) {
    console.error(`main.js 引用了 GLASS.${n}，但 glass.js 里没有`);
    process.exit(1);
  }
}

const glassInlined = [
  '/* ==== 由 build.cjs 从 glass.js 内联，勿手改 ==== */',
  glassBody,
  '/* ==== 内联结束 ==== */',
].join('\n');

/* ---- 输出 ---- */

const out = main.replace(GLASS_TOKEN, glassInlined).replace(LOGIC_TOKEN, logicInlined);
const target = path.join(root, 'dist.main.js');
fs.writeFileSync(target, out, 'utf8');

const kb = (n) => `${(n / 1024).toFixed(1)} KB`;
console.log(`构建完成 -> ${path.basename(target)}`);
console.log(`  main.js  ${kb(Buffer.byteLength(main))}`);
console.log(`  logic.js ${kb(Buffer.byteLength(logic))}`);
console.log(`  glass.js ${kb(Buffer.byteLength(glass))}`);
console.log(`  产物     ${kb(Buffer.byteLength(out))}`);
